/**
 * icecoast.jeffventures.org — Cloudflare Worker
 *
 * Serves the Ice Coast conditions dashboard (static files from ./public via
 * the ASSETS binding) and provides /api/conditions, which aggregates live
 * data for the Northeast (VT, NH, ME, NY, MA, PA, NJ) plus Tremblant QC:
 *   - Roads: New England 511 C2C incident feed (VT / NH / ME, one fetch
 *     per state, incidentData only) — incidents on the ski corridors
 *     (I-89, I-91, I-93, VT-100, VT-4, NH-16, I-95, US-2). NY / PA / MA /
 *     NJ roads have no keyless live feed (NY 511 and PennDOT RCRS require
 *     registration), so they link out to their state 511 pages instead of
 *     showing fake data.
 *   - Lift status: direct from the resort where available — Stratton and
 *     Sugarbush via Alterra's mtnpowder feed (also carries resort-reported
 *     snow), Killington and Pico via the POWDR/Killington DOR mountain
 *     report page, Loon / Sunday River / Sugarloaf via Boyne's printable
 *     conditions reports, Saddleback via its public JSON API, Cannon via
 *     its __NEXT_DATA__ (Next.js) payload, and the 9 Vail/Epic resorts
 *     (Stowe, Okemo, Mount Snow, Sunapee, Attitash, Wildcat, Crotched,
 *     Hunter, Seven Springs) via their own status pages. Vail is
 *     Akamai-blocked from datacenter fetches, same as Tahoe — those 9
 *     show "Status unavailable" with a link to the resort site; the
 *     fetcher stays in the code in case the Worker's egress works.
 *     Tremblant is on the Alterra feed but has no public mtnfeed slug
 *     and no resortId (the full feed's Resort objects carry no ID), so
 *     the Worker cannot fetch it without pulling the ~4 MB full feed —
 *     which would blow the free-tier CPU budget on JSON.parse. It shows
 *     "Status unavailable" with a link to tremblant.ca. Failures degrade
 *     to "status unavailable", never a guess.
 *   - Resort-reported snow: Alterra SnowReport (Stratton, Sugarbush),
 *     Boyne printable reports (Loon 24h + base, Sunday River overnight
 *     + base, Sugarloaf overnight), Saddleback API (24h + base + season).
 *     Zero extra fetches — it rides on the lift-status calls.
 *   - Forecast: NWS (api.weather.gov) snowfall/temps/wind for 17 of the
 *     18 places (human-adjusted, 2.5 km grid) as the headline, plus
 *     Open-Meteo multi-model (best_match, GFS, ECMWF IFS, ICON) for the
 *     snowfall range, snow level and day/night splits, 7 days, for all
 *     61 locations (18 places + 43 resorts). Tremblant is outside NWS
 *     coverage (Quebec), so it gets Open-Meteo only.
 *   - Season passes per resort (ikon/epic/indy, or [] for no major pass),
 *     verified Dec 1, 2026 against the official pass rosters
 *     (ikonpass.com, epicpass.com / Vail, indyskipass.com). Whiteface,
 *     Gore and Belleayre are listed as Indy "Allied" resorts, not full
 *     partners, so they show as Independent.
 *
 * No API keys. Response is cached 5 minutes (Cache API + Cache-Control).
 * Free-tier budget: one /api/conditions call makes ~42 upstream fetches
 * (20 lift/status + 3 NE511 + 17 NWS + 2 Open-Meteo), under the 50
 * subrequest/request limit. Worst case with Alterra retries (one retry
 * each for the two Alterra feeds = +4): 46, still under 50.
 */

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const CACHE_TTL_SECONDS = 300;

/* Resort metadata. Lifts/runs totals: verified Dec 1, 2026 via
   OpenSkiMap (api.openskimap.org/search), except where a live source
   gives the total — Stratton 14 / Sugarbush 16 (mtnpowder feed),
   Tremblant 15 (mtnpowder feed; OpenSkiMap says 12), Killington 19 /
   Pico 7 (DOR mountain-report bar), Loon 14 lifts / 73 trails and
   Sunday River 19 lifts / 139 trails (Boyne printable reports),
   Saddleback 6 (its public API), Cannon 9 (its __NEXT_DATA__),
   Waterville Valley 10 / 84 (OpenSkiMap alpine entry, not the Nordic
   one), Blue Mountain PA 15 / 44 (OpenSkiMap, Pennsylvania entry).
   `direct` marks the 10 resorts with a direct lift source; the other 33
   show "Status unavailable" with a resort-site link (Vail 9 are
   Akamai-blocked; the rest have no parseable live source).
   `parking` is from each resort's official parking page (researched
   Dec 1, 2026): reservations true/false, url = the official parking
   page, note = short detail. Only Stowe (paid main lots) and Killington
   (paid preferred/valet) have a note; general parking is free and
   first-come at the other resorts. `passes` is the resort's 2026-27
   multi-resort pass affiliation, verified Dec 1, 2026 against the
   official pass rosters (see header comment). All 43 site URLs were
   fetched live Dec 1, 2026 and return 200. */
const RESORTS = [
  { name: 'Stratton',        slug: 'stratton',     lat: 43.102, lon: -72.902, site: 'https://www.stratton.com/',          lifts: 14, runs: 148, passes: ['ikon'], direct: { kind: 'alterra', feedUrl: 'https://v4.mtnfeed.com/resorts/stratton.json' }, parking: { reservations: false, url: null, note: null } },
  { name: 'Sugarbush',       slug: 'sugarbush',    lat: 44.153, lon: -72.908, site: 'https://www.sugarbush.com/',         lifts: 16, runs: 142, passes: ['ikon'], direct: { kind: 'alterra', feedUrl: 'https://v4.mtnfeed.com/resorts/sugarbush.json' }, parking: { reservations: false, url: null, note: null } },
  { name: 'Tremblant',       slug: 'tremblant',    lat: 46.209, lon: -74.583, site: 'https://www.tremblant.ca/',           lifts: 15, runs: 152, passes: ['ikon'], parking: { reservations: false, url: null, note: null } },
  { name: 'Killington',      slug: 'killington',   lat: 43.611, lon: -72.788, site: 'https://www.killington.com/',        lifts: 19, runs: 184, passes: ['ikon'], direct: { kind: 'dor', pageUrl: 'https://www.killington.com/mountain-report' }, parking: { reservations: false, url: 'https://killington.com/transportation-parking-and-shuttles', note: 'Free general parking; K-1 Preferred + valet bookable ahead' } },
  { name: 'Pico',            slug: 'pico',         lat: 43.652, lon: -72.841, site: 'https://www.picomountain.com/',      lifts: 7,  runs: 68,  passes: ['ikon'], direct: { kind: 'dor', pageUrl: 'https://www.picomountain.com/mountain-report/' }, parking: { reservations: false, url: null, note: null } },
  { name: 'Loon',            slug: 'loon',         lat: 44.045, lon: -71.640, site: 'https://www.loonmtn.com/',           lifts: 14, runs: 73,  passes: ['ikon'], direct: { kind: 'boyne-loon', pageUrl: 'https://globalconditionsfeed.azurewebsites.net/lm/printablereports' }, parking: { reservations: false, url: null, note: null } },
  { name: 'Sunday River',    slug: 'sundayriver',  lat: 44.467, lon: -70.874, site: 'https://www.sundayriver.com/',       lifts: 19, runs: 139, passes: ['ikon'], direct: { kind: 'boyne-sr', pageUrl: 'https://globalconditionsfeed.azurewebsites.net/sr/printablereports' }, parking: { reservations: false, url: null, note: null } },
  { name: 'Sugarloaf',       slug: 'sugarloaf',    lat: 45.050, lon: -70.316, site: 'https://www.sugarloaf.com/',          lifts: 15, runs: 137, passes: ['ikon'], direct: { kind: 'boyne-sl', pageUrl: 'https://globalconditionsfeed.azurewebsites.net/sl/printablereports' }, parking: { reservations: false, url: null, note: null } },
  { name: 'Camelback',       slug: 'camelback',    lat: 41.049, lon: -75.352, site: 'https://www.skicamelback.com/',      lifts: 15, runs: 37,  passes: ['ikon'], parking: { reservations: false, url: null, note: null } },
  { name: 'Blue Mountain',   slug: 'bluemountain', lat: 40.802, lon: -75.586, site: 'https://www.skibluemt.com/',         lifts: 15, runs: 44,  passes: ['ikon'], parking: { reservations: false, url: null, note: null } },
  { name: 'Stowe',           slug: 'stowe',        lat: 44.530, lon: -72.790, site: 'https://www.stowe.com/',             lifts: 12, runs: 144, passes: ['epic'], direct: { kind: 'epic', pageUrl: 'https://www.stowe.com/the-mountain/mountain-conditions/terrain-and-lift-status.aspx' }, parking: { reservations: false, url: null, note: 'Paid parking $30/day at main lots on weekends, holidays & Fri from Jan 8 — free after 2pm' } },
  { name: 'Okemo',           slug: 'okemo',        lat: 43.407, lon: -72.734, site: 'https://www.okemo.com/',             lifts: 21, runs: 130, passes: ['epic'], direct: { kind: 'epic', pageUrl: 'https://www.okemo.com/the-mountain/mountain-conditions/terrain-and-lift-status.aspx' }, parking: { reservations: false, url: null, note: null } },
  { name: 'Mount Snow',      slug: 'mountsnow',    lat: 42.961, lon: -72.907, site: 'https://www.mountsnow.com/',         lifts: 19, runs: 120, passes: ['epic'], direct: { kind: 'epic', pageUrl: 'https://www.mountsnow.com/the-mountain/mountain-conditions/terrain-and-lift-status.aspx' }, parking: { reservations: false, url: null, note: null } },
  { name: 'Mount Sunapee',   slug: 'sunapee',      lat: 43.326, lon: -72.075, site: 'https://www.mountsunapee.com/',       lifts: 10, runs: 77,  passes: ['epic'], direct: { kind: 'epic', pageUrl: 'https://www.mountsunapee.com/the-mountain/mountain-conditions/terrain-and-lift-status.aspx' }, parking: { reservations: false, url: null, note: null } },
  { name: 'Attitash',        slug: 'attitash',     lat: 44.074, lon: -71.236, site: 'https://www.attitash.com/',          lifts: 8,  runs: 87,  passes: ['epic'], direct: { kind: 'epic', pageUrl: 'https://www.attitash.com/the-mountain/mountain-conditions/terrain-and-lift-status.aspx' }, parking: { reservations: false, url: null, note: null } },
  { name: 'Wildcat',         slug: 'wildcat',      lat: 44.257, lon: -71.233, site: 'https://www.skiwildcat.com/',        lifts: 4,  runs: 50,  passes: ['epic'], direct: { kind: 'epic', pageUrl: 'https://www.skiwildcat.com/the-mountain/mountain-conditions/terrain-and-lift-status.aspx' }, parking: { reservations: false, url: null, note: null } },
  { name: 'Crotched',        slug: 'crotched',     lat: 43.009, lon: -71.879, site: 'https://www.crotchedmtn.com/',        lifts: 5,  runs: 22,  passes: ['epic'], direct: { kind: 'epic', pageUrl: 'https://www.crotchedmtn.com/the-mountain/mountain-conditions/terrain-and-lift-status.aspx' }, parking: { reservations: false, url: null, note: null } },
  { name: 'Hunter',          slug: 'hunter',       lat: 42.203, lon: -74.225, site: 'https://www.huntermtn.com/',         lifts: 10, runs: 62,  passes: ['epic'], direct: { kind: 'epic', pageUrl: 'https://www.huntermtn.com/the-mountain/mountain-conditions/terrain-and-lift-status.aspx' }, parking: { reservations: false, url: null, note: null } },
  { name: 'Seven Springs',   slug: 'sevensprings', lat: 40.021, lon: -79.301, site: 'https://www.7springs.com/',          lifts: 16, runs: 55,  passes: ['epic'], direct: { kind: 'epic', pageUrl: 'https://www.7springs.com/the-mountain/mountain-conditions/terrain-and-lift-status.aspx' }, parking: { reservations: false, url: null, note: null } },
  { name: 'Jay Peak',        slug: 'jaypeak',      lat: 44.936, lon: -72.511, site: 'https://jaypeakresort.com/',         lifts: 9,  runs: 79,  passes: ['indy'], parking: { reservations: false, url: null, note: null } },
  { name: 'Bolton Valley',   slug: 'bolton',       lat: 44.418, lon: -72.850, site: 'https://www.boltonvalley.com/',       lifts: 6,  runs: 76,  passes: ['indy'], parking: { reservations: false, url: null, note: null } },
  { name: 'Saddleback',      slug: 'saddleback',   lat: 44.943, lon: -70.525, site: 'https://www.saddlebackmaine.com/',    lifts: 6,  runs: 72,  passes: ['indy'], direct: { kind: 'saddleback', apiUrl: 'https://saddlebackapi.netlify.app/.netlify/functions/getAll' }, parking: { reservations: false, url: null, note: null } },
  { name: 'Burke',           slug: 'burke',        lat: 44.581, lon: -71.901, site: 'https://www.skiburke.com/',          lifts: 5,  runs: 61,  passes: ['indy'], parking: { reservations: false, url: null, note: null } },
  { name: 'Magic Mountain',  slug: 'magic',        lat: 43.196, lon: -72.766, site: 'https://www.magicmtn.com/',         lifts: 6,  runs: 24,  passes: ['indy'], parking: { reservations: false, url: null, note: null } },
  { name: 'Cannon',          slug: 'cannon',       lat: 44.169, lon: -71.701, site: 'https://www.cannonmt.com/',          lifts: 9,  runs: 104, passes: ['indy'], direct: { kind: 'cannon', pageUrl: 'https://www.cannonmt.com/mountain-report' }, parking: { reservations: false, url: null, note: null } },
  { name: 'Waterville Valley', slug: 'waterville', lat: 43.951, lon: -71.505, site: 'https://www.waterville.com/',        lifts: 10, runs: 84,  passes: ['indy'], parking: { reservations: false, url: null, note: null } },
  { name: 'Ragged',          slug: 'ragged',       lat: 43.479, lon: -71.845, site: 'https://www.raggedmountainresort.com/', lifts: 5, runs: 42, passes: ['indy'], parking: { reservations: false, url: null, note: null } },
  { name: 'Black Mountain',  slug: 'blacknh',      lat: 44.172, lon: -71.165, site: 'https://www.blackmt.com/',           lifts: 5,  runs: 59,  passes: ['indy'], parking: { reservations: false, url: null, note: null } },
  { name: 'Berkshire East',  slug: 'berkshireeast', lat: 42.613, lon: -72.872, site: 'https://www.berkshireeast.com/',     lifts: 6,  runs: 39,  passes: ['indy'], parking: { reservations: false, url: null, note: null } },
  { name: 'Pats Peak',       slug: 'patspeak',     lat: 43.157, lon: -71.795, site: 'https://www.patspeak.com/',          lifts: 11, runs: 38,  passes: ['indy'], parking: { reservations: false, url: null, note: null } },
  { name: "Smugglers' Notch", slug: 'smuggs',      lat: 44.573, lon: -72.770, site: 'https://www.smuggs.com/',            lifts: 9,  runs: 110, passes: ['indy'], parking: { reservations: false, url: null, note: null } },
  { name: 'Catamount',       slug: 'catamount',    lat: 42.166, lon: -73.477, site: 'https://www.catamountski.com/',      lifts: 7,  runs: 44,  passes: ['indy'], parking: { reservations: false, url: null, note: null } },
  { name: 'Greek Peak',      slug: 'greekpeak',    lat: 42.502, lon: -76.139, site: 'https://www.greekpeakmtnresort.com/', lifts: 9, runs: 43,  passes: ['indy'], parking: { reservations: false, url: null, note: null } },
  { name: 'Mad River Glen',  slug: 'madriverglen', lat: 44.198, lon: -72.925, site: 'https://www.madriverglen.com/',      lifts: 5,  runs: 77,  passes: [], parking: { reservations: false, url: null, note: null } },
  { name: 'Bretton Woods',   slug: 'brettonwoods', lat: 44.250, lon: -71.467, site: 'https://www.brettonwoods.com/winter_sports/alpine/overview', lifts: 9, runs: 90, passes: [], parking: { reservations: false, url: null, note: null } },
  { name: 'Cranmore',        slug: 'cranmore',     lat: 44.061, lon: -71.099, site: 'https://www.cranmore.com/',          lifts: 8,  runs: 60,  passes: [], parking: { reservations: false, url: null, note: null } },
  { name: 'Gunstock',        slug: 'gunstock',     lat: 43.535, lon: -71.368, site: 'https://www.gunstock.com/',          lifts: 6,  runs: 73,  passes: [], parking: { reservations: false, url: null, note: null } },
  { name: 'Bromley',         slug: 'bromley',      lat: 43.221, lon: -72.938, site: 'https://www.bromley.com/',           lifts: 8,  runs: 67,  passes: [], parking: { reservations: false, url: null, note: null } },
  { name: 'Windham',         slug: 'windham',      lat: 42.294, lon: -74.256, site: 'https://www.windhammountainclub.com/', lifts: 10, runs: 54, passes: [], parking: { reservations: false, url: null, note: null } },
  { name: 'Mountain Creek',  slug: 'mountaincreek', lat: 41.178, lon: -74.516, site: 'https://www.mountaincreek.com/',    lifts: 11, runs: 44,  passes: [], parking: { reservations: false, url: null, note: null } },
  { name: 'Whiteface',       slug: 'whiteface',    lat: 44.375, lon: -73.879, site: 'https://www.whiteface.com/',         lifts: 11, runs: 85,  passes: [], parking: { reservations: false, url: null, note: null } },
  { name: 'Gore',            slug: 'gore',         lat: 43.683, lon: -74.019, site: 'https://goremountain.com/',          lifts: 14, runs: 104, passes: [], parking: { reservations: false, url: null, note: null } },
  { name: 'Belleayre',       slug: 'belleayre',    lat: 42.130, lon: -74.502, site: 'https://www.belleayre.com/',          lifts: 8,  runs: 66,  passes: [], parking: { reservations: false, url: null, note: null } },
];

/* Roads. `live` roads are covered by the New England 511 C2C incident
   feed (one fetch per state: Vermont / New Hampshire / Maine,
   incidentData only). `routes` are the roadway labels the feed uses
   (e.g. "I-89", "VT-100") — incidents are matched by roadway, so a road
   spanning two states (US-2: ME + NH) checks both feeds. `link` is the
   state 511 map to check when the feed is down (live roads) or instead
   of a feed (link-only roads). Link-only roads have no keyless live feed:
   NY 511 and PennDOT RCRS both require registration, and MassDOT's
   Mass511 has no public data feed — verified Dec 1, 2026. */
const ROADS = [
  { id: 'i89',   label: 'I-89',   sub: 'Burlington – Montpelier – Lebanon',      live: true, state: 'Vermont',     routes: ['I-89'],   link: 'https://www.newengland511.org/' },
  { id: 'i91',   label: 'I-91',   sub: 'White River Jct – St. Johnsbury',        live: true, state: 'Vermont',     routes: ['I-91'],   link: 'https://www.newengland511.org/' },
  { id: 'i93',   label: 'I-93',   sub: 'Boston – Franconia Notch',               live: true, state: 'NewHampshire', routes: ['I-93'],  link: 'https://www.newengland511.org/' },
  { id: 'vt100', label: 'VT-100', sub: 'The Green Mountain spine',               live: true, state: 'Vermont',     routes: ['VT-100'], link: 'https://www.newengland511.org/' },
  { id: 'vt4',   label: 'VT-4',   sub: 'Killington – Woodstock',                 live: true, state: 'Vermont',     routes: ['VT-4'],   link: 'https://www.newengland511.org/' },
  { id: 'nh16',  label: 'NH-16',  sub: 'North Conway · Attitash & Wildcat',      live: true, state: 'NewHampshire', routes: ['NH-16'], link: 'https://www.newengland511.org/' },
  { id: 'i95',   label: 'I-95',   sub: 'Portland – Bangor',                      live: true, state: 'Maine',       routes: ['I-95'],   link: 'https://www.newengland511.org/' },
  { id: 'us2',   label: 'US-2',   sub: 'Bethel – Gorham · Sunday River',         live: true, state: 'Maine',       routes: ['US-2'],   link: 'https://www.newengland511.org/', extraStates: ['NewHampshire'] },
  { id: 'i87',   label: 'I-87',   sub: 'Northway · Albany – Lake Placid',        live: false, state: 'New York',    routes: ['I-87'],   link: 'https://www.511ny.org/' },
  { id: 'i90',   label: 'I-90',   sub: 'Mass Pike · Boston – Berkshires',        live: false, state: 'Massachusetts', routes: ['I-90'], link: 'https://www.mass511.com/' },
  { id: 'i80',   label: 'I-80',   sub: 'Poconos · Camelback & Blue Mountain',    live: false, state: 'Pennsylvania', routes: ['I-80'],  link: 'https://www.511pa.com/' },
  { id: 'i76',   label: 'I-76',   sub: 'US-219 · Seven Springs',                 live: false, state: 'Pennsylvania', routes: ['I-76'],  link: 'https://www.511pa.com/' },
  { id: 'i84',   label: 'I-84',   sub: 'Newburgh – Scranton · Mountain Creek',   live: false, state: 'New York',    routes: ['I-84'],   link: 'https://www.511ny.org/', linkNote: 'NJ side: 511nj.org' },
];

/* NWS grid points resolved once (Dec 1, 2026) via api.weather.gov /points —
   hardcoded so the Worker never does the 2-step lookup per request.
   BTV = NWS Burlington, ALY = Albany, GYX = Gray/Portland ME,
   PHI = Philadelphia/Mt. Holly, CTP = State College PA. Tremblant has
   no NWS point (US NWS does not cover Quebec — /points returns 404), so
   it gets Open-Meteo only. */
const PLACES = [
  { name: 'Stowe',            lat: 44.47, lon: -72.69, nws: { office: 'BTV', x: 106, y: 59 } },
  { name: 'Killington',       lat: 43.63, lon: -72.80, nws: { office: 'BTV', x: 109, y: 20 } },
  { name: 'Stratton',         lat: 43.11, lon: -72.91, nws: { office: 'ALY', x: 97, y: 88 } },
  { name: 'Sugarbush',        lat: 44.16, lon: -72.89, nws: { office: 'BTV', x: 102, y: 44 } },
  { name: 'Jay Peak',         lat: 44.94, lon: -72.50, nws: { office: 'BTV', x: 108, y: 82 } },
  { name: 'Tremblant',        lat: 46.21, lon: -74.58, nws: null },
  { name: 'Lincoln NH',       lat: 44.04, lon: -71.68, nws: { office: 'GYX', x: 22, y: 67 } },
  { name: 'North Conway NH',  lat: 44.05, lon: -71.13, nws: { office: 'GYX', x: 40, y: 70 } },
  { name: 'Bethel ME',        lat: 44.41, lon: -70.79, nws: { office: 'GYX', x: 49, y: 89 } },
  { name: 'Carrabassett Valley ME', lat: 45.03, lon: -70.31, nws: { office: 'GYX', x: 59, y: 120 } },
  { name: 'Newbury NH',       lat: 43.32, lon: -72.06, nws: { office: 'GYX', x: 15, y: 32 } },
  { name: 'Hunter NY',        lat: 42.20, lon: -74.22, nws: { office: 'ALY', x: 60, y: 40 } },
  { name: 'Lake Placid NY',   lat: 44.28, lon: -73.99, nws: { office: 'BTV', x: 64, y: 43 } },
  { name: 'Poconos PA',       lat: 41.04, lon: -75.35, nws: { office: 'PHI', x: 36, y: 127 } },
  { name: 'Seven Springs PA', lat: 40.02, lon: -79.30, nws: { office: 'CTP', x: 24, y: 16 } },
  { name: 'Berkshires MA',    lat: 42.58, lon: -73.01, nws: { office: 'ALY', x: 97, y: 64 } },
  { name: 'Okemo / Mount Snow', lat: 43.40, lon: -72.72, nws: { office: 'BTV', x: 113, y: 10 } },
  { name: 'Vernon NJ',        lat: 41.18, lon: -74.52, nws: { office: 'PHI', x: 63, y: 137 } },
];

async function fetchTimeout(url, ms, opts = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal, headers: { 'User-Agent': UA, ...(opts.headers || {}) } });
  } finally { clearTimeout(t); }
}

async function fetchJSON(url, ms, opts = {}) {
  const r = await fetchTimeout(url, ms, opts);
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
  return r.json();
}

async function fetchText(url, ms) {
  const r = await fetchTimeout(url, ms);
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
  return r.text();
}

/* ---- New England 511 C2C incidents (VT / NH / ME) ---- */
/* One fetch per state, incidentData only. The multi-network /
   multi-dataType form of this endpoint 500s intermittently (observed
   Dec 1, 2026 — the VT-only form returned 200 while the 3-state form
   500ed minutes apart), so each state is fetched separately and a
   failed state degrades its roads to "unavailable" + a 511 link rather
   than failing the whole response. Incident XML (C2C schema, verified
   live Dec 1, 2026): <incident><desc>…</desc><startLocation><city>
   <roadway>I-91</roadway>…</startLocation><severity>Low</severity>
   <eventType>Other</eventType>…</incident>. Roadway labels match the
   ROADS routes ("I-89", "VT-100", "NH-16", "US-2"). Note the feed
   includes long-term construction (e.g. a VT-31 bridge rehab from
   Apr 2025), so cards show each incident's description and severity
   rather than treating every incident as a fresh crash. */
function decodeEntities(s) {
  return s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'");
}

function parseNE511Incidents(xml) {
  const out = [];
  if (!xml) return out;
  for (const [block] of xml.matchAll(/<incident[\s>][\s\S]*?<\/incident>/gi)) {
    const pick = (re) => { const m = block.match(re); return m ? decodeEntities(m[1]).replace(/\s+/g, ' ').trim() : ''; };
    const desc = pick(/<desc>([\s\S]*?)<\/desc>/i);
    const roadway = pick(/<roadway>([^<]+)<\/roadway>/i);
    const city = pick(/<city>([^<]+)<\/city>/i);
    const severity = pick(/<severity>([^<]+)<\/severity>/i);
    const eventType = pick(/<eventType>([^<]+)<\/eventType>/i);
    const isClosure = /clos/i.test(eventType) || /RoadClosure\s*=\s*"true"/i.test(block);
    if (!desc && !roadway) continue;
    out.push({ desc, roadway, city, severity, eventType, isClosure });
  }
  return out;
}

async function fetchNE511State(state) {
  try {
    const xml = await fetchText(`https://nec-por.ne-compass.com/NEC.XmlDataPortal/api/c2c?networks=${state}&dataTypes=incidentData`, 8000);
    return parseNE511Incidents(xml);
  } catch (e) {
    return null; // state feed down — its roads degrade to unavailable + link
  }
}

const normRoad = (s) => String(s || '').replace(/[\s-]/g, '').toUpperCase();

/* ---- Direct lift status ---- */
/* One retry on failure: the Alterra feed occasionally returns an HTML
   error page or times out (observed on the Tahoe build Dec 1, 2026).
   The retry adds at most 4 fetches (2 Alterra feeds × 2 fetches) in
   the worst case, keeping the total under the 50-subrequest limit
   (42 + 4 = 46). */
async function retryOnce(fn, delayMs = 500) {
  try { return await fn(); }
  catch (e) {
    await new Promise((r) => setTimeout(r, delayMs));
    return fn();
  }
}

function numOrNull(v) {
  if (v == null) return null;
  const s = String(v).trim();
  if (s === '' || s === '--' || s.toLowerCase() === 'n/a') return null;
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : null;
}

/* Resort-reported snow from the mtnpowder SnowReport. "--"/"N/A" become
   null; 24h prefers the AllMountain figure, falling back to mid-mountain
   then base. Returns null when nothing usable is reported. */
function parseAlterraSnow(sr) {
  if (!sr) return null;
  const baseRangeRaw = sr.SnowBaseRangeIn != null ? String(sr.SnowBaseRangeIn).trim() : '';
  const baseRange = baseRangeRaw !== '' && baseRangeRaw !== '--' ? baseRangeRaw : null;
  const last24 = numOrNull(sr.AllMountain && sr.AllMountain.Last24HoursIn)
    ?? numOrNull(sr.MidMountainArea && sr.MidMountainArea.Last24HoursIn)
    ?? numOrNull(sr.BaseArea && sr.BaseArea.Last24HoursIn);
  const storm = numOrNull(sr.StormTotalIn);
  const season = numOrNull(sr.SeasonTotalIn);
  const condRaw = sr.BaseConditions != null ? String(sr.BaseConditions).trim() : '';
  const conditions = condRaw !== '' && condRaw !== '--' && condRaw.toLowerCase() !== 'n/a' ? condRaw : null;
  const updated = sr.LastUpdate || null;
  if (baseRange == null && last24 == null && storm == null && season == null && conditions == null) return null;
  return { baseRangeIn: baseRange, last24In: last24, stormIn: storm, seasonIn: season, conditions, updated };
}

/* Alterra (Stratton, Sugarbush): two-step. The resort's public mtnfeed
   JSON hands out a bearer token + resort IDs; the mtnpowder feed then
   returns live lifts AND a resort-reported SnowReport. Status field is
   StatusEnglish ('open'/'closed'/…). Ported from
   NietoSkunk/ski-resort-lift-status (src/liftstatus/apis/alterra.py).
   Snow fields verified live Dec 1, 2026 (Stratton 0/14, Sugarbush 0/16). */
async function fetchAlterra(resort) {
  const feed = await fetchJSON(resort.direct.feedUrl, 5000);
  const token = feed.bearerToken;
  const ids = feed.resortIds;
  if (!token || !Array.isArray(ids) || !ids.length) throw new Error('mtnfeed: no bearer token / resort IDs');
  const q = ids.map((id) => `resortId[]=${encodeURIComponent(id)}`).join('&');
  const data = await fetchJSON(`https://mtnpowder.com/feed/v3.json?bearer_token=${encodeURIComponent(token)}&${q}`, 6000);
  if (!data || !Array.isArray(data.Resorts) || !data.Resorts.length) throw new Error('mtnpowder: no Resorts');
  let open = 0, total = 0;
  for (const rz of data.Resorts) {
    for (const area of rz.MountainAreas || []) {
      for (const lift of area.Lifts || []) {
        total++;
        const s = String(lift.StatusEnglish || '').toLowerCase();
        const icon = String(lift.StatusIcon || '').toLowerCase();
        if (s === 'open' || (!s && (icon === 'open' || icon === 'ouvert'))) open++;
      }
    }
  }
  if (!total) throw new Error('mtnpowder: no lifts listed');
  const sr = (data.Resorts.find((rz) => rz.SnowReport) || {}).SnowReport || null;
  return { liftsOpen: open, liftsTotal: total, status: open > 0 ? 'open' : 'closed', snow: parseAlterraSnow(sr) };
}

/* Vail/Epic (Stowe, Okemo, Mount Snow, Sunapee, Attitash, Wildcat,
   Crotched, Hunter, Seven Springs): the resort's own
   terrain-and-lift-status.aspx page embeds the lift board as JSON in a
   <script type="module"> line: `FR.TerrainStatusFeed = {...};`. Ported
   from NietoSkunk/ski-resort-lift-status (src/liftstatus/apis/epic.py).
   Currently Akamai-blocked from datacenter fetches (returns a 1,868-byte
   error page even with browser headers), so these 9 show "unavailable"
   — the fetcher stays in the code in case the Worker's egress works. */
async function fetchEpic(resort) {
  const html = await fetchText(resort.direct.pageUrl, 8000);
  const candidates = [];
  for (const line of html.split('\n')) {
    const i = line.indexOf('FR.TerrainStatusFeed');
    if (i < 0) continue;
    const eq = line.indexOf(' = ', i);
    if (eq < 0) continue;
    let jsonText = line.slice(eq + 3).trim();
    if (jsonText.endsWith(';')) jsonText = jsonText.slice(0, -1);
    try { candidates.push(JSON.parse(jsonText)); } catch (e) { /* not JSON, keep looking */ }
  }
  let feed = null;
  for (const c of candidates) {
    if (c && Array.isArray(c.Lifts) && typeof c.Date === 'string' && !c.Date.includes('Date(')) { feed = c; break; }
  }
  if (!feed) feed = candidates.find((c) => c && Array.isArray(c.Lifts)) || null;
  if (!feed) throw new Error('epic: no TerrainStatusFeed JSON found in page');
  const lifts = feed.Lifts;
  if (!lifts.length) return { liftsOpen: 0, liftsTotal: 0, status: 'closed' };
  const open = lifts.filter((l) => l.Status === 'Open').length;
  return { liftsOpen: open, liftsTotal: lifts.length, status: open > 0 ? 'open' : 'closed' };
}

/* POWDR/Killington DOR (Killington, Pico): the mountain-report page is
   a DOR dashboard; the lift row shows the count as "3/19". The label is
   "Open Lifts" on Pico but "Scheduled Lifts" on Killington (same DOR
   platform — the label varies by resort/season state), so both are
   tried. Verified live Dec 1, 2026 (Killington 3/19 via "Scheduled
   Lifts", Pico 0/7 via "Open Lifts"). */
function parseDor(html) {
  for (const label of ['Open Lifts', 'Scheduled Lifts']) {
    const re = new RegExp(label + '<\\/div>[\\s\\S]{0,500}?dor-bar-count">(\\d+)\\s*\\/\\s*(\\d+)<');
    const m = html.match(re);
    if (m) return { liftsOpen: Number(m[1]), liftsTotal: Number(m[2]) };
  }
  throw new Error('dor: no Open/Scheduled Lifts bar count');
}

async function fetchDor(resort) {
  const html = await fetchText(resort.direct.pageUrl, 8000);
  const r = parseDor(html);
  return { liftsOpen: r.liftsOpen, liftsTotal: r.liftsTotal, status: r.liftsOpen > 0 ? 'open' : 'closed' };
}

/* Boyne printable reports (Loon, Sunday River, Sugarloaf) — three
   templates on the same Azure feed, each with its own parser.
   Loon: stats block `<span class="stat">0<sup> / 14</sup></span>
   <span class="label">Lifts</span>` plus Snow 24 Hours / Base Depth
   stats. Verified live Dec 1, 2026 (0/14 lifts, 0" 24h, 0"-0" base). */
function parseBoyneLoon(html) {
  const m = html.match(/<span class="stat">(\d+)<sup> \/ (\d+)<\/sup><\/span>\s*<span class="label">Lifts<\/span>/);
  if (!m) throw new Error('boyne-loon: no Lifts stat');
  const s24 = html.match(/<span class="stat">(\d+)<sup>"<\/sup><\/span>\s*<span class="label">Snow 24 Hours<\/span>/);
  const base = html.match(/<span class="stat">(\d+)(?:&quot;|")-(\d+)(?:&quot;|")<sup>"<\/sup><\/span>\s*<span class="label">Base Depth<\/span>/);
  const snow = (s24 || base)
    ? { baseRangeIn: base ? `${base[1]} - ${base[2]}` : null, last24In: s24 ? Number(s24[1]) : null, stormIn: null, seasonIn: null, conditions: null, updated: null }
    : null;
  return { liftsOpen: Number(m[1]), liftsTotal: Number(m[2]), snow };
}

/* Sunday River: conditions bar `<h2>OPEN LIFTS</h2> 1<br /> …
   <div class="caption" id="lifts_caption">LIFTS OF 19</div>` plus
   BASE DEPTH and SNOWFALL (overnight) fields. Verified live Dec 1,
   2026 (1/19 lifts, 0'' base, 0'' overnight). */
function parseBoyneSR(html) {
  const m = html.match(/OPEN LIFTS<\/h2>\s*(\d+)<br \/>[\s\S]{0,300}?LIFTS OF (\d+)/i);
  if (!m) throw new Error('boyne-sr: no OPEN LIFTS bar');
  const base = html.match(/BASE DEPTH<\/h2>\s*<span[^>]*>\s*<text>(\d+)''<\/text>/i);
  const snow24 = html.match(/SNOWFALL<\/h2>\s*(\d+)''/i);
  const snow = (base || snow24)
    ? { baseRangeIn: base ? base[1] : null, last24In: snow24 ? Number(snow24[1]) : null, stormIn: null, seasonIn: null, conditions: null, updated: null }
    : null;
  return { liftsOpen: Number(m[1]), liftsTotal: Number(m[2]), snow };
}

/* Sugarloaf: conditions bar `<h2>OPEN LIFTS</h2> 2` — no total in the
   bar, so the total comes from the static lifts field (15, OpenSkiMap).
   SNOWFALL (overnight) field present. Verified live Dec 1, 2026
   (2 lifts open, 0'' overnight). */
function parseBoyneSL(html) {
  const m = html.match(/OPEN LIFTS<\/h2>\s*(\d+)\s*<\/div>/i);
  if (!m) throw new Error('boyne-sl: no OPEN LIFTS bar');
  const snow24 = html.match(/SNOWFALL<\/h2>\s*(\d+)''/i);
  const snow = snow24
    ? { baseRangeIn: null, last24In: Number(snow24[1]), stormIn: null, seasonIn: null, conditions: null, updated: null }
    : null;
  return { liftsOpen: Number(m[1]), liftsTotal: null, snow };
}

async function fetchBoyne(resort) {
  const html = await fetchText(resort.direct.pageUrl, 8000);
  let r;
  if (resort.direct.kind === 'boyne-loon') r = parseBoyneLoon(html);
  else if (resort.direct.kind === 'boyne-sr') r = parseBoyneSR(html);
  else if (resort.direct.kind === 'boyne-sl') r = parseBoyneSL(html);
  else throw new Error('boyne: unknown parser ' + resort.direct.kind);
  const total = r.liftsTotal != null ? r.liftsTotal : resort.lifts;
  return { liftsOpen: r.liftsOpen, liftsTotal: total, status: r.liftsOpen > 0 ? 'open' : 'closed', snow: r.snow || null };
}

/* Saddleback: public JSON API (Netlify function). liftStatus gives
   {totalLifts, openLifts}; snow gives snowTotalDepth (base),
   freshSnowFallDepth24H and snowFallDepthCompleteSeason (season).
   Values are null off-season, so the snow line only appears when the
   resort reports numbers. Verified live Dec 1, 2026 (0/6 lifts). */
async function fetchSaddleback(resort) {
  const json = await fetchJSON(resort.direct.apiUrl, 8000);
  const d = json.data || {};
  const ls = d.liftStatus || {};
  if (ls.totalLifts == null || ls.openLifts == null) throw new Error('saddleback: no liftStatus');
  const snow = d.snow || {};
  const base = numOrNull(snow.snowTotalDepth && snow.snowTotalDepth.value);
  const last24 = numOrNull(snow.freshSnowFallDepth24H && snow.freshSnowFallDepth24H.value);
  const season = numOrNull(snow.snowFallDepthCompleteSeason && snow.snowFallDepthCompleteSeason.value);
  const snowOut = (base != null || last24 != null || season != null)
    ? { baseRangeIn: base != null ? String(base) : null, last24In: last24, stormIn: null, seasonIn: season, conditions: null, updated: null }
    : null;
  return { liftsOpen: Number(ls.openLifts), liftsTotal: Number(ls.totalLifts), status: Number(ls.openLifts) > 0 ? 'open' : 'closed', snow: snowOut };
}

/* Cannon: the mountain-report page is Next.js; the __NEXT_DATA__ JSON
   carries lift objects with `title` + `liftStatus` ("open"/"closed").
   Walk the whole payload and collect every object with both fields —
   robust to field order and to the page's area grouping. Verified live
   Dec 1, 2026 (9 lifts, all closed). */
function collectCannonLifts(node, out) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const el of node) collectCannonLifts(el, out); return; }
  if (typeof node.title === 'string' && typeof node.liftStatus === 'string') {
    out.push({ title: node.title, status: node.liftStatus });
    return;
  }
  for (const v of Object.values(node)) collectCannonLifts(v, out);
}

async function fetchCannon(resort) {
  const html = await fetchText(resort.direct.pageUrl, 8000);
  const m = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
  if (!m) throw new Error('cannon: no __NEXT_DATA__');
  let nd;
  try { nd = JSON.parse(m[1]); } catch (e) { throw new Error('cannon: __NEXT_DATA__ not JSON'); }
  const lifts = [];
  collectCannonLifts(nd, lifts);
  if (!lifts.length) throw new Error('cannon: no lifts in __NEXT_DATA__');
  const open = lifts.filter((l) => l.status.toLowerCase() === 'open').length;
  return { liftsOpen: open, liftsTotal: lifts.length, status: open > 0 ? 'open' : 'closed' };
}

/* Try the resort's direct source; returns null on any failure so the
   caller can degrade to "unavailable". Never guesses. */
async function fetchDirectLift(resort) {
  try {
    let r;
    if (resort.direct.kind === 'alterra') r = await retryOnce(() => fetchAlterra(resort));
    else if (resort.direct.kind === 'epic') r = await fetchEpic(resort);
    else if (resort.direct.kind === 'dor') r = await fetchDor(resort);
    else if (resort.direct.kind.startsWith('boyne')) r = await fetchBoyne(resort);
    else if (resort.direct.kind === 'saddleback') r = await fetchSaddleback(resort);
    else if (resort.direct.kind === 'cannon') r = await fetchCannon(resort);
    else return null;
    return { ...resort, liftsOpen: r.liftsOpen, runsOpen: null, status: r.status, source: 'direct', snow: r.snow || null };
  } catch (e) {
    return null;
  }
}

async function fetchResortLift(resort) {
  if (resort.direct) {
    const d = await fetchDirectLift(resort);
    if (d) return d;
    return { ...resort, status: 'unknown', liftsOpen: null, runsOpen: null, source: 'unavailable' };
  }
  return { ...resort, status: 'unknown', liftsOpen: null, runsOpen: null, source: 'unavailable' };
}

/* ---- Open-Meteo (one multi-location call, 4 models, 7 days) ---- */
/* With `models` set, each daily variable comes back suffixed per model
   (snowfall_sum_best_match, snowfall_sum_gfs_seamless, ...). Headline
   snowfall is best_match; snowLo/snowHi are the spread across models. */
const OM_MODELS = ['best_match', 'gfs_seamless', 'ecmwf_ifs025', 'icon_seamless'];
function meteoURL(locs) {
  const lat = locs.map((l) => l.lat).join(',');
  const lon = locs.map((l) => l.lon).join(',');
  return `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
    `&daily=temperature_2m_max,temperature_2m_min,snowfall_sum,wind_speed_10m_max` +
    `&current=temperature_2m,wind_speed_10m,snowfall` +
    `&timezone=America%2FNew_York&forecast_days=7` +
    `&temperature_unit=fahrenheit&wind_speed_unit=mph&precipitation_unit=inch` +
    `&models=${OM_MODELS.join(',')}`;
}

function modelVal(d, base, model, j) {
  const v = d[`${base}_${model}`] && d[`${base}_${model}`][j];
  return v == null ? null : v;
}

function normalizeMeteo(raw, locs) {
  const arr = Array.isArray(raw) ? raw : [raw];
  return arr.map((r, i) => {
    const d = r.daily || {};
    const days = (d.time || []).map((t, j) => {
      const snows = OM_MODELS.map((m) => modelVal(d, 'snowfall_sum', m, j)).filter((v) => v != null);
      const hi = modelVal(d, 'temperature_2m_max', 'best_match', j) ?? modelVal(d, 'temperature_2m_max', 'gfs_seamless', j);
      const lo = modelVal(d, 'temperature_2m_min', 'best_match', j) ?? modelVal(d, 'temperature_2m_min', 'gfs_seamless', j);
      const wind = modelVal(d, 'wind_speed_10m_max', 'best_match', j) ?? modelVal(d, 'wind_speed_10m_max', 'gfs_seamless', j);
      const snowIn = modelVal(d, 'snowfall_sum', 'best_match', j) ?? (snows.length ? snows[0] : 0);
      return {
        date: t,
        hiF: hi == null ? null : Math.round(hi),
        loF: lo == null ? null : Math.round(lo),
        snowIn: Math.round((snowIn || 0) * 10) / 10,
        snowLo: snows.length ? Math.round(Math.min(...snows) * 10) / 10 : null,
        snowHi: snows.length ? Math.round(Math.max(...snows) * 10) / 10 : null,
        windMph: wind == null ? null : Math.round(wind),
      };
    });
    const c = r.current || {};
    const temp = c.temperature_2m ?? c.temperature_2m_best_match ?? null;
    const wind = c.wind_speed_10m ?? c.wind_speed_10m_best_match ?? null;
    const snow = c.snowfall ?? c.snowfall_best_match ?? null;
    return {
      name: locs[i].name,
      current: temp != null
        ? { tempF: Math.round(temp), windMph: wind == null ? null : Math.round(wind), snowIn: snow || 0 }
        : null,
      days,
    };
  });
}

/* ---- Open-Meteo hourly (18 places only): snowfall + freezing level ----
   Used for day/night snowfall splits and the snow level per day. */
function meteoHourlyURL(locs) {
  const lat = locs.map((l) => l.lat).join(',');
  const lon = locs.map((l) => l.lon).join(',');
  return `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
    `&hourly=snowfall,freezing_level_height` +
    `&timezone=America%2FNew_York&forecast_days=7` +
    `&precipitation_unit=inch`;
}

/* Per location: { [date]: { snowDay, snowNight, snowLevelFt } }.
   Day = 06:00–17:59 local, night = 18:00–05:59. Snow level = median
   freezing level (m → ft) during hours with snow, else median all day. */
function normalizeHourly(raw, locs) {
  const arr = Array.isArray(raw) ? raw : [raw];
  const out = {};
  arr.forEach((r, i) => {
    const h = r.hourly || {};
    const times = h.time || [];
    const snow = h.snowfall || [];
    const flh = h.freezing_level_height || [];
    const byDate = {};
    times.forEach((t, k) => {
      const date = t.slice(0, 10);
      const hour = Number(t.slice(11, 13));
      const s = snow[k] || 0;
      const b = byDate[date] || (byDate[date] = { day: 0, night: 0, flhSnow: [], flhAll: [] });
      if (hour >= 6 && hour < 18) b.day += s; else b.night += s;
      if (flh[k] != null) {
        b.flhAll.push(flh[k]);
        if (s > 0.05) b.flhSnow.push(flh[k]);
      }
    });
    const days = {};
    for (const [date, b] of Object.entries(byDate)) {
      const flhList = b.flhSnow.length ? b.flhSnow : b.flhAll;
      const levelFt = flhList.length ? Math.round(median(flhList) * 3.28084 / 100) * 100 : null;
      days[date] = {
        snowDay: Math.round(b.day * 10) / 10,
        snowNight: Math.round(b.night * 10) / 10,
        snowLevelFt: levelFt,
      };
    }
    out[locs[i].name] = days;
  });
  return out;
}

function median(nums) {
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/* ---- NWS (api.weather.gov): human-adjusted grid forecast ---- */
const NWS_UA = 'icecoast-conditions-site (icecoast.jeffventures.org)';
const MM_PER_IN = 25.4;   // snowfallAmount uom is wmoUnit:mm (verified live Dec 1, 2026)
const M_PER_IN = 39.3701; // fallback if a grid ever reports meters

async function fetchNWS(place) {
  const { office, x, y } = place.nws;
  const j = await fetchJSON(`https://api.weather.gov/gridpoints/${office}/${x},${y}`, 8000, {
    headers: { 'User-Agent': NWS_UA, Accept: 'application/geo+json' },
  });
  return parseNWSGrid(j);
}

/* Grid data: snowfallAmount (uom read from the response — live it is
   wmoUnit:mm, NOT meters), temperature (°C), windSpeed (km/h), each
   a list of { validTime: "<ISO start>/<duration>", value }. Bucket into
   America/New_York calendar days. Null snowfall = 0. */
function parseNWSGrid(j) {
  const props = (j && j.properties) || {};
  const snowUom = (props.snowfallAmount && props.snowfallAmount.uom) || '';
  const snowFactor = snowUom.indexOf('mm') !== -1 ? 1 / MM_PER_IN : M_PER_IN;
  const fmtDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
  const byDate = {};
  const bucket = (values, fn) => {
    for (const v of values || []) {
      if (!v || !v.validTime || v.value == null) continue;
      const start = new Date(v.validTime.split('/')[0]);
      if (Number.isNaN(start.getTime())) continue;
      const date = fmtDay.format(start);
      const b = byDate[date] || (byDate[date] = { snowRaw: 0, hiC: -Infinity, loC: Infinity, windKmh: 0 });
      fn(b, v.value);
    }
  };
  bucket(props.snowfallAmount && props.snowfallAmount.values, (b, v) => { b.snowRaw += v; });
  bucket(props.temperature && props.temperature.values, (b, v) => { b.hiC = Math.max(b.hiC, v); b.loC = Math.min(b.loC, v); });
  bucket(props.windSpeed && props.windSpeed.values, (b, v) => { b.windKmh = Math.max(b.windKmh, v); });
  const c2f = (c) => Math.round(c * 9 / 5 + 32);
  return Object.keys(byDate).sort().slice(0, 7).map((date) => {
    const b = byDate[date];
    return {
      date,
      snowIn: Math.round(b.snowRaw * snowFactor * 10) / 10,
      hiF: b.hiC === -Infinity ? null : c2f(b.hiC),
      loF: b.loC === Infinity ? null : c2f(b.loC),
      windMph: Math.round(b.windKmh * 0.621371),
    };
  });
}

/* ---- /api/conditions ---- */
async function buildConditions() {
  const meteoLocs = PLACES.concat(RESORTS.map((r) => ({ name: r.name, lat: r.lat, lon: r.lon })));

  const [ne511, meteo, meteoHourly, nwsList, resortLifts] = await Promise.all([
    Promise.all(['Vermont', 'NewHampshire', 'Maine'].map(fetchNE511State)),
    fetchJSON(meteoURL(meteoLocs), 12000).catch(() => null),
    fetchJSON(meteoHourlyURL(PLACES), 12000).catch(() => null),
    Promise.all(PLACES.map((p) => (p.nws ? fetchNWS(p).catch(() => null) : Promise.resolve(null)))),
    Promise.all(RESORTS.map(fetchResortLift)),
  ]);
  const incidentsByState = {
    Vermont: ne511[0] || [],
    NewHampshire: ne511[1] || [],
    Maine: ne511[2] || [],
  };
  const ne511Live = ne511.some((x) => x !== null);

  const roads = ROADS.map((r) => {
    if (!r.live) {
      return {
        id: r.id, badge: 'unknown', badgeLabel: 'No live feed — check 511',
        detail: `No keyless live feed for ${r.state} roads — check the state 511 page before you leave.`,
        link: r.link, linkNote: r.linkNote || null, incidents: [],
      };
    }
    const states = [r.state].concat(r.extraStates || []);
    // A road is "feed down" when every state it checks returned null.
    const stateResults = states.map((s) => {
      const idx = ['Vermont', 'NewHampshire', 'Maine'].indexOf(s);
      return ne511[idx];
    });
    const allDown = stateResults.every((x) => x === null);
    if (allDown) {
      return {
        id: r.id, badge: 'unknown', badgeLabel: 'Status unavailable',
        detail: 'The New England 511 feed did not respond — check the 511 map before you leave.',
        link: r.link, linkNote: r.linkNote || null, incidents: [],
      };
    }
    const incidents = [];
    for (const s of states) {
      for (const inc of incidentsByState[s] || []) {
        if (r.routes.some((rt) => normRoad(inc.roadway) === normRoad(rt))) incidents.push(inc);
      }
    }
    const closed = incidents.some((i) => i.isClosure);
    const badge = closed ? 'closed' : incidents.length ? 'chains' : 'open';
    const badgeLabel = closed ? 'Road closed' : incidents.length ? 'Incident reported' : 'No incidents reported';
    const detail = incidents.length
      ? incidents.slice(0, 4).map((i) => `${i.city ? i.city + ': ' : ''}${i.desc}`).join(' · ')
      : 'No incidents reported on this route.';
    return {
      id: r.id, badge, badgeLabel,
      detail: detail.length > 600 ? detail.slice(0, 600) + '…' : detail,
      link: r.link, linkNote: r.linkNote || null,
      incidents: incidents.slice(0, 4).map((i) => ({
        desc: i.desc, city: i.city, severity: i.severity, eventType: i.eventType, isClosure: i.isClosure,
      })),
    };
  });

  // Weather: Open-Meteo multi-model base; NWS headline snow for the 17
  // places with a grid point; hourly snow level + day/night splits.
  const wxAll = meteo ? normalizeMeteo(meteo, meteoLocs) : [];
  const wxByName = {};
  wxAll.forEach((w) => { wxByName[w.name] = w; });
  const hourlyByName = meteoHourly ? normalizeHourly(meteoHourly, PLACES) : {};
  const nwsByName = {};
  nwsList.forEach((n, i) => { if (n) nwsByName[PLACES[i].name] = n; });

  for (const p of PLACES) {
    let w = wxByName[p.name];
    const nwsDays = nwsByName[p.name];
    if (!w && nwsDays) {
      // Open-Meteo down but NWS up: build the place card from NWS alone.
      w = { name: p.name, current: null, days: nwsDays.map((d) => ({ ...d, snowLo: null, snowHi: null, snowSrc: 'nws' })) };
      wxByName[p.name] = w;
    }
    if (!w) continue;
    const nwsMap = {};
    (nwsDays || []).forEach((d) => { nwsMap[d.date] = d; });
    const hourlyMap = hourlyByName[p.name] || {};
    w.days = w.days.map((d) => {
      const n = nwsMap[d.date];
      const h = hourlyMap[d.date];
      return {
        ...d,
        snowIn: n ? n.snowIn : d.snowIn,
        snowSrc: n ? 'nws' : 'open-meteo',
        // NWS temps/wind fill gaps only; Open-Meteo stays the temp source.
        hiF: d.hiF ?? (n ? n.hiF : null),
        loF: d.loF ?? (n ? n.loF : null),
        windMph: d.windMph ?? (n ? n.windMph : null),
        snowDay: h ? h.snowDay : null,
        snowNight: h ? h.snowNight : null,
        snowLevelFt: h ? h.snowLevelFt : null,
      };
    });
    w.snowSrc = w.days.some((d) => d.snowSrc === 'nws') ? 'nws' : 'open-meteo';
  }

  const resorts = resortLifts.map((r) => ({
    name: r.name, site: r.site,
    liftsTotal: r.lifts, runsTotal: r.runs,
    liftsOpen: r.liftsOpen, runsOpen: r.runsOpen,
    status: r.status,
    source: r.source,
    passes: r.passes || [],
    snow: r.snow || null,
    parking: r.parking || { reservations: false, url: null, note: null },
    statusNote: r.status === 'unknown' ? 'Live lift status unavailable — check the resort site.' : null,
  }));

  const directCount = resortLifts.filter((r) => r.source === 'direct').length;
  const nwsCount = Object.keys(nwsByName).length;

  return {
    updatedAt: new Date().toISOString(),
    roads,
    resorts,
    weather: PLACES.map((p) => wxByName[p.name]).filter(Boolean),
    resortWx: wxByName,
    sources: {
      ne511: ne511Live ? 'live' : 'unavailable',
      directLifts: directCount,
      nws: nwsCount ? 'live' : 'unavailable',
      nwsPlaces: nwsCount,
      openMeteo: meteo ? 'live' : 'unavailable',
    },
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/api/conditions') {
      const cache = caches.default;
      const cacheKey = new Request(url.toString(), request);
      let res = await cache.match(cacheKey);
      if (!res) {
        try {
          const data = await buildConditions();
          res = new Response(JSON.stringify(data), {
            headers: {
              'Content-Type': 'application/json',
              'Cache-Control': `public, max-age=${CACHE_TTL_SECONDS}`,
              'Access-Control-Allow-Origin': '*',
            },
          });
          // Cache a clone; serve the original.
          await cache.put(cacheKey, res.clone());
        } catch (e) {
          return new Response(JSON.stringify({ error: 'conditions unavailable', detail: String(e) }), {
            status: 502, headers: { 'Content-Type': 'application/json' },
          });
        }
      }
      return res;
    }

    if (url.pathname === '/api/health') {
      return new Response(JSON.stringify({ ok: true, time: new Date().toISOString() }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Everything else: static files from ./public (index.html).
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response('Static assets binding (ASSETS) is not configured.', { status: 500 });
  },
};
