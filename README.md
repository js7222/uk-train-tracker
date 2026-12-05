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
| `GET /` | Dashboard (live board / service / history panes) |
| `GET /api/status` | Source in use (`darwin` or `demo`) + history store |
| `GET /api/stations?q=horsham` | Station search |
| `GET /api/departures?station=HRH&to=VIC&rows=10` | Departure board |
| `GET /api/arrivals?station=HRH&rows=10` | Arrival board |
| `GET /api/service?serviceId=...` | Calling points for one service |
| `GET /api/history?station=HRH&date=YYYY-MM-DD` | Stored snapshots |
| `GET /api/stats?station=HRH&days=7` | Punctuality stats from history |
| `GET/POST/DELETE /api/watchlist` | Stations polled automatically |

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
