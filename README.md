# UK Train Tracker

Live and historical UK train tracking, as a FastAPI web service.
Built in the same style as `trading-sim` (FastAPI + uvicorn, free
Render web service).

## Data source

**National Rail Darwin via the Rail Data Marketplace (RDM)** — the
official source, free for personal use.

- Base URL: `https://api1.raildata.org.uk/1010-live-departure-board-dep1_2/LDBWS/api/20220120/`
- Endpoints used: `GetDepartureBoard/{CRS}`, `GetArrivalBoard/{CRS}`,
  `GetServiceDetails/{serviceId}` (plus `GetDepBoardWithDetails` available)
- Auth: header `x-apikey: <consumer key>`, query params `numRows`,
  `filterCrs`, `filterType=to/from`, `timeOffset`, `timeWindow`
- Verified 5 Dec 2026: without a key the endpoint returns 401, so the
  URL is correct.

The old OpenLDBWS SOAP registration is retired; the RDM consumer key
is the only route for new users.

Station search uses the Huxley2 public proxy's CRS endpoint
(`GET https://huxley2.azurewebsites.net/crs/{name}`), which works
without a token. Its live-board endpoints return 500 without a token,
so they are **not** used for boards. A built-in list of common
stations backs up the search if Huxley is unreachable.

## Getting a free Darwin key

1. Register at https://raildata.org.uk/registerPartner
2. Subscribe to **"Live Departure Board" v1.1**
3. Copy the **Consumer key** from the Specification tab
4. In Render, set the environment variable `DARWIN_API_KEY` to that
   key (Dashboard → your service → Environment). Never commit it.

## Demo mode

With no `DARWIN_API_KEY` set, the app generates plausible,
deterministic demo departures/arrivals (30-minute headway, a mix of
on-time / a few minutes late / one cancelled per board, realistic
operators and destinations for known stations). Every demo response
includes `"source": "demo"` and a note saying it is demo data, so it
can never be mistaken for live information.

## Europe — live, no account needed

Italy, Belgium, Germany, Austria, Spain, France and Switzerland are covered by
`GET /api/europe/*` with **no key and no registration**, all through
the unified Track tab (the per-country tabs stay disabled). All seven go
through one normalised model in `src/europe.py`: every provider
returns the same service shape
`{service_id, uid, operator, scheduled "HH:MM", expected "HH:MM" |
"On time" | "Cancelled", platform, status, delay_minutes, cancelled,
cancel_reason, delay_reason, destination/origin, destination_crs/
origin_crs}` and the same board shape
`{source, country, station, station_id, station_name, generated_at,
kind, filter_to, services}`. No provider-specific field names leak
into `app.py`, the dashboard, or history. Times are converted to the
station's local timezone (Europe/Rome, Europe/Brussels,
Europe/Berlin, Europe/Vienna, Europe/Madrid, Europe/Paris,
Europe/Zurich); `delay_minutes` is the single source of truth for
lateness. Station identifiers differ per country — Italy uses
S-codes (`S01700` Milano Centrale, `S08409` Roma Termini), Belgium
uses station names (`Brussels-South`), Germany/Austria/Spain/France/Switzerland use
numeric stop IDs (`8011160` Berlin Hbf, `8103000` Wien Hbf, `60000`
Madrid Atocha, `87686006` Paris Gare de Lyon, `8503000` Zürich HB) — and history keys are prefixed accordingly:
`IT:S01700`, `BE:Brussels-South`, `DE:8011160`, `AT:8103000`,
`ES:60000`, `FR:87686006`, `CH:8503000`, so `/api/history`
and `/api/stats` work for European stations too.

| Country | Source | Auth | Endpoints | Verified |
|---|---|---|---|---|
| Italy | ViaggiaTreno (Trenitalia/RFI) | none, but send a browser-like `User-Agent` (plain HTTP, not HTTPS) or it 403s | `cercaStazione/{prefix}`, `partenze/{id}/{date}`, `arrivi/{id}/{date}`, `andamentoTreno/{originId}/{train}/{originTsMs}` | **Yes, live 5 Dec 2026** — Roma Termini S08409, Milano Centrale departures (e.g. train 9552 to Torino Porta Nuova, 16 min late). Covers Trenitalia + regional RFI operators, **not Italo**. Unofficial/undocumented, may change without notice. |
| Belgium | iRail (SNCB/NMBS) | none | `https://api.irail.be/v1/liveboard/?station={name}&format=json`, `/stations/`, `/vehicle/?id={id}` | **Yes, live 5 Dec 2026** — Brussels-South, 39 departures. Delay is in **seconds**; `time` is the scheduled time. Rate limit 3 req/sec. |
| Austria | ÖBB Scotty HAFAS (`src/austria.py`) | none (public web-client id) | `POST https://fahrplan.oebb.at/bin/mgate.exe` LocMatch / StationBoard / JourneyDetails | **Yes, live 6 Dec 2026** — Wien Hbf board, RJ 84 Venezia→München, NJ 40236 Venezia→Wien. Full cross-border journeys incl. Italian legs. Unofficial, may change without notice. Service ids `AT:{number}:{yyyymmdd}:{originExtId}:{depHHMM}`. |
| Spain | Renfe official open data (`src/spain.py`) | none | GTFS static zips + GTFS-RT JSON at renfe.com (CC BY 4.0) | **Yes, live 6 Dec 2026** — Atocha/Sants boards, AVE 03303. Renfe only (**no Ouigo/Iryo**); LD platforms unpublished; real GPS positions. Timetable loads in background on first use (~5s LD, Cercanías follows). Service ids `ES:{trip_id}`. Attribution: Origen de los datos: Renfe Operadora. |
| France | SNCF official open data (`src/france.py`) | none | GTFS static zip (opendatasoft) + SIRI Lite estimated timetable XML via transport.data.gouv.fr (ODbL) | **Yes, live 6 Dec 2026** — Paris Gare de Lyon board (TGV 6609 +25 plat A, TGV 6175 +50), TGV 9242 Milano→Paris, Lyria 9211 Paris→Zürich, TGV 9708 Barcelona→Paris full journeys. SNCF only (**no Eurostar/Frecciarossa/Renfe AVE/most Transilien-RER**); realtime only trains running or starting within ~60 min (delay unknown beyond); platforms announced late; no live position. Timetable windowed ±1 day, loads in background (~9s cold). Service ids `FR:{number}:{yyyymmdd}`. Attribution: Source: SNCF, transport.data.gouv.fr, ODbL. |
| Switzerland | transport.opendata.ch + search.ch (`src/switzerland.py`) | none | `https://transport.opendata.ch/v1` locations/stationboard/trip + search.ch completion/stationboard JSON | **Yes, live 6 Dec 2026** — Zürich HB board, Bern arrivals with origins, EC 14 Como→Chiasso→Zürich, EC 46 Domodossola→Genève. SBB + private railways; Milano legs absent (stitched from ViaggiaTreno); no platforms at foreign stations; past-board delays mostly absent; no live position. Service ids `CH:{yyyymmdd}:{number}:{tripId}`. Attribution: Timetable data: opentransportdata.swiss. |
| Germany | db.transport.rest (DB HAFAS) | none | `https://v6.db.transport.rest/locations`, `/stops/{id}/departures`, `/stops/{id}/arrivals`, `/trips/{id}` | **No — not verified live.** Live checks from this server repeatedly fail with the connection closing (RemoteDisconnected), and the bahn.de direct departures endpoint answers `OPS_BLOCKED` for this client (its station search does work). The provider is implemented against the documented v6 shape and returns a clear 502 with the upstream error when it fails. **No data is faked as live.** |

## Run locally

```bash
python -m venv .venv && .venv/bin/pip install -r requirements.txt
.venv/bin/uvicorn app:app --host 0.0.0.0 --port 8000
# with live data:
DARWIN_API_KEY=<your key> .venv/bin/uvicorn app:app --host 0.0.0.0 --port 8000
```

## Endpoints

| Endpoint | Description |
|---|---|
| `GET /health` | `{"ok": true, "service": "uk-train-tracker"}` |
| `GET /` | Dashboard — Track a train is the only enabled tab for now; Live board / Service details / History & stats / Italy / Belgium / Germany are visible but disabled (panes and JS kept, see below) |
| `GET /api/europe/status` | Per-country European source + verified-live flag |
| `GET /api/europe/stations?country=it&q=roma` | European station search |
| `GET /api/europe/departures?country=it&station=S01700` | European departure board |
| `GET /api/europe/arrivals?country=be&station=Brussels-South` | European arrival board |
| `GET /api/europe/service?country=be&serviceId=BE.NMBS.IC1919` | European service calling points |
| `GET /api/status` | Source in use (`darwin` or `demo`) + history store |
| `GET /api/stations?q=horsham` | Station search |
| `GET /api/departures?station=HRH&to=VIC&rows=10` | Departure board |
| `GET /api/arrivals?station=HRH&rows=10` | Arrival board |
| `GET /api/service?serviceId=...` | Calling points for one service |
| `GET /api/route?country=uk\|it\|be\|de&serviceId=...` | Route polyline + train position for the map (see below) |
| `GET /api/nearby?country=uk\|it\|be\|de&serviceId=...` | Tracked route + up to 12 other trains (LOD superset; 8 drawn at default zoom), each with a `match` field (see below) |
| `GET /api/journey?from_country=it&from_id=S02593&to_country=it&to_id=S02712` | Journey planner backend (UI removed 6 Dec 2026, endpoint retained): trains from/to with times, platforms, direct or changes (see below) |
| `GET /api/history?station=HRH&date=YYYY-MM-DD` | Stored snapshots |
| `GET /api/stats?station=HRH&days=7` | Punctuality stats from history |
| `GET/POST/DELETE /api/watchlist` | Stations polled automatically |

## Journey planner (backend only; UI removed)

The Journey mode UI was removed on 6 Dec 2026 — James meant the
National Rail "Plan a Journey" screenshot as inspiration for
restyling the existing station/train search (now one joined
bordered field with a small "Station or train number" label
inside the top, clear ×, and a full-width Search button), not
as a new mode. The Track tab is back to **Train | Station**.
Old `#pane=track&mode=journey&from=…&to=…` links degrade
gracefully to Train view, ignoring the journey params, and
`DEMO-J1-…` leg ids still resolve in Train view. The
`GET /api/journey` endpoint and provider `plan()` code below
are retained dormant in case the UI returns.

`GET /api/journey` (src/journey.py, 60s cache, minute-bucketed
anchor) routes each query to the provider that can answer it:
Austria/Switzerland/Belgium use their native connections APIs
(changes included); Italy derives direct trains by matching
departure/arrival board slices over the next four hours (route
confirmation as fallback); France/Spain compute
direct trains from their GTFS timetables; cross-border goes via
ÖBB Scotty (AT/DE/Italian corridor, incl. Nightjet Venezia→Wien),
SNCF static (France↔Italy/Spain/Belgium/Switzerland), opendata.ch
(Italy↔Switzerland) or iRail (Belgium borders). Unsupported
corridors say so specifically (e.g. "No journey data for
UK ↔ Italy yet"). Results never include departures before the
requested moment (2-minute just-departing grace) and times read
in station-local time. UK is labelled
DEMO until the Darwin key lands, when the same code path returns
live direct trains via Darwin's filterCrs; demo journey legs use
`DEMO-J1-…` service ids encoding the whole leg, so tapping one
opens exactly that train. Platforms are never
invented: where a source does not publish one, the result says so
("platform announced later" in France, "platform not published"
for Spanish long-distance, "platform shown at station" elsewhere).

## Track a train — live map

The dashboard's **Track a train** tab draws the train's route on a
Leaflet/OpenStreetMap map and updates it every 30 seconds while the
tab is open. Pick a train from any board (the **Track** link next to
each service, in the UK board, the UK service pane, and each country
pane) or paste a service ID and choose the country.

`GET /api/route?country=uk|it|be|de&serviceId=...` (country defaults
to `uk`; unknown country → 400, upstream failure or no mappable
points → 502) returns one normalised route in `src/route.py`:
`{source, country, service_id, operator, origin, destination,
scheduled, expected, delay_minutes, cancelled, generated_at, status,
position: {lat, lon, source: "live"|"estimated"|"station", between,
at_station, progress}, next_stop, stations: [{name, code, lat, lon,
scheduled, expected, platform, cancelled, passed, is_next}],
polyline: [[lat, lon], ...], unmapped_stops, note}`. The map draws
the full route in grey, the travelled part in blue, station markers
in blue shades (passed dark blue, next mid blue, future pale blue,
cancelled red) and the tracked train as a dark-orange circle. If
the Leaflet CDN fails to load, the tab falls back to a plain list
of calling points instead of a blank area.

**Map / Line views.** A toggle at the top of the tab switches
between the map and a straight-line schematic of the same route:
stations are blue dots spaced evenly along a horizontal line in
calling order, trains are orange dots positioned by their progress
along the route, with the train's destination and next stop shown
as text. Switching views never loses the tracked train or the
other trains, and never re-tracks anything — it only changes the
view (the URL hash is updated synchronously with the switch). The
line view needs no Leaflet, so it works even when the map library
fails to load. Station labels alternate between two rows so long
names do not overlap, and the first/last labels are clamped
inside the container so end labels (e.g. Bognor Regis) are not
clipped at the edge; train labels are clamped the same way. The
route line is drawn on every render in both views (grey full
route + blue travelled part on the map, horizontal blue line in
the line view); if the backend returns no mappable points the
route endpoint 502s instead of drawing an empty map. The map fits
its bounds to the route only the first time a train loads — the
30-second refreshes, view switches and dot clicks never re-fit,
so panning/zooming by the user is respected afterwards; the line
view likewise never re-scrolls on refresh.

**Clickable dots and detail panels.** Every dot is clickable, in
both views:
- A **station dot** opens a station details panel: the station's
  departures and arrivals, fetched live from the board endpoints
  (UK `/api/departures`/`/api/arrivals` by CRS; Italy/Belgium/
  Germany `/api/europe/departures`/`/api/europe/arrivals` — Belgium
  boards take the station *name*, the others take the station
  code). Each row shows time, destination/origin, operator,
  platform and delay/status, and clicking a row tracks that train.
- A **train dot** opens a train details panel: label, operator,
  origin → destination, scheduled/expected, delay, status, next
  stop and its calling points (from `/api/service` or
  `/api/europe/service`), with a **Track this train** button.
  Clicking a train dot does *not* switch trains by itself — the
  button does. The rows in the "Other trains on this route" list
  under the map still switch immediately when clicked.
- The dot whose details are open is drawn in a darker shade so it
  is clear what is selected: a previewed train is amber with a
  ring (vs orange for other trains, dark orange for the train
  being tracked), a selected station is dark navy with a ring (vs
  the lighter blues). A legend under the map/line explains the
  colours, in both views.

**Overlapping trains.** Two trains at the same place (e.g. two
not-yet-departed trains at the same station) would hide under one
marker, so their markers are spread slightly around the true
position on the map (a small ring), and offset vertically in the
line view when they share nearly the same progress. A note under
the view says so when spreading is applied.

Other trains nearby are shown too, as smaller orange markers,
and listed under the map in the "Other trains nearby" list. They
come from one call,
`GET /api/nearby?country=uk|it|be|de&serviceId=...`, which returns
`{tracked: <full route object as /api/route>, others: [<route
summaries>], generated_at}`; a summary is `{service_id, label,
operator, origin, destination, scheduled, expected, delay_minutes,
cancelled, status, position, next_stop, stations_count, match}` —
no stations list and no polyline, to keep the payload small.
`match` is `"same-route"` or `"nearby"`, and the list shows which
each train is. Same-route trains (up to 5) are services departing
from the tracked train's origin station (falling back to its next
stop's station if that board fails) whose destination is the
tracked train's destination, or one of its calling points *after*
that board station — stops already passed do not count, so an
opposite-direction train is not matched. Nearby trains (up to 3
extra, 12 others in total — the zoom LOD superset) are services departing from up to the
next 2 stations along the tracked train's route, any destination —
trains at stations along the corridor, not necessarily going the
same way. The origin board is fetched with 20 rows (not 10) so
more same-destination trains are found. The tracked service and
cancelled services are excluded. Each other train is routed
individually and skipped if it fails (e.g. iRail has no journey
data for Eurostar services), and if the boards fail `others` is
just empty — the tracked route is still returned. The map
re-fetches `/api/nearby` every 30 seconds while the tab is open,
so the other trains move in real time too. Two trains sitting at
the same place are spread slightly (see "Overlapping trains"
above) so they are all visible.

**Other trains / Branches / Other stations.** Checkboxes above
the map/line view, all on by default. "Other trains" off hides
all other-train markers (map + line); the tracked train and
its route stay. "Branches" (Train view only, Map and Line
both; hidden in Station view, whose graph is branches) off
hides partial-share branch lines/labels/stations at every
zoom, and partial trains currently on the diverging stretch
(their triangle would float with no line); partial trains on
the shared stretch stay on the main line, same-route and
tracked trains always stay, the "Other trains nearby" list is
unchanged and still selectable, and the "Showing X of Y" hint
counts only what is drawn ("— branches off"). Branch data
stays loaded, so switching back on is instant. "Other
stations" off hides other trains' branch stations, station
labels and (in Station view) non-hub graph nodes; the tracked
train's own stops ALWAYS stay — they are the route — at every
zoom tier too (small circles zoomed out, labels LOD-filtered;
3876 Venezia→Trieste showed only the line at fit zoom,
6 Dec 2026). The tracked triangle likewise always draws,
above line/stops/others, falling back to a timetable/next-stop
position if the payload position is missing or null. Toggling
any re-draws from the data already loaded — no need to
re-track — and all are encoded in the URL hash
(`others=on|off`, `branches=on|off`, `stations=on|off`;
old links without `branches=` default on) and restored on load.
The toggles win over zoom at every level — for other
trains/stations and labels, never for the tracked train or
its own stops.

**Loading feedback.** Every wait says so in plain words inside
the box itself, from the instant of search/selection until data
lands — never a blank box. Search shows "Looking for
'treviso'…" and results stream in per country as they arrive
(4s budget each; after 2s the box names the countries still
being checked, e.g. "Still checking France, Germany…"), with
already-shown results never reordering. Typing is debounced;
final results are cached per query for 5 minutes. Station open
shows the heading at once, "Looking for trains at Treviso
Centrale…" in the board box, departures/arrivals filling
progressively, and "Drawing the routes…" over the diagram
("Found departures — still drawing routes…" while stages
complete). Train open shows "Loading train… / stops… / other
trains…" placeholders. Refreshes keep existing data visible
with an "Updating…" note; a slow first fetch (cold Render
instance) shows "Waking up the server…" after 3s. Errors are
plain words with a Try again button; timeouts are named. The
search placeholder teaches by example ("Station or train
number — e.g. Treviso or RJ 84") with a one-line dismissible
hint under the box that retires after the first selection.

**Upfront caching / performance** (rework 6 Dec 2026, after the
end user reported clicking and waiting). Server caches
(`src/cache.py`, used by every provider + route/nearby) are
stale-while-revalidate: fresh hits return at once, hits just
before expiry refresh in the background (refresh-ahead), stale
hits (soft TTL passed, within a hard cap of soft + 4x soft)
return instantly and refresh behind the scenes — only a cold
miss ever waits for the upstream. Background refreshes are
coalesced per key, concurrency-capped globally (4) and backed
off 30s after a failure, which keeps serving stale instead of
erroring; this protects the rate-limited ViaggiaTreno IP.
Anchor/replay keys are distinct entries throughout, so stale
can never cross between live and replay. Responses are gzipped
(dashboard 310KB -> 89KB) and data endpoints carry
`Cache-Control: public, max-age=10, stale-while-revalidate=120`.
Client caches (route/nearby/board/search) persist their newest
entries to `sessionStorage` with original timestamps, so a
reload renders stale-while-revalidate like a revisit instead of
starting cold; station graphs are retained per station (last 6)
so switching back redraws instantly. Station line diagrams draw
board-derived corridor spines (hub to board destinations, coords
from the station-dots dataset) as soon as the board lands, then
real routes replace/enrich them; if routes fail the spines stay
with an explanatory status, never an empty hub-only diagram.
Default tier is spines only (hub, endpoints, junctions, corridor
waypoints); local stops appear on zoom. Line zoom steps 1.25x
with text/shapes counter-scaled to constant screen size. Prefetching fills those
caches before the click: hover/touchstart on search results,
board rows, nearby rows and stop rows fetches the route/boards
(and warms the server nearby cache); at idle the first search
result, first train-number match and next three departures are
prefetched. Board/nearby/search clicks render an optimistic
header (number, destination, time, platform, delay) from the
row's own data while the route loads. The 30s refresh tick
forces revalidation over the cached render — the server answers
from its SWR cache instantly — so data never drifts a full TTL
behind. What still waits: a truly cold first visit (Render free
spin-down ~50s, see below) and the first nearby list for a train
nobody has opened recently.

**Station graph draw speed + map correctness** (6 Dec 2026,
Venezia screenshots). The graph no longer waits for the whole
~18–26 route union before drawing: wave 1 is only what the
default tier draws (6 representative routes + 12 board trains),
fetched in priority chunks of 3 via `GET /api/station-routes`
(server fans out through the SWR route cache, upstream builds
concurrency-capped at 6, slim station-point geometry, assembled
chunk SWR-cached per ids+anchor), two chunks in flight, graph
redrawing progressively as each chunk lands ("Drawing routes…
X of Y" only after 2s, and the counter clears once the main
routes are drawn / after ~6s — a slow tail and wave 2, the
zoom superset, finish silently behind it). A user pick always
wins over async completions: late board/graph/nearby/search
renders for a previous selection never repaint over the picked
train/station. Hover/touch on a station search result or stop row
prefetches boards + graph, so the click lands drawn. Leaflet
polylines use the canvas renderer where available. Station map
fit is hub-centred and bounded (~0.45°/0.75° cap) — a far
terminus (Roma) never dictates zoom; far legs are clipped at
the viewport edge with a faded dashed continuation, hub labelled
and prominent, hub-clustered trains spread by a zoom-scaled
radius. Empty branch runs (train not on that diverging stretch)
are hidden below tier 3. Cold station links resolve the station
name from board origin/destination fields or graph route stops,
never leaving the raw code ("S02712") as heading. Legend:
white/blue dot = upcoming stop, faded = already passed, small
grey/blue = other station; dot hover/tap says passed/upcoming
with the time.

**Route-wide nearby + other-station dots** (6 Dec 2026, 8419 /
9420 Venezia→Reggio). Long routes (≥10 stops, ≥3h or ≥3° span)
sample departure boards at ~1/4, 1/2 and 3/4 along the route
at the same anchor (replay-safe, ≤7 board fetches, provider SWR
caches), so partial corridor trains sharing ≥2 stops
(Roma→Napoli, Firenze→Bologna) and same-route trains further
down the route appear, spread by route quarter in selection and
in client LOD capping; every triangle is selectable. Short
routes keep the previous local sampling. The board wait is
capped so routing always keeps its budget share, sampling
failure falls back to waiting on the local segment boards
(previous behaviour), an empty/thin routing result retries
unattempted/pool candidates on an extended budget, and an
empty/thin (<4) nearby result is never SWR-cached (nor
replaces a fuller stale entry) — 8419 briefly returned
others=0 and 9584 Reggio→Torino others=1 (a Fiumicino local)
live when slow/failed boards starved the routing wave; missing
boards are retried once on an extended budget before candidate
selection. `GET /api/station-dots` ships seeded/cached stations
(~955, ~18KB gzipped, long HTTP cache; coords from seeds or
Nominatim railway results, never invented) with importance
1 (major) … 5 (local); the map draws dots in the viewport by
zoom, each step revealing the next level (≤5 imp 1, 6 imp ≤2,
7 imp ≤3, 8 imp ≤4, ≥9 all; clustered dots thinned, cap
80–150), permanent labels for majors/regionals, 30px tap
targets, controlled by the Other-stations toggle, clickable
to that station even when unconnected to the route (Ancona,
Pescara, Perugia…), board code resolved via station search
on click/hover. Long sparse
segments (Firenze→Roma) are routed via intermediate corridor
hubs from the dots dataset instead of a straight chord; with no
hub on the corridor only that leg draws dashed (legend:
"dashed = approximate route between stops") — one approximate
leg no longer dashes the whole line. Route/nearby server caches
serve stale for 15min while refreshing behind, client refresh
over stale data caps at 12s, and a single failed refresh shows
amber "Updating… last update HH:MM" (plain message only after
3 failures), never a red alarm over usable data.

**Station line graph tidy + first render** (6 Dec 2026, Roma
Termini / Milano screenshots). The line diagram is now a
hub-centred geographic schematic, north up: stations sit at
distance-compressed real positions relative to the hub
(Torino/Milano/Venezia above Roma, Napoli/Reggio below,
east/west by longitude), de-overlapped deterministically and
pinned per hub+tier once placed, so progressive chunks and
board refreshes never reshuffle existing nodes. Shared
segments merge once; quiet edges fade/thin at default tier;
node cap per tier (18/24/28/34/42, importance-pruned);
default labels are hub + major endpoints + near-hub branches
only, train numbers capped and omitted without collision-free
space — labels never overlap, zoom reveals more. First
render is never blank: the map opens centred on the hub at
hub zoom (tiles, hub marker, other-station dots) with routes
drawing progressively over it, and the line view shows a
hub + corridor-stub skeleton until the graph lands.
Train-search results dedupe cross-country duplicates of the
same train (RJ 84: ÖBB's rich Venezia→München 11:35 wins over
Italy's blank/00:00 row, which is never shown when a richer
duplicate exists; Italy's midnight service-date timestamp is
no longer presented as a 00:00 departure).

**Line-diagram zoom + status + speed** (6 Dec 2026, Roma
12:46 screenshot: too sparse/stretched, status text made the
image jump, slow render). The line diagram (station graph and
train view) now has overlay − / Fit / + controls on the
diagram itself, plus drag-pan when zoomed, pinch and
ctrl-wheel; zoom is a geometric scale/pan transform centred
on the hub / tracked train inside a fixed-height viewport,
and the LOD tier follows the scale ratio vs fit (more
trains/labels/nodes zoomed in, no refetch). Default fit is
balanced: signed-square-root distance compression (Reggio no
longer dominates Roma), uniform phone/desktop scale, bounded
height. "Drawing routes… X of Y", "Showing X of Y" and
"Updating…" live in a reserved slot below the diagram, so
the image never jumps. Hub label is mandatory, offset with
halo/top z-order; station labels collision-check against
train triangles. Render speed: graph computes on departures
without waiting for arrivals, first route chunk is 2 ids with
3 workers, graph build is lazy (not per chunk), station
redraws build in a fragment, partials on a changed board
signature are held until wave 1 lands.

**Zoom level-of-detail.** Zooming in shows more trains, zooming
out fewer — always the most relevant first. Five detail tiers
(0 furthest out … 4 closest in); tier 2 is the default and
matches the original appearance. A ranked superset is fetched
once through the existing caches (12 nearby others, 18 station
board trains, 8 representative station routes) and zoom only
filters what is already on hand — no refetch on zoom. A
"Showing X of Y trains — zoom in for more" hint appears when
detail is hidden.

| Tier | Other trains* | Branch lines | Station trains | Station routes | Diagram scale |
|---|---|---|---|---|---|
| 0 | 2 | 1 | 4 | 3 | 0.72× |
| 1 | 4 | 3 | 6 | 4 | 0.86× |
| 2 (default) | 8 | 5 | 10 | 6 | 1× |
| 3 | 12 | 6 | 18 | 8 | 1.35× |
| 4 | 12 | 8 | 18 | 8 | 1.8× |

\* Partial/no-share others only: same-route trains (both
directions) are never LOD-filtered — every one fetched is drawn
on the main line/route at every tier, above branch trains,
spread apart when coincident with the tracked/another triangle,
and faded at the terminus before departure (3876
Venezia→Trieste showed branch trains but not its same-route
line-mates, fixed 6 Dec 2026). The "Showing X of Y" hint counts
same-route trains in both numbers. Empty branches are hidden:
a partial train still on the shared stretch keeps its triangle
on the main line, but its branch line/labels draw only when
the train is on the diverging stretch (or tier 3+); branch
station labels at the default tier are only near the branch
train/join/endpoint, full set at tier 3+, and any label that
would collide with a main/route/branch label is suppressed
(James: 3876 line view cluttered with empty branches and
stacked station names). Branch connectors are elbows (vertical
from the join station, then horizontal into the lane), never
long diagonals; branches are placed in join-position order on
the side/lane with zero crossings where one exists (connector
vs other segments, segment overlap, segment vs earlier
connectors), least-crossing otherwise (James: "I don't like
the lines crossing over each other").

Relevance ranking (shared by map, line and station graph):
tracked train/hub always; same-route over partial-share over
no-share; category long-distance (RJ/EC/ICE/TGV/AVE/NJ/EN/
Lyria/Frecciarossa) > IC/IR > RE/REX/TER/Intercity > local
(R/S/Cercanías), bare numbers between regional and local; route
traffic (board trains toward the same destination, log-scaled);
shared stations; proximity/soonness as tiebreak. Zoomed out,
only major station LABELS (endpoints, forks, hub, branching,
selected, next stop) and other-station markers show — the
tracked train's own stop circles and triangle are never
LOD-filtered; zooming in reveals minor branch stops and — on
the map — permanent train-number labels (tier 3+) and station
names (tier 4). Map LOD follows Leaflet zoom relative to the zoom
the current route/station fitted at (fit = tier 2, each step
in/out moves one tier). Line/graph zoom uses the −/+ buttons
(thumb-sized, beside the toggles; in Map view they drive
Leaflet), ctrl/cmd+wheel, or pinch; the diagram scales and
scrolls, keeping its scroll focus. The Leaflet map is created
with a placeholder view and its gesture handlers are guarded:
a viewless map throws in `getCenter()` during the first
`fitBounds`, which once left a permanently blank grey map with
dead zoom buttons (fixed 6 Dec 2026, harness-map regression
with real Leaflet).

**View/mode stickiness + re-centring.** Map/Line and
Train/Station change only on explicit user action (toggle,
search selection, deliberate click). Refresh, zoom, pan,
replay, late-arriving nearby/branch data and the app's own
hash writes never change them; a partial hash (no mode/view)
arriving via hashchange preserves the current view/mode. A
pan/pinch/scroll gesture ending on a marker does not select
it (clicks within 400ms of a map move, or after travelling
>8px on the diagram, are suppressed). On train/station
*change* — never on refresh — the map re-centres: full route
for a train, hub + stations within two graph hops for a
station (fitting a whole representative network left Venezia
at the edge of a Paris-centred map; invalid/(0,0) coordinates
never reach the bounds). Station→Train toggle keeps the
retained train only if it calls at the station on screen;
otherwise it opens that station's next departure (a stale
retained train unrelated to the station read as completely
wrong times). Replay belongs to the selection it was set on:
picking a different train/station returns to Live, while a
shared link's replay is adopted for the link's selection; the
replay panel is highlighted whenever replay is active. The
dashboard HTML is served `no-cache` so deploys reach phones
instead of a stale pre-slider page rendering old controls.

**Find a train or station.** At the top of the Track tab, above
the map/line view, a search section lets you pick a train or a
station without already knowing a service ID. It reuses the tab's
country selector (UK / Italy / Belgium / Germany):
- **Station search:** type at least 2 characters; matching
  stations are searched live (UK `/api/stations?q=...`, Europe
  `/api/europe/stations?country=<c>&q=...`) and up to 8 results
  are shown as a clickable list (name + code/id). Clicking one
  opens that station's details panel (departures + arrivals,
  each row clickable to track that train) and sets the tab's
  station context. No match shows "No stations matching
  '<query>'." The correct identifier is used per country (UK
  CRS, Italy S-code, Germany numeric id, Belgium name).
- **Train number search:** enter a train number (e.g. 16016,
  IC542, 2978) and click **Find train**. It fetches the selected
  station's departures board (20 rows) and filters services whose
  train number (`uid`) or service ID contains the typed number
  (case-insensitive). Matching trains are shown as a clickable
  list (time, number, destination, delay/status); clicking one
  tracks it immediately, through the same path as the Track
  button, with the same loading/error display. The station used
  is the one just picked (or the top result of the last station
  search); with no station at all it asks you to pick one first.
  No match shows "No train <number> found departing from
  <station> — try a different station or check the number."
- The direct service-ID input below the search stays as an
  alternative for users who already know the ID. Searches update
  the URL hash like any other selection, so a train or station
  found by searching is shareable too.

**Loading and errors.** Tracking a train shows "Loading train…"
immediately and clears the previous train from the map, so a slow
fetch never looks like nothing happened and a failed one never
leaves a stale train behind. Every data fetch in the tab times
out (25 seconds, 45 for the `/api/nearby` call, which fans out
to several upstream boards and route lookups) and any failure is
shown as a visible error in the panel ("Error loading route: …",
"Could not load details for this train: …", "Could not load
departures: …"), never swallowed. A response that arrives after
the user has already tracked a different train (or stopped) is
discarded, so a slow reply cannot overwrite the current view or
re-fit the map.

**Shareable URL.** The current view is encoded in the URL hash,
so a link can be sent to someone and opens the same view — e.g.
`https://uk-train-tracker.onrender.com/#pane=track&country=it&serviceId=IT:S02593:16016:1796425200000&view=line&station=S02593`
opens the Track tab on that Italian train, in Line view, with
Venezia S. Lucia's details open. The hash encodes:
`pane` (live/service/history/it/be/de/track), the Track tab's
`country`, `serviceId`, `view` (map/line), `station` (selected
station key) and `preview` (service ID of a train whose details
panel is open), `others`, `branches` and `stations` (on/off) for the
toggles, and the board tabs' `station` (e.g.
`#pane=live&station=HRH`, `#pane=it&station=S01700`). The hash is
updated with `history.replaceState` on every selection — pane
switch, tracking a train, view switch, station/train selection,
toggle change — so it never reloads the page and never spams the
browser history. On load the hash is parsed and the view restored
(the hash as loaded is captured before any startup code can
overwrite it, and hash writes are held until restore has run, so
a deep link is never clobbered on arrival); invalid or missing
values fall back to the defaults (Track tab, no tracked train)
and never break the page. A station selected without a tracked
train (e.g. from search) is also restorable: its country +
station key in the hash re-opens its details panel on load.

**Tab scope (for now).** The dashboard is focused on **Track a
train**: it is the only enabled tab and the default view. Live
board, Service details, History & stats, Italy, Belgium and
Germany are still visible in the tab bar but disabled (greyed
out, `aria-disabled="true"`, tooltip "Disabled for now — coming
back to this later") — their panes and JavaScript are kept intact
so they can be re-enabled later, they are just not reachable from
the UI. A shared URL whose hash asks for a disabled pane (e.g.
`#pane=live` or `#pane=it`) falls back to the Track tab instead,
but any Track parameters in that hash (`country`, `serviceId`,
`view`, `station`, `preview`) are still honoured.

Position accuracy, stated honestly on the map and in the response's
`note`:

| Country | Position |
|---|---|
| Belgium | **Live** — iRail's vehicle endpoint reports the train's actual lat/lon (`vehicleinfo`), used as-is. |
| UK | **Estimated from the timetable** — Darwin reports calling-point times, not a location. The train is shown at a station when due there within 2 minutes, otherwise interpolated in time between the last departed stop and the next stop. |
| Italy | **Estimated from the timetable** — same as the UK, from ViaggiaTreno's calling points and delays. |
| Germany | **Estimated from the timetable** when the upstream works at all — db.transport.rest is flaky and the route returns a 502 when it fails. |
| Austria | **Live when Scotty reports `pos`**, otherwise estimated from the timetable. |
| Spain | **Live GPS** from Renfe vehicle positions when the train is reporting, otherwise estimated. |
| France | **Estimated from the timetable** — SNCF feeds publish no vehicle positions. |
| Switzerland | **Estimated from the timetable** — no vehicle positions in the Swiss GTFS-RT. |

Cross-border trains are stitched into one journey in
`src/route.py` by train number + date, from either entry point:
ViaggiaTreno truncates at Brennero (ÖBB Scotty leg merged, RJ 84
Venezia→München) and at Chiasso/Domodossola (Swiss leg merged;
Swiss data starts at Como/Domodossola so the Milano leg comes from
ViaggiaTreno — EC 14 Milano→Zürich verified merged both ways,
6 Dec 2026; there is no EC 36 in the current timetable). SNCF
static carries full foreign legs (TGV Paris↔Milano/Barcelona,
Lyria Paris↔Zürich, OUIGO Paris↔Bruxelles), enriched from
ViaggiaTreno where the train exists there; CH↔AT and CH↔FR legs
merge via Scotty/SNCF find-by-number. Legs that cannot be loaded
carry an honest truncation note instead of implying a terminus.

Station coordinates come from `src/geo.py`: a built-in seed table
(UK CRS codes, Italian S-codes, German stop IDs, plus station names),
then an on-disk cache `data/station_coords.json` (gitignored), then
Nominatim (OpenStreetMap, throttled to 1 request/second). Stops that
cannot be placed stay in `stations` with `lat`/`lon` null and
`mapped: false` (the stops list shows every calling point) and
are dropped only from the polyline/map, counted in
`unmapped_stops` — coordinates are never invented. Route
payloads also carry `as_of_ts`, the moment they describe, so a
future-anchored payload is never shown as live "Updated". Service details
were extended with per-point `scheduled_ts` / `expected_ts`,
`lat` / `lon`, `arrived` / `departed` (and Belgium's top-level
`live_position`) in `src/darwin.py` and `src/europe.py`; the
existing dashboard ignores the extra fields.

## History & Upstash

Every board fetch (live or demo, manual or polled) records one
snapshot per service — `{fetched_at, station, service_id, operator,
destination, scheduled, expected, platform, status, delay_minutes,
cancelled}` — appended to `data/history.jsonl`. Stats count each
service once per day (latest snapshot), so repeated polls do not
inflate the counts.

Optional durable store: set `UPSTASH_REDIS_REST_URL` and
`UPSTASH_REDIS_REST_TOKEN` (same Upstash setup as trading-sim) and
snapshots are also written to Redis keys
`train-tracker:history:<station>:<YYYY-MM-DD>`, which history reads
prefer. The local file is the fallback and works with no env vars.
On Render's free tier the local filesystem is ephemeral, so Upstash
is what makes history survive restarts — same caveat as trading-sim.

## Watchlist poller

A background thread polls every watched station every 5 minutes and
records snapshots, so history accumulates without manual lookups.
A failed fetch is logged and skipped; it never crashes the app.

## Deploy

`render.yaml` defines a free Python web service
(`uvicorn app:app --host 0.0.0.0 --port $PORT`, health check
`/health`). Set `DARWIN_API_KEY` (and optionally the Upstash vars)
in Render after the first deploy.

## Tests

Regression tests live in `tests/` (they used to be throwaway
harnesses in `/tmp`; every fix round now lands with its test
committed). No network: upstreams are stubbed throughout.

```sh
tests/run_all.sh          # everything, CI-ready
```

- **Python unit tests** (`tests/test_*.py`, stdlib `unittest`,
  no new deps): cache SWR / thin-never-cached / coalescing,
  search classification + canonical service keys + Italy direct
  train lookup, Railjet/Nightjet board merge + nearby
  interleaving, 9584 nearby budget/board-fill, station-dots
  dataset/importance, cross-border stitching keys/aliases.

  ```sh
  python3 -m unittest discover -s tests -v
  ```

- **JS harnesses** (`tests/js/harness-*.js`, jsdom): the page
  under test is extracted fresh from `app.py`'s
  `DASHBOARD_HTML` on every run, so they always exercise the
  committed frontend. Covers search semantics (train ID vs
  station, no cross-filtering), Roma/Mestre/Milano station
  graphs, Ancona spines + degradation sequence, branches
  toggle + train-line default (branches off, short stubs),
  zoom tiers/counter-scaled labels, drag-pan + tap-select,
  dots, placeholder, refresh failure, selection race.
  Leaflet is vendored under `tests/js/vendor/` for offline runs.

  ```sh
  cd tests/js && npm install   # once, for jsdom
  npm test                     # or: node run.js [filter]
  ```

  Without jsdom installed the JS runner skips with a clear
  message (exit 0); the Python suite always runs.
