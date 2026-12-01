# Ice Coast Conditions — icecoast.jeffventures.org

A single-page dashboard showing, at a glance:

- **Roads to the mountains** — New England 511 incidents for I-89, I-91,
  I-93, VT-100, VT-4, NH-16, I-95 and US-2 (VT / NH / ME), plus link-outs
  to the state 511 pages for I-87, I-90, I-80, I-76 and I-84 (NY / MA /
  PA / NJ), which have no keyless live feed.
- **Resorts** — lift status (direct from the resort where available) +
  parking notes + resort-reported snow + 3-day snow forecast for 43
  Northeast resorts: the Ikon / Epic / Indy resorts in VT, NH, ME, NY,
  MA and PA, plus Tremblant QC (Ikon) and the major pass-less resorts
  (Mad River Glen, Bretton Woods, Cranmore, Gunstock, Bromley, Windham,
  Mountain Creek, Whiteface, Gore, Belleayre). A pass filter (All / Ikon /
  Epic / Indy / Independent) with counts filters the resort grid; every
  card shows its pass badges, and every resort name links to its official
  site.
- **Weather** — today + next 6 days for 18 places serving the resorts.
  Headline snowfall from the National Weather Service (Tremblant is
  Open-Meteo only — NWS does not cover Quebec); model range, snow level
  and day/night split from Open-Meteo. The same pass filter chips sit
  above the weather cards and share one selection with the resort grid:
  a place shows when any resort it serves is on the picked pass. Counts:
  All 18, Ikon 8, Epic 6, Indy 8, Independent 7. Pure client-side
  filtering — zero extra fetches.

Hosted entirely on the **Cloudflare Workers free tier** — no server, no keys,
no paid services. The Worker serves the page and fetches all the live data
server-side (which also avoids browser CORS problems).

## How it works

```
Browser ──► Worker (icecoast.jeffventures.org)
              ├─ /api/conditions ──► New England 511 C2C incident feed
              │                    │  (VT + NH + ME, incidentData only)
              │                    ├─ Direct lift status: Alterra
              │                    │  mtnpowder feed (Stratton, Sugarbush
              │                    │  — also carries resort-reported snow),
              │                    │  Vail status pages (Stowe, Okemo,
              │                    │  Mount Snow, Sunapee, Attitash,
              │                    │  Wildcat, Crotched, Hunter,
              │                    │  Seven Springs),
              │                    │  POWDR/Killington DOR mountain report
              │                    │  (Killington, Pico), Boyne printable
              │                    │  reports (Loon, Sunday River,
              │                    │  Sugarloaf — also carry snow),
              │                    │  Saddleback public JSON API (lifts +
              │                    │  snow), Cannon __NEXT_DATA__ (lifts)
              │                    ├─ NWS grid forecast (17 places,
              │                    │  headline snowfall)
              │                    └─ Open-Meteo multi-model forecast +
              │                       hourly snow level (18 places + 43
              │                       resorts)
              └─ /* ──► static index.html from ./public
```

- `/api/conditions` is cached for **5 minutes** (Cache API + `Cache-Control`),
  so repeat visitors don't hammer the sources.
- One conditions call makes **~42 upstream fetches** (20 lift/status +
  3 NE511 + 17 NWS + 2 Open-Meteo), under the Workers free-tier limit of
  50 subrequests per request. Worst case with Alterra retries (one retry
  each for the two Alterra feeds = +4): 46, still under 50.
- Lift status comes direct from the resort where available (see table
  below). A resort no source can reach shows "Status unavailable" with a
  link to the resort site — the page never guesses open/closed. There is
  **no Liftie fallback** on this site: Liftie is bot-blocked from the
  Worker (confirmed on the Tahoe build), so it would only burn
  subrequests.
- **Season passes:** each resort carries a `passes` array (`ikon` /
  `epic` / `indy`, or `[]` for no major pass), verified Dec 1, 2026
  against the official pass rosters (ikonpass.com, epicpass.com / Vail,
  indyskipass.com). Whiteface, Gore and Belleayre are listed as Indy
  "Allied" resorts, not full partners, so they show as Independent. The
  page renders pass badges on each card and a filter chip row (All / Ikon /
  Epic / Indy / Independent) with per-pass counts.
- **Resort-reported snow:** for Stratton and Sugarbush the Worker parses
  the `SnowReport` from the mtnpowder feed it already fetches for lift
  status — base range, 24h new snow, storm total, season total and the
  resort's conditions text. Loon / Sunday River / Sugarloaf report snow
  in their Boyne printable reports (24h + base depth), and Saddleback's
  API reports base + 24h + season. Zero extra fetches. No verified snow
  source exists for the other resorts, so they show no snow line rather
  than a guess.
- The page auto-refreshes every 10 minutes. Without the Worker (e.g. the
  preview), it fetches the Open-Meteo forecast directly in the browser
  and links out to the state 511 pages for roads.

## Files

| File | What it is |
|---|---|
| `public/index.html` | The whole dashboard (HTML + CSS + JS, no framework) |
| `src/worker.js` | Worker: serves the page, aggregates `/api/conditions` |
| `wrangler.toml` | Worker name, entrypoint, static-assets config |
| `README.md` | This guide |

## Deploy (Jeff — on your Cloudflare account)

### 1. Prerequisites

- A Cloudflare account with the **jeffventures.org** zone active on
  Cloudflare (DNS managed there).
- Node.js 18+ and npm on your Mac (`node -v` to check; install from
  https://nodejs.org if needed).

### 2. Deploy the Worker

```bash
cd ~/icecoast-site          # wherever you put these files
npx wrangler login          # opens Cloudflare in your browser — approve it
npx wrangler deploy         # uploads the Worker + the page
```

First deploy gives you a `*.workers.dev` URL, e.g.
`https://icecoast-conditions.<your-subdomain>.workers.dev`. Open it and
check that the page loads and `/api/conditions` returns JSON
(`https://<that-url>/api/conditions`).

### 3. Attach icecoast.jeffventures.org

In the Cloudflare dashboard:

1. **Workers & Pages** → click **icecoast-conditions** → **Settings** →
   **Domains** → **Add custom domain** → enter `icecoast.jeffventures.org` →
   **Add domain**. Cloudflare creates the DNS record for you.
2. (Alternative: add a `CNAME` in **DNS → Records**: name `icecoast`,
   target `icecoast-conditions.<your-subdomain>.workers.dev`, proxied/on.)

Wait a minute for DNS, then open https://icecoast.jeffventures.org. The lock
icon should show a valid certificate — Cloudflare issues it automatically.

### 4. Verify

- Page loads, "Live · via Cloudflare Worker" pill is green.
- Roads show incident badges (VT/NH/ME live; NY/MA/PA/NJ link out).
- Resorts show lift counts for the 10 direct resorts; the rest say
  "Status unavailable" instead of guessing.
- `/api/health` returns `{"ok": true, ...}`.

### 5. Updating later

Edit `public/index.html` or `src/worker.js`, then run
`npx wrangler deploy` again. That's it — no server to restart.

## Free-tier limits to know about

- **100,000 requests/day** on the Workers free tier. Each page load is
  ~2 requests (page + API call), and the API response is cached 5 minutes,
  so this site would need ~50k visitors/day to come close. No risk of a bill
  — Cloudflare doesn't charge overages on the free tier; requests past the
  limit just get an error page until the next day.
- **CPU time**: 10 ms per request on free tier (the aggregation is mostly
  waiting on upstream fetches, which don't count against CPU).
- **No Cron Triggers on free tier** — not needed; data is fetched on demand
  and cached.
- **No secrets/keys** — every source here is a free public feed.

## Data sources (all verified live Dec 1, 2026)

| Source | URL | What it gives | Notes |
|---|---|---|---|
| New England 511 C2C | `https://nec-por.ne-compass.com/NEC.XmlDataPortal/api/c2c?networks=Vermont&dataTypes=incidentData` (same for NewHampshire, Maine) | Incidents on VT/NH/ME roads: description, roadway, city, severity, event type | Free public feed, no key. **One fetch per state, incidentData only** — the multi-network / multi-dataType form 500s intermittently (observed Dec 1, 2026: VT-only 200 while the 3-state form 500ed minutes apart). A failed state degrades its roads to "unavailable" + a 511 link. The feed includes long-term construction, so cards show each incident's description rather than treating every item as a fresh crash |
| Alterra mtnpowder feed | `https://v4.mtnfeed.com/resorts/stratton.json` (also `sugarbush.json`) → `https://mtnpowder.com/feed/v3.json` | Live lift status + resort-reported snow for Stratton (0/14) and Sugarbush (0/16) | Two-step: the resort JSON hands out a bearer token + resort IDs (Stratton [1], Sugarbush [70]); the feed returns lifts with `StatusEnglish` and a `SnowReport`. No key. **Tremblant is on this feed (1/15 lifts in the full feed) but has no public mtnfeed slug and its full-feed Resort objects carry no resortId, so the Worker cannot fetch it without pulling the ~4 MB full feed — which would blow the free-tier CPU budget on JSON.parse. It shows "unavailable" with a link to tremblant.ca** |
| Vail status pages | `https://www.stowe.com/the-mountain/mountain-conditions/terrain-and-lift-status.aspx` (same path for Okemo, Mount Snow, Sunapee, Attitash, Wildcat, Crotched, Hunter, Seven Springs) | Live lift status for the 9 Vail/Epic resorts | The lift board is embedded JSON (`FR.TerrainStatusFeed`) in the page HTML; parsed server-side with string matching (no DOM in Workers). **Currently Akamai-blocked from datacenter fetches** (returns a 1,868-byte error page even with browser headers), so the Vail 9 show "unavailable" — the fetcher stays in the code in case the Worker's egress works |
| POWDR/Killington DOR | `https://www.killington.com/mountain-report` and `https://www.picomountain.com/mountain-report/` | Live lift status for Killington (3/19) and Pico (0/7) | The "Open Lifts" DOR bar shows the count as "3/19"; parsed with a regex. The POWDR JSON API (`api.killington.com/api/v1/dor/drupal/lifts`) is dead (410) — the DOR page replaced it |
| Boyne printable reports | `https://globalconditionsfeed.azurewebsites.net/{lm,sr,sl}/printablereports` | Live lift status + snow for Loon (0/14, 0" 24h, 0"-0" base), Sunday River (1/19, 0'' overnight, 0'' base) and Sugarloaf (2 open, 0'' overnight) | Three different templates on the same feed: Loon uses a stats block (`<span class="stat">0<sup> / 14</sup></span> <span class="label">Lifts</span>`), Sunday River and Sugarloaf use a conditions bar (`<h2>OPEN LIFTS</h2> 1`). Sugarloaf's bar has no total, so its total (15) comes from OpenSkiMap |
| Saddleback API | `https://saddlebackapi.netlify.app/.netlify/functions/getAll` | Live lift status (0/6) + snow (base, 24h, season) | Public JSON API, no key. Snow values are null off-season, so the snow line only appears when the resort reports numbers |
| Cannon __NEXT_DATA__ | `https://www.cannonmt.com/mountain-report` | Live lift status (9 lifts, all closed at check) | Next.js page; lifts are objects with `title` + `liftStatus` in the `__NEXT_DATA__` JSON. The Worker walks the whole payload and collects every such object, so it is robust to the page's area grouping |
| Season-pass rosters | ikonpass.com (2026/27 Ikon / Ikon Base pages), epicpass.com / Vail Resorts, indyskipass.com/our-resorts/east | Which of Ikon / Epic / Indy each resort is on, 2026-27 | Verified Dec 1, 2026. Ikon: Stratton, Sugarbush, Tremblant (unlimited) + Killington-Pico, Loon, Sunday River, Sugarloaf, Camelback, Blue Mountain PA (7 days; 5 Base). Epic: Stowe, Okemo, Mount Snow, Sunapee, Attitash, Wildcat, Crotched, Hunter + Seven Springs and the PA resorts (Liberty, Roundtop, Whitetail, Jack Frost, Big Boulder, Hidden Valley, Laurel Mountain — not on this site). Indy: Jay Peak, Bolton Valley, Saddleback, Burke, Magic, Cannon, Waterville Valley, Ragged, Black Mountain NH, Berkshire East, Pats Peak, Smugglers' Notch, Catamount, Greek Peak (2 days each). Whiteface, Gore, Belleayre are Indy "Allied", not full partners — Independent on this site |
| Resort parking pages | One official parking page per resort (see `parking` in `src/worker.js` `RESORTS`) | Parking notes (researched Dec 1, 2026 from each resort's official site) | Static data, not fetched live. Only Stowe (paid $30/day at main lots on weekends, holidays & Fri from Jan 8 — free after 2pm) and Killington (free general; K-1 Preferred + valet bookable ahead) have a note; general parking is free and first-come at the other resorts |
| National Weather Service | `https://api.weather.gov/gridpoints/<office>/<x>,<y>` | Headline snowfall, temps, wind for 17 of the 18 places — human-adjusted forecasts on a 2.5 km grid | Free, no key; requires a `User-Agent` header. Grid points were resolved once via `/points/{lat},{lon}` and hardcoded in `src/worker.js` (`PLACES[].nws`); Tremblant has no NWS point (US NWS does not cover Quebec — `/points` returns 404), so it gets Open-Meteo only |
| Open-Meteo | `https://api.open-meteo.com/v1/forecast` | 7-day multi-model forecast (best_match, GFS, ECMWF IFS, ICON) for all 61 locations + hourly snowfall/freezing level for the 18 places | Free, no key, CORS-enabled. The model spread gives the snowfall range; hourly data gives the snow level and day/night splits |
| OpenSkiMap | `https://api.openskimap.org/search` | Resort lift/run totals, coordinates, official sites | Static data only — no live lift status. Used to verify the resort list; totals are hardcoded in the page/Worker. Waterville Valley's alpine entry (10 lifts / 84 runs) was picked over its Nordic entry; Blue Mountain PA (15 / 44) over Blue Mountain Ontario |

## Gaps & future improvements

- **Tremblant lift status**: on the Alterra feed but unreachable without the
  ~4 MB full feed (see the Alterra row above). Options: a tiny proxy that
  filters the full feed down to Tremblant, or Tremblant's own conditions
  page (tremblant.ca/en/conditions returns a 212-byte JS shell — no
  server-rendered lift count to parse as of Dec 1, 2026).
- **Cannon snow**: the `__NEXT_DATA__` payload has `snowConditions` /
  `newSnow` keys — worth extracting if their shape is stable.
- **NY / PA / MA roads**: NY 511 and PennDOT RCRS require registration;
  Mass511 has no public data feed. If a keyless feed appears, add it the
  way NE511 is wired (one fetch per state, graceful degrade).
- **NE511 lane closures**: the C2C `laneClosureData` feed exists but is
  large (VT alone ~209 KB) and was not needed for v1; incidents cover the
  road-closure case.
- **More resorts**: the page can take more — add a resort to `RESORTS`
  (worker + page) and a weather place to `PLACES` if it serves a new area.

## Troubleshooting

- **Page loads but roads say "Status unavailable"**: check
  `/api/conditions` in your browser. The NE511 C2C endpoint 500s
  intermittently on multi-network requests — the Worker fetches one state
  at a time, but a state fetch can still fail; the road then shows the 511
  link instead of data. Retry in a few minutes.
- **Resort lift status always unavailable**: the direct source (if the
  resort has one) is likely failing, or the page's markup changed. For the
  10 direct resorts, check the resort's own status page/API first (see the
  data-sources table) — the page format may have changed. For the Vail 9,
  Akamai is blocking the Worker's fetches; the resort links still work.
- **Custom domain shows a Cloudflare error**: DNS can take a few minutes.
  Check **DNS → Records** for the `icecoast` record and that the Worker has
  the custom domain attached under **Settings → Domains**.
- **`wrangler deploy` fails on the assets binding**: make sure your wrangler
  is recent (`npx wrangler --version`, want 3.x+). `npm i -g wrangler` to
  upgrade.
