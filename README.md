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

Italy, Belgium and Germany each have their own dashboard tab
(Italy / Belgium / Germany — no shared "Europe" pane and no country
selector), and `GET /api/europe/*` covers them with **no key and no
registration**. All three go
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
Europe/Berlin); `delay_minutes` is the single source of truth for
lateness. Station identifiers differ per country — Italy uses
S-codes (`S01700` Milano Centrale, `S08409` Roma Termini), Belgium
uses station names (`Brussels-South`), Germany uses numeric stop IDs
(`8011160` Berlin Hbf) — and history keys are prefixed accordingly:
`IT:S01700`, `BE:Brussels-South`, `DE:8011160`, so `/api/history`
and `/api/stats` work for European stations too.

| Country | Source | Auth | Endpoints | Verified |
|---|---|---|---|---|
| Italy | ViaggiaTreno (Trenitalia/RFI) | none, but send a browser-like `User-Agent` (plain HTTP, not HTTPS) or it 403s | `cercaStazione/{prefix}`, `partenze/{id}/{date}`, `arrivi/{id}/{date}`, `andamentoTreno/{originId}/{train}/{originTsMs}` | **Yes, live 5 Dec 2026** — Roma Termini S08409, Milano Centrale departures (e.g. train 9552 to Torino Porta Nuova, 16 min late). Covers Trenitalia + regional RFI operators, **not Italo**. Unofficial/undocumented, may change without notice. |
| Belgium | iRail (SNCB/NMBS) | none | `https://api.irail.be/v1/liveboard/?station={name}&format=json`, `/stations/`, `/vehicle/?id={id}` | **Yes, live 5 Dec 2026** — Brussels-South, 39 departures. Delay is in **seconds**; `time` is the scheduled time. Rate limit 3 req/sec. |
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
| `GET /` | Dashboard (Live board / Service details / History & stats / Italy / Belgium / Germany / Track a train panes) |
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
| `GET /api/nearby?country=uk\|it\|be\|de&serviceId=...` | Tracked route + up to 5 other trains on a similar route (see below) |
| `GET /api/history?station=HRH&date=YYYY-MM-DD` | Stored snapshots |
| `GET /api/stats?station=HRH&days=7` | Punctuality stats from history |
| `GET/POST/DELETE /api/watchlist` | Stations polled automatically |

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
(passed green, next orange, future grey) and the train as a blue
circle. If the Leaflet CDN fails to load, the tab falls back to a
plain list of calling points instead of a blank area.

Other trains on the same route are shown too, as smaller orange
markers, and listed under the map — click one (on the map or in the
list) to track it instead. They come from one call,
`GET /api/nearby?country=uk|it|be|de&serviceId=...`, which returns
`{tracked: <full route object as /api/route>, others: [<route
summaries>], generated_at}`; a summary is `{service_id, label,
operator, origin, destination, scheduled, expected, delay_minutes,
cancelled, status, position, next_stop, stations_count}` — no
stations list and no polyline, to keep the payload small. "Similar
route" means a service departing from the tracked train's origin
station (falling back to its next stop's station if that board
fails) whose destination is the tracked train's destination, or one
of its later calling points; the tracked service and cancelled
services are excluded, and at most 5 others are returned, in board
order. Each other train is routed individually and skipped if it
fails (e.g. iRail has no journey data for Eurostar services), and
if both boards fail `others` is just empty — the tracked route is
still returned. The map re-fetches `/api/nearby` every 30 seconds
while the tab is open, so the other trains move in real time too.

Position accuracy, stated honestly on the map and in the response's
`note`:

| Country | Position |
|---|---|
| Belgium | **Live** — iRail's vehicle endpoint reports the train's actual lat/lon (`vehicleinfo`), used as-is. |
| UK | **Estimated from the timetable** — Darwin reports calling-point times, not a location. The train is shown at a station when due there within 2 minutes, otherwise interpolated in time between the last departed stop and the next stop. |
| Italy | **Estimated from the timetable** — same as the UK, from ViaggiaTreno's calling points and delays. |
| Germany | **Estimated from the timetable** when the upstream works at all — db.transport.rest is flaky and the route returns a 502 when it fails. |

Station coordinates come from `src/geo.py`: a built-in seed table
(UK CRS codes, Italian S-codes, German stop IDs, plus station names),
then an on-disk cache `data/station_coords.json` (gitignored), then
Nominatim (OpenStreetMap, throttled to 1 request/second). Stops that
cannot be placed are dropped from the polyline and counted in
`unmapped_stops` — coordinates are never invented. Service details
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
