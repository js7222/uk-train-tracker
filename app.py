"""
UK train tracker (FastAPI).

Live and historical UK train data, sourced from National Rail Darwin
via the Rail Data Marketplace (free). Without a DARWIN_API_KEY the
app runs in demo mode with clearly labelled generated data.

  GET  /health                    -> {"ok": true, "service": "uk-train-tracker"}
  GET  /                          -> dashboard (live board / service / history)
         Track tab: Leaflet map or straight-line route view, clickable
         train/station dots with detail panels, other trains nearby,
         station/train search, and show/hide toggles. Current view is
         encoded in the URL hash
         (#pane=track&country=it&serviceId=...&view=line&station=...)
         so a link restores the same view; see README.
  GET  /api/status                -> data source in use + history store state
  GET  /api/stations?q=horsham   -> station search (Huxley CRS + fallback)
  GET  /api/departures?station=HRH&to=VIC&rows=10
  GET  /api/arrivals?station=HRH&rows=10
  GET  /api/service?serviceId=...
  GET  /api/route?country=uk|it|be|de&serviceId=...
         -> route polyline + live/estimated train position for the map
  GET  /api/nearby?country=uk|it|be|de&serviceId=...
         -> the tracked route + up to 8 other trains: same-route
            (max 5) plus nearby trains at stations along the route
            (max 3 extra), each with a "match" field
  GET  /api/history?station=HRH&date=YYYY-MM-DD
  GET  /api/stats?station=HRH&days=7
  GET/POST/DELETE /api/watchlist  -> stations polled every 5 minutes

Every board fetch records a snapshot in data/history.jsonl (and in
Upstash Redis when UPSTASH_REDIS_REST_URL/TOKEN are set), so history
accumulates from both manual lookups and the watchlist poller.
"""
from __future__ import annotations

import json
import os
import threading
import time
from datetime import date
from pathlib import Path

from fastapi import FastAPI, Query, Request
from fastapi.responses import HTMLResponse, JSONResponse

from src import darwin, europe, history, route
from src import upstash_store

ROOT = Path(__file__).resolve().parent
DATA_DIR = ROOT / "data"
WATCHLIST_FILE = DATA_DIR / "watchlist.json"

app = FastAPI(title="uk-train-tracker",
              description="Live and historical UK train tracking (National Rail Darwin)")

POLL_INTERVAL_SECONDS = 300  # 5 minutes
_lock = threading.Lock()


# ------------------------------------------------------------ watchlist

def _load_watchlist() -> list[dict]:
    if not WATCHLIST_FILE.exists():
        return []
    try:
        return json.loads(WATCHLIST_FILE.read_text())
    except Exception:  # noqa: BLE001
        return []


def _save_watchlist(items: list[dict]) -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    WATCHLIST_FILE.write_text(json.dumps(items, indent=2))


def _poll_once() -> None:
    """Fetch departures for every watched station and record history.
    Failures are logged, never raised — the poller must not crash."""
    for entry in _load_watchlist():
        station = entry.get("station", "").upper()
        if not station:
            continue
        try:
            board = darwin.get_board(station, to=entry.get("to") or None,
                                     rows=entry.get("rows", 10) or 10)
            history.record_board(board)
        except Exception as exc:  # noqa: BLE001
            print(f"poller: {station} failed: {exc}")


def _poller_loop() -> None:
    while True:
        time.sleep(POLL_INTERVAL_SECONDS)
        try:
            _poll_once()
        except Exception as exc:  # noqa: BLE001
            print(f"poller: unexpected error: {exc}")


@app.on_event("startup")
def _startup() -> None:
    thread = threading.Thread(target=_poller_loop, daemon=True)
    thread.start()


# -------------------------------------------------------------- endpoints

@app.get("/health")
def health():
    return {"ok": True, "service": "uk-train-tracker"}


@app.get("/api/status")
def status():
    return {
        "source": "darwin" if darwin.darwin_configured() else "demo",
        "darwin_configured": darwin.darwin_configured(),
        "history_store": "upstash" if upstash_store.configured() else "local file",
        "upstash_configured": upstash_store.configured(),
        "history_file": str(history.HISTORY_FILE),
        "watchlist_count": len(_load_watchlist()),
        "note": None if darwin.darwin_configured() else darwin.DEMO_NOTE,
    }


@app.get("/api/stations")
def stations(q: str = Query("", min_length=1)):
    return {"query": q, "stations": darwin.search_stations(q)}


def _board_response(kind: str, station: str, to: str | None, rows: int):
    try:
        board = darwin.get_board(station, to=to, rows=rows, kind=kind)
    except Exception as exc:  # noqa: BLE001
        return JSONResponse({"error": str(exc)}, status_code=502)
    history.record_board(board, kind=kind)
    return board


@app.get("/api/departures")
def departures(station: str = Query(..., min_length=3, max_length=3),
               to: str | None = Query(None, min_length=3, max_length=3),
               rows: int = Query(10, ge=1, le=50)):
    return _board_response("departure", station, to, rows)


@app.get("/api/arrivals")
def arrivals(station: str = Query(..., min_length=3, max_length=3),
             rows: int = Query(10, ge=1, le=50)):
    return _board_response("arrival", station, None, rows)


@app.get("/api/service")
def service(serviceId: str = Query(..., min_length=1)):
    try:
        return darwin.get_service_details(serviceId)
    except Exception as exc:  # noqa: BLE001
        return JSONResponse({"error": str(exc)}, status_code=502)


@app.get("/api/history")
def history_endpoint(station: str = Query(..., min_length=1, max_length=64),
                     date: str = Query(default_factory=lambda: date.today().isoformat())):
    # Station may be a UK CRS (HRH) or a European history key
    # (IT:S01700, BE:Brussels-South, DE:8011160).
    snaps = history.get_history(station, date)
    return {"station": station.upper(), "date": date, "count": len(snaps),
            "snapshots": snaps}


@app.get("/api/stats")
def stats(station: str = Query(..., min_length=1, max_length=64),
          days: int = Query(7, ge=1, le=90)):
    return history.stats_for(station, days=days)


# -------------------------------------------------------------- Europe

@app.get("/api/europe/status")
def europe_status():
    return europe.status()


@app.get("/api/europe/stations")
def europe_stations(country: str = Query(...),
                     q: str = Query("", min_length=1)):
    try:
        provider = europe.get_provider(country)
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)
    try:
        return {"country": provider.country, "query": q,
                "stations": provider.search_stations(q)}
    except Exception as exc:  # noqa: BLE001
        return JSONResponse({"error": str(exc)}, status_code=502)


def _europe_board(country: str, station: str, kind: str, rows: int):
    try:
        provider = europe.get_provider(country)
        board = provider.get_board(station, kind=kind, rows=rows)
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)
    except Exception as exc:  # noqa: BLE001
        return JSONResponse({"error": str(exc)}, status_code=502)
    history.record_board(board, kind=kind)
    return board


@app.get("/api/europe/departures")
def europe_departures(country: str = Query(...),
                      station: str = Query(..., min_length=1, max_length=64),
                      rows: int = Query(10, ge=1, le=50)):
    return _europe_board(country, station, "departure", rows)


@app.get("/api/europe/arrivals")
def europe_arrivals(country: str = Query(...),
                    station: str = Query(..., min_length=1, max_length=64),
                    rows: int = Query(10, ge=1, le=50)):
    return _europe_board(country, station, "arrival", rows)


@app.get("/api/europe/service")
def europe_service(country: str = Query(...),
                   serviceId: str = Query(..., min_length=1)):
    try:
        provider = europe.get_provider(country)
        return provider.get_service_details(serviceId)
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)
    except Exception as exc:  # noqa: BLE001
        return JSONResponse({"error": str(exc)}, status_code=502)


@app.get("/api/europe/disturbances")
def europe_disturbances():
    # Belgian disruptions and planned works from iRail. Best-effort
    # only: never 500 — an empty list hides the box in the dashboard.
    try:
        return {"disturbances": europe.belgium_disturbances()}
    except Exception:  # noqa: BLE001
        return {"disturbances": []}


@app.get("/api/route")
def route_endpoint(country: str = Query("uk"),
                   serviceId: str = Query(..., min_length=1)):
    country = (country or "").strip().lower()
    if country not in ("uk", "it", "be", "de"):
        return JSONResponse(
            {"error": f"Unknown country: {country!r} (use uk, it, be or de)"},
            status_code=400)
    try:
        # Short server-side cache (see src/route.py): a refresh or a
        # retry within ~30s returns the last good route instantly
        # instead of re-doing the upstream fetch.
        return route.cached_route(country, serviceId)
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)
    except Exception as exc:  # noqa: BLE001 — provider failure / no mappable points
        return JSONResponse({"error": str(exc)}, status_code=502)


@app.get("/api/nearby")
def nearby_endpoint(country: str = Query("uk"),
                    serviceId: str = Query(..., min_length=1)):
    """Tracked route plus up to 5 other trains on a similar route
    (same destination, or a destination on the tracked train's route)
    — one call for the whole Track map. The tracked route failing
    is a 502; other trains failing individually are just skipped,
    so "others" may be empty."""
    country = (country or "").strip().lower()
    if country not in ("uk", "it", "be", "de"):
        return JSONResponse(
            {"error": f"Unknown country: {country!r} (use uk, it, be or de)"},
            status_code=400)
    try:
        # Short server-side cache (see src/route.py): a refresh or a
        # retry within ~90s returns the last good nearby list
        # instantly instead of re-doing the whole upstream fan-out.
        return route.cached_nearby(country, serviceId)
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)
    except Exception as exc:  # noqa: BLE001 — provider failure / no mappable points
        return JSONResponse({"error": str(exc)}, status_code=502)


@app.get("/api/watchlist")
def watchlist_get():
    return {"watchlist": _load_watchlist()}


@app.post("/api/watchlist")
async def watchlist_add(request: Request):
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001
        return JSONResponse({"error": "Body must be JSON"}, status_code=400)
    station = str(body.get("station", "")).strip().upper()
    if len(station) != 3:
        return JSONResponse({"error": "station must be a 3-letter CRS code"}, status_code=400)
    items = _load_watchlist()
    if any(i.get("station") == station for i in items):
        return JSONResponse({"error": f"{station} is already watched"}, status_code=409)
    entry = {"station": station,
             "to": str(body.get("to") or "").strip().upper() or None,
             "rows": int(body.get("rows") or 10)}
    items.append(entry)
    _save_watchlist(items)
    return {"ok": True, "watchlist": items}


@app.delete("/api/watchlist")
def watchlist_remove(station: str = Query(..., min_length=3, max_length=3)):
    station = station.upper()
    items = [i for i in _load_watchlist() if i.get("station") != station]
    _save_watchlist(items)
    return {"ok": True, "watchlist": items}


# -------------------------------------------------------------- dashboard

DASHBOARD_HTML = """<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>UK Train Tracker</title>
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css">
<style>
#trackMap{height:480px;width:100%;border:1px solid #888;border-radius:6px}
.track-fallback{border:1px solid #888;border-radius:6px;padding:10px}
.nearby-row{padding:6px 10px;border:1px solid #ccc;border-radius:4px;margin:4px 0;cursor:pointer}
.nearby-row:hover{background:#eef}
button.viewbtn{padding:6px 14px;margin-right:4px;border:1px solid #888;border-radius:6px;background:#eee}
button.viewbtn.active{background:#2563eb;color:#fff;border-color:#2563eb;font-weight:bold}
#trackLine{position:relative;border:1px solid #888;border-radius:6px;overflow-x:auto;background:#fbfdff}
#trackLineInner{position:relative;height:170px}
.track-line{position:absolute;left:20px;right:20px;top:60px;height:4px;background:#2563eb;border-radius:2px}
.line-dot{position:absolute;width:14px;height:14px;border-radius:50%;cursor:pointer;transform:translate(-50%,-50%);border:2px solid #fff;box-shadow:0 0 0 1px #888}
.line-station-passed{background:#1e40af}.line-station-next{background:#3b82f6}.line-station-future{background:#93c5fd}
.line-station-selected{background:#0b2a6b;width:18px;height:18px;box-shadow:0 0 0 3px #fff,0 0 0 5px #0b2a6b}
.line-train{background:#e67e22;width:14px;height:14px}
.line-train-tracked{background:#b45309;width:18px;height:18px;box-shadow:0 0 0 2px #fff,0 0 0 4px #b45309}
.line-train-selected{background:#f59e0b;width:18px;height:18px;box-shadow:0 0 0 2px #fff,0 0 0 4px #f59e0b}
.line-label{position:absolute;transform:translateX(-50%);font-size:11px;text-align:center;width:72px;overflow-wrap:break-word;color:#333}
.line-train-label{position:absolute;transform:translateX(-50%);font-size:11px;font-weight:bold;text-align:center;width:72px;color:#b45309}
#trackStationResults div,#trackTrainResults div{padding:4px;cursor:pointer}
#trackStationResults div:hover,#trackTrainResults div:hover{background:#eef}
#trackDetails{border:1px solid #888;border-radius:6px;padding:10px;margin:10px 0;background:#fff}
#trackDetails table{margin-top:6px}
.detail-row{cursor:pointer}.detail-row:hover{background:#eef}
.legend{font-size:12px;color:#333;margin:6px 0}
.legend .sw{display:inline-block;width:12px;height:12px;border-radius:50%;vertical-align:middle;margin:0 2px 0 10px;border:1px solid #888}
body{font-family:system-ui,sans-serif;max-width:900px;margin:2em auto;padding:0 1em}
table{border-collapse:collapse;width:100%}td,th{border:1px solid #ccc;padding:6px 10px;text-align:left}
th{background:#f0f0f0}
.banner{padding:10px;border-radius:6px;margin:1em 0;font-weight:bold}
.banner.demo{background:#fff3cd;border:1px solid #e6c200}
.banner.live{background:#d4edda;border:1px solid #28a745}
.pane{display:none}.pane.active{display:block}
button.tab{padding:8px 16px;margin-right:4px;cursor:pointer;border:1px solid #888;border-radius:6px 6px 0 0;background:#eee}
button.tab.active{background:#fff;font-weight:bold;border-bottom-color:#fff}
button.tab:disabled{opacity:.45;cursor:not-allowed}
.cancelled{color:#c00;font-weight:bold}.late{color:#b60}.ontime{color:#080}
input,select{padding:6px;margin:2px}button{padding:6px 12px;cursor:pointer}
#searchResults div{padding:4px;cursor:pointer}#searchResults div:hover{background:#eef}
small{color:#555}
</style></head><body>
<h1>UK Train Tracker</h1>
<div id="banner" class="banner demo">Checking data source…</div>
<div>
<button class="tab" id="tab-live" onclick="showPane('live',this)" disabled aria-disabled="true" title="Disabled for now — coming back to this later">Live board</button>
<button class="tab" id="tab-service" onclick="showPane('service',this)" disabled aria-disabled="true" title="Disabled for now — coming back to this later">Service details</button>
<button class="tab" id="tab-history" onclick="showPane('history',this)" disabled aria-disabled="true" title="Disabled for now — coming back to this later">History &amp; stats</button>
<button class="tab" id="tab-it" onclick="showPane('it',this)" disabled aria-disabled="true" title="Disabled for now — coming back to this later">Italy</button>
<button class="tab" id="tab-be" onclick="showPane('be',this)" disabled aria-disabled="true" title="Disabled for now — coming back to this later">Belgium</button>
<button class="tab" id="tab-de" onclick="showPane('de',this)" disabled aria-disabled="true" title="Disabled for now — coming back to this later">Germany</button>
<button class="tab active" id="tab-track" onclick="showPane('track',this)">Track a train</button>
</div>
<p><small>Focusing on Track a train for now — the other tabs are paused and will come back.</small></p>

<div id="pane-live" class="pane">
<h2>Live board</h2>
<p><label>Station: <input id="stationSearch" placeholder="e.g. Horsham" size="20" oninput="searchStations()"></label>
<span id="searchResults"></span></p>
<p><label>CRS: <input id="crs" value="HRH" size="4"></label>
<label>To (optional): <input id="toCrs" size="4" placeholder="VIC"></label>
<label>Rows: <input id="rows" type="number" value="10" min="1" max="50" style="width:60px"></label></p>
<p>
<button onclick="loadBoard('departure')">Departures</button>
<button onclick="loadBoard('arrival')">Arrivals</button>
<label><input type="checkbox" id="autoRefresh" checked> Auto-refresh every 30s</label>
</p>
<p><small>Last updated: <span id="updated">—</span></small></p>
<div id="board"></div>
<h3>Watchlist — stations polled every 5 minutes</h3>
<div id="watchlist"></div>
<p><button onclick="addWatch()">Watch this station</button></p>
</div>

<div id="pane-service" class="pane">
<h2>Service details</h2>
<p><label>Service ID: <input id="serviceId" size="40" placeholder="e.g. DEMO-HRH-2030-0"></label>
<button onclick="loadService()">Show calling points</button></p>
<p><small>Click a service's ID on the live board to fill this in. Demo IDs start with DEMO-.</small></p>
<div id="service"></div>
</div>

<div id="pane-history" class="pane">
<h2>History &amp; stats</h2>
<p><label>Station CRS: <input id="histCrs" value="HRH" size="4"></label>
<label>Date: <input id="histDate" type="date"></label>
<button onclick="loadHistory()">Show snapshots</button>
<button onclick="loadStats()">Show stats (last 7 days)</button></p>
<div id="histStats"></div>
<div id="histTable"></div>
</div>

<div id="pane-it" class="pane">
<h2>Italy — live boards, no account needed</h2>
<p class="banner demo">ViaggiaTreno (Trenitalia/RFI) — unofficial, undocumented API; may change without notice. Covers Trenitalia and regional RFI operators, NOT Italo.</p>
<p><label>Station: <input id="itStationSearch" placeholder="e.g. Milano, Roma" size="22" oninput="countrySearch('it')"></label>
<span id="itSearchResults"></span></p>
<p><label>Station ID: <input id="itStation" value="S01700" size="20"></label>
<label>Rows: <input id="itRows" type="number" value="10" min="1" max="50" style="width:60px"></label></p>
<p>
<button onclick="countryLoadBoard('it','departure')">Departures</button>
<button onclick="countryLoadBoard('it','arrival')">Arrivals</button>
<label><input type="checkbox" id="itAutoRefresh" checked> Auto-refresh every 30s</label>
</p>
<p><small>Italy uses S-codes (e.g. S01700 Milano Centrale, S08409 Roma Termini). Last updated: <span id="itUpdated">—</span></small></p>
<div id="itBoard"></div>
<h3>Service details</h3>
<p><label>Service ID: <input id="itServiceId" size="40" placeholder="e.g. IT:S01700:9552:1796425200000"></label>
<button onclick="countryLoadService('it')">Show calling points</button></p>
<div id="itService"></div>
</div>

<div id="pane-be" class="pane">
<h2>Belgium — live boards, no account needed</h2>
<p class="banner demo">iRail (SNCB/NMBS) — community JSON API, no key. Rate limit 3 req/sec.</p>
<p><label>Station: <input id="beStationSearch" placeholder="e.g. Brussels, Antwerp" size="22" oninput="countrySearch('be')"></label>
<span id="beSearchResults"></span></p>
<p><label>Station ID: <input id="beStation" value="Brussels-South" size="20"></label>
<label>Rows: <input id="beRows" type="number" value="10" min="1" max="50" style="width:60px"></label></p>
<p>
<button onclick="countryLoadBoard('be','departure')">Departures</button>
<button onclick="countryLoadBoard('be','arrival')">Arrivals</button>
<label><input type="checkbox" id="beAutoRefresh" checked> Auto-refresh every 30s</label>
</p>
<p><small>Belgium uses station names (e.g. Brussels-South). Last updated: <span id="beUpdated">—</span></small></p>
<div id="beBoard"></div>
<h3>Service details</h3>
<p><label>Service ID: <input id="beServiceId" size="40" placeholder="e.g. BE.NMBS.IC3120"></label>
<button onclick="countryLoadService('be')">Show calling points</button></p>
<div id="beService"></div>
</div>

<div id="pane-de" class="pane">
<h2>Germany — live boards, no account needed</h2>
<p class="banner demo">db.transport.rest (Deutsche Bahn HAFAS) — free, no key, community proxy, best-effort. <strong>Not verified live from this server</strong>: live checks repeatedly fail with the connection closing, so German boards may return a 502. No data is faked.</p>
<p><label>Station: <input id="deStationSearch" placeholder="e.g. Berlin, München" size="22" oninput="countrySearch('de')"></label>
<span id="deSearchResults"></span></p>
<p><label>Station ID: <input id="deStation" value="8011160" size="20"></label>
<label>Rows: <input id="deRows" type="number" value="10" min="1" max="50" style="width:60px"></label></p>
<p>
<button onclick="countryLoadBoard('de','departure')">Departures</button>
<button onclick="countryLoadBoard('de','arrival')">Arrivals</button>
<label><input type="checkbox" id="deAutoRefresh" checked> Auto-refresh every 30s</label>
</p>
<p><small>Germany uses numeric stop IDs (e.g. 8011160 Berlin Hbf). Last updated: <span id="deUpdated">—</span></small></p>
<div id="deBoard"></div>
<h3>Service details</h3>
<p><label>Service ID: <input id="deServiceId" size="40" placeholder="e.g. DE:1|123456|0|81|..."></label>
<button onclick="countryLoadService('de')">Show calling points</button></p>
<div id="deService"></div>
</div>

<div id="pane-track" class="pane active">
<h2>Track a train</h2>
<p>Pick a train — from any board (use the <strong>Track</strong> link next to a service) or paste a service ID — and watch it move along its route. Other trains on the same route are shown too, and they all move. Click a train dot to see its details (then <strong>Track this train</strong> to switch to it), or click a station dot to see that station's departures and arrivals — each entry there can be tracked too. Switch between the map and a straight-line view of the route below.</p>
<div id="trackSearch">
<h3>Find a train or station</h3>
<p><label>Station: <input id="trackStationSearch" placeholder="e.g. Venezia, Horsham, Brussels" size="24" oninput="trackSearchStations()"></label>
<span id="trackStationResults"></span></p>
<p><label>Train number: <input id="trackTrainSearch" placeholder="e.g. 16016" size="10"></label>
<button onclick="trackSearchTrain()">Find train</button></p>
<div id="trackTrainResults"></div>
<p><small>Pick a station first, then search by train number — or paste a service ID below if you already know it. The country selector applies to both searches.</small></p>
</div>
<div id="beDisturbances" style="display:none"><h3>Disruptions in Belgium</h3><div id="beDisturbancesList"></div></div>
<p><label>Country: <select id="trackCountry" onchange="maybeLoadBeDisturbances()">
<option value="uk">UK</option>
<option value="it">Italy</option>
<option value="be">Belgium</option>
<option value="de">Germany</option>
</select></label>
<label>Service ID: <input id="trackServiceId" size="40" placeholder="e.g. DEMO-HRH-2030-0"></label>
<button onclick="startTracking()">Track</button>
<button onclick="stopTracking()">Stop</button>
<label><input type="checkbox" id="trackAutoRefresh" checked> Auto-refresh every 30s</label></p>
<p>View: <button id="mapViewBtn" class="viewbtn active" onclick="setTrackView('map')">Map</button>
<button id="lineViewBtn" class="viewbtn" onclick="setTrackView('line')">Line</button>
<label style="margin-left:12px"><input type="checkbox" id="showOthersToggle" checked onchange="setTrackToggles()"> Show other trains</label>
<label><input type="checkbox" id="showStationsToggle" checked onchange="setTrackToggles()"> Show stations</label></p>
<div id="trackInfo"><p>No train selected yet.</p></div>
<div id="trackMap"></div>
<div id="trackLine" style="display:none"><div id="trackLineInner"></div></div>
<p id="trackSpreadNote" style="display:none"><small>Trains at the same station are spread slightly so you can see them all.</small></p>
<p class="legend">Legend:
<span class="sw" style="background:#b45309"></span>train you're tracking
<span class="sw" style="background:#e67e22"></span>other train
<span class="sw" style="background:#f59e0b"></span>train whose details you're viewing
<span class="sw" style="background:#3b82f6"></span>station
<span class="sw" style="background:#0b2a6b"></span>station whose details you're viewing</p>
<div id="trackFallback" class="track-fallback" style="display:none"></div>
<div id="trackDetails" style="display:none"></div>
<div id="trackNearby"><h3>Other trains nearby</h3><p><small>“Same route” trains are heading to the same destination; “nearby” trains are at stations along this route, not necessarily going the same way.</small></p><div id="nearbyList"><p>No train selected yet.</p></div></div>
<p><small>Position accuracy: <strong>Belgium</strong> — live position reported by iRail. <strong>UK, Italy, Germany</strong> — estimated from the timetable between stops (Darwin / ViaggiaTreno do not report a live location); the map says so on each train. Germany's upstream is flaky and may return a 502 instead of a route.</small></p>
</div>

<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
<script>
let currentKind = 'departure';
let refreshTimer = null;
// The view encoded in the URL hash when this page loaded. Captured
// BEFORE anything writes the hash (loadBoard/updateHash run at
// startup), so a deep link is never clobbered before restore reads it.
const initialHashString = location.hash || '';
// updateHash() is a no-op until restoreFromHash() has run — nothing
// may overwrite the incoming hash before it is parsed.
let hashReady = false;

async function api(path, timeoutMs, onCtrl) {
  // Upstreams can hang (cold Render instance, flaky ViaggiaTreno):
  // time out instead of leaving the panel on "Loading…" for ever.
  // Default 25s; the /api/nearby call gets 45s because it fans out
  // to several upstream boards and route lookups.
  // onCtrl, when given, receives the AbortController so the caller
  // can abort a superseded call instead of leaving it running.
  const limit = timeoutMs || 25000;
  const ctrl = new AbortController();
  if (onCtrl) onCtrl(ctrl);
  const timer = setTimeout(() => ctrl.abort(), limit);
  try {
    const r = await fetch(path, {signal: ctrl.signal});
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
    return j;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('Request timed out — the data source did not respond in ' + (limit / 1000) + ' seconds');
    throw e;
  } finally { clearTimeout(timer); }
}
function showPane(name, btn) {
  // Disabled tabs (Live board, Service details, History & stats,
  // Italy, Belgium, Germany) are paused for now — their panes and JS
  // stay intact so they can come back, but they are not reachable
  // from the UI. A disabled button cannot be clicked or tabbed to,
  // and this guard also stops any programmatic switch to one.
  const tabBtn = document.getElementById('tab-' + name);
  if (tabBtn && tabBtn.disabled) return;
  document.querySelectorAll('.pane').forEach(p => p.classList.remove('active'));
  document.querySelectorAll('button.tab').forEach(b => b.classList.remove('active'));
  document.getElementById('pane-' + name).classList.add('active');
  btn.classList.add('active');
  if (name === 'track' && typeof trackMap !== 'undefined' && trackMap) {
    // Leaflet needs a size recalculation after being hidden.
    setTimeout(() => trackMap.invalidateSize(), 50);
  }
  updateHash();
}
function trackTrain(country, serviceId) {
  document.getElementById('trackCountry').value = country;
  document.getElementById('trackServiceId').value = serviceId;
  showPane('track', document.getElementById('tab-track'));
  startTracking();
}
async function loadStatus() {
  try {
    const s = await api('/api/status');
    const b = document.getElementById('banner');
    if (s.source === 'darwin') {
      b.className = 'banner live';
      b.textContent = 'Live data — National Rail Darwin (Rail Data Marketplace). History store: ' + s.history_store + '.';
    } else {
      b.className = 'banner demo';
      b.textContent = 'DEMO MODE — ' + (s.note || 'generated demo data, not live trains.');
    }
  } catch (e) { document.getElementById('banner').textContent = 'Could not check data source: ' + e.message; }
}
async function searchStations() {
  const q = document.getElementById('stationSearch').value.trim();
  const box = document.getElementById('searchResults');
  if (q.length < 2) { box.innerHTML = ''; return; }
  try {
    const r = await api('/api/stations?q=' + encodeURIComponent(q));
    box.innerHTML = r.stations.slice(0, 8).map(s =>
      '<div onclick="pickStation(\\'' + s.crsCode + '\\')">' + s.stationName + ' (' + s.crsCode + ')</div>').join('');
  } catch (e) { box.innerHTML = ''; }
}
function pickStation(crs) {
  document.getElementById('crs').value = crs;
  document.getElementById('histCrs').value = crs;
  document.getElementById('searchResults').innerHTML = '';
  loadBoard('departure');
}
function serviceRow(s, kind) {
  const other = kind === 'arrival' ? s.origin : s.destination;
  const cls = s.cancelled ? 'cancelled' : (s.delay_minutes ? 'late' : 'ontime');
  const exp = s.cancelled ? 'Cancelled' : s.expected;
  return '<tr><td><a href="#" onclick="showService(\\'' + s.service_id + '\\');return false">' + s.service_id + '</a>'
    + ' <a href="#" onclick="trackTrain(\\'uk\\',\\'' + s.service_id + '\\');return false">Track</a></td>'
    + '<td>' + s.scheduled + '</td><td class="' + cls + '">' + exp + '</td>'
    + '<td>' + other + '</td><td>' + (s.operator || '') + '</td>'
    + '<td>' + (s.platform || '—') + '</td>'
    + '<td class="' + cls + '">' + (s.cancelled ? 'Cancelled' : (s.delay_minutes ? s.delay_minutes + ' min late' : 'On time')) + '</td></tr>';
}
async function loadBoard(kind) {
  currentKind = kind || currentKind;
  updateHash();
  const crs = document.getElementById('crs').value.trim().toUpperCase();
  const to = document.getElementById('toCrs').value.trim().toUpperCase();
  const rows = document.getElementById('rows').value || 10;
  const box = document.getElementById('board');
  box.innerHTML = '<p>Loading…</p>';
  try {
    const path = currentKind === 'arrival'
      ? '/api/arrivals?station=' + crs + '&rows=' + rows
      : '/api/departures?station=' + crs + '&rows=' + rows + (to ? '&to=' + to : '');
    const b = await api(path);
    document.getElementById('updated').textContent = b.generated_at || new Date().toLocaleTimeString();
    const head = currentKind === 'arrival' ? 'Arrivals' : 'Departures';
    const otherCol = currentKind === 'arrival' ? 'From' : 'To';
    box.innerHTML = '<h3>' + head + ' — ' + (b.station_name || b.station) + ' (' + b.station + ')</h3>'
      + (b.note ? '<p class="banner demo">' + b.note + '</p>' : '')
      + '<table><tr><th>Service</th><th>Scheduled</th><th>Expected</th><th>' + otherCol + '</th><th>Operator</th><th>Platform</th><th>Status</th></tr>'
      + b.services.map(s => serviceRow(s, currentKind)).join('') + '</table>';
  } catch (e) { box.innerHTML = '<p style="color:#c00">Error: ' + e.message + '</p>'; }
}
function showService(id) {
  document.getElementById('serviceId').value = id;
  document.querySelectorAll('button.tab')[1].click();
  loadService();
}
async function loadService() {
  const id = document.getElementById('serviceId').value.trim();
  const box = document.getElementById('service');
  if (!id) { box.innerHTML = '<p>Enter a service ID.</p>'; return; }
  box.innerHTML = '<p>Loading…</p>';
  try {
    const d = await api('/api/service?serviceId=' + encodeURIComponent(id));
    box.innerHTML = '<h3>' + d.origin + ' → ' + d.destination + ' (' + d.operator + ')</h3>'
      + '<p>Scheduled ' + d.scheduled + ' · Expected ' + d.expected + ' · Platform ' + (d.platform || '—')
      + (d.cancelled ? ' · <span class="cancelled">Cancelled</span>' : '')
      + ' · <a href="#" onclick="trackTrain(\\'uk\\',\\'' + id + '\\');return false">Track this train</a></p>'
      + (d.note ? '<p class="banner demo">' + d.note + '</p>' : '')
      + '<table><tr><th>Station</th><th>Scheduled</th><th>Expected</th><th>Platform</th><th>Status</th></tr>'
      + d.calling_points.map(cp => '<tr><td>' + cp.name + ' (' + cp.crs + ')</td><td>' + cp.scheduled
        + '</td><td>' + cp.expected + '</td><td>' + (cp.platform || '—') + '</td><td>'
        + (cp.cancelled ? '<span class="cancelled">Cancelled</span>' : 'On time') + '</td></tr>').join('') + '</table>';
  } catch (e) { box.innerHTML = '<p style="color:#c00">Error: ' + e.message + '</p>'; }
}
async function loadHistory() {
  const crs = document.getElementById('histCrs').value.trim().toUpperCase();
  const d = document.getElementById('histDate').value;
  const box = document.getElementById('histTable');
  box.innerHTML = '<p>Loading…</p>';
  try {
    const h = await api('/api/history?station=' + crs + '&date=' + d);
    box.innerHTML = '<h3>' + h.count + ' snapshots — ' + h.station + ' on ' + h.date + '</h3>'
      + (h.count ? '<table><tr><th>Fetched</th><th>Service</th><th>To</th><th>Sched</th><th>Expected</th><th>Platform</th><th>Status</th><th>Delay</th></tr>'
        + h.snapshots.map(s => '<tr><td>' + s.fetched_at + '</td><td>' + s.service_id + '</td><td>' + s.destination
          + '</td><td>' + s.scheduled + '</td><td>' + s.expected + '</td><td>' + (s.platform || '—') + '</td><td>'
          + s.status + '</td><td>' + (s.delay_minutes === null ? '—' : s.delay_minutes + ' min') + '</td></tr>').join('') + '</table>'
        : '<p>No snapshots stored for that station/date yet — load a live board or add the station to the watchlist.</p>');
  } catch (e) { box.innerHTML = '<p style="color:#c00">Error: ' + e.message + '</p>'; }
}
async function loadStats() {
  const crs = document.getElementById('histCrs').value.trim().toUpperCase();
  const box = document.getElementById('histStats');
  box.innerHTML = '<p>Loading…</p>';
  try {
    const s = await api('/api/stats?station=' + crs + '&days=7');
    const ops = Object.entries(s.by_operator).map(([op, v]) =>
      '<tr><td>' + op + '</td><td>' + v.services + '</td><td>' + v.cancelled + '</td><td>'
      + (v.on_time_pct === null ? '—' : v.on_time_pct + '%') + '</td><td>'
      + (v.avg_delay_minutes === null ? '—' : v.avg_delay_minutes + ' min') + '</td></tr>').join('');
    box.innerHTML = '<h3>Stats — ' + s.station + ', last ' + s.days + ' days</h3>'
      + '<p>Services seen: <strong>' + s.total_services_seen + '</strong> · Cancelled: <strong>' + s.cancelled
      + '</strong> · On time: <strong>' + (s.on_time_pct === null ? '—' : s.on_time_pct + '%')
      + '</strong> · Avg delay: <strong>' + (s.avg_delay_minutes === null ? '—' : s.avg_delay_minutes + ' min') + '</strong></p>'
      + (ops ? '<table><tr><th>Operator</th><th>Services</th><th>Cancelled</th><th>On time</th><th>Avg delay</th></tr>' + ops + '</table>' : '<p>No history yet.</p>');
  } catch (e) { box.innerHTML = '<p style="color:#c00">Error: ' + e.message + '</p>'; }
}
async function loadWatchlist() {
  const box = document.getElementById('watchlist');
  try {
    const w = await api('/api/watchlist');
    box.innerHTML = w.watchlist.length
      ? '<ul>' + w.watchlist.map(i => '<li>' + i.station + (i.to ? ' → ' + i.to : '')
        + ' <button onclick="removeWatch(\\'' + i.station + '\\')">Remove</button></li>').join('') + '</ul>'
      : '<p>No stations watched yet.</p>';
  } catch (e) { box.innerHTML = '<p>Could not load watchlist.</p>'; }
}
async function addWatch() {
  const crs = document.getElementById('crs').value.trim().toUpperCase();
  const to = document.getElementById('toCrs').value.trim().toUpperCase() || null;
  await fetch('/api/watchlist', {method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({station: crs, to: to})});
  loadWatchlist();
}
async function removeWatch(crs) {
  await fetch('/api/watchlist?station=' + crs, {method: 'DELETE'});
  loadWatchlist();
}
// ------------------------------------------------- per-country boards
// One parameterised set of functions serves the Italy, Belgium and
// Germany panes — each pane is hard-wired to its own country, there
// is no country selector anywhere in them.
const countryKind = {it: 'departure', be: 'departure', de: 'departure'};
async function countrySearch(country) {
  const q = document.getElementById(country + 'StationSearch').value.trim();
  const box = document.getElementById(country + 'SearchResults');
  if (q.length < 2) { box.innerHTML = ''; return; }
  try {
    const r = await api('/api/europe/stations?country=' + country + '&q=' + encodeURIComponent(q));
    box.innerHTML = r.stations.slice(0, 8).map(s =>
      '<div onclick="countryPick(\\'' + country + '\\',\\'' + s.stationId + '\\')">' + s.stationName + ' (' + s.stationId + ')</div>').join('');
  } catch (e) { box.innerHTML = '<div>' + e.message + '</div>'; }
}
function countryPick(country, id) {
  document.getElementById(country + 'Station').value = id;
  document.getElementById(country + 'SearchResults').innerHTML = '';
  countryLoadBoard(country, 'departure');
}
function countryServiceRow(country, s, kind) {
  const other = kind === 'arrival' ? s.origin : s.destination;
  const cls = s.cancelled ? 'cancelled' : (s.delay_minutes ? 'late' : 'ontime');
  const exp = s.cancelled ? 'Cancelled' : s.expected;
  return '<tr><td><a href="#" onclick="countryShowService(\\'' + country + '\\',\\'' + s.service_id + '\\');return false">' + s.service_id + '</a>'
    + ' <a href="#" onclick="trackTrain(\\'' + country + '\\',\\'' + s.service_id + '\\');return false">Track</a></td>'
    + '<td>' + s.scheduled + '</td><td class="' + cls + '">' + exp + '</td>'
    + '<td>' + other + '</td><td>' + (s.operator || '') + '</td>'
    + '<td>' + (s.platform || '—') + '</td>'
    + '<td class="' + cls + '">' + (s.cancelled ? 'Cancelled' : (s.delay_minutes ? s.delay_minutes + ' min late' : 'On time')) + '</td></tr>';
}
async function countryLoadBoard(country, kind) {
  countryKind[country] = kind || countryKind[country];
  updateHash();
  const station = document.getElementById(country + 'Station').value.trim();
  const rows = document.getElementById(country + 'Rows').value || 10;
  const box = document.getElementById(country + 'Board');
  box.innerHTML = '<p>Loading…</p>';
  try {
    const path = countryKind[country] === 'arrival'
      ? '/api/europe/arrivals?country=' + country + '&station=' + encodeURIComponent(station) + '&rows=' + rows
      : '/api/europe/departures?country=' + country + '&station=' + encodeURIComponent(station) + '&rows=' + rows;
    const b = await api(path);
    document.getElementById(country + 'Updated').textContent = b.generated_at || new Date().toLocaleTimeString();
    const head = countryKind[country] === 'arrival' ? 'Arrivals' : 'Departures';
    const otherCol = countryKind[country] === 'arrival' ? 'From' : 'To';
    box.innerHTML = '<h3>' + head + ' — ' + (b.station_name || b.station_id) + ' (' + b.station_id + ')</h3>'
      + (b.note ? '<p class="banner demo">' + b.note + '</p>' : '')
      + '<table><tr><th>Service</th><th>Scheduled</th><th>Expected</th><th>' + otherCol + '</th><th>Operator</th><th>Platform</th><th>Status</th></tr>'
      + b.services.map(s => countryServiceRow(country, s, countryKind[country])).join('') + '</table>';
  } catch (e) { box.innerHTML = '<p style="color:#c00">Error: ' + e.message + '</p>'; }
}
function countryShowService(country, id) {
  document.getElementById(country + 'ServiceId').value = id;
  countryLoadService(country);
}
async function countryLoadService(country) {
  const id = document.getElementById(country + 'ServiceId').value.trim();
  const box = document.getElementById(country + 'Service');
  if (!id) { box.innerHTML = '<p>Enter a service ID.</p>'; return; }
  box.innerHTML = '<p>Loading…</p>';
  try {
    const d = await api('/api/europe/service?country=' + country + '&serviceId=' + encodeURIComponent(id));
    box.innerHTML = '<h3>' + d.origin + ' → ' + d.destination + ' (' + d.operator + ')</h3>'
      + '<p>Scheduled ' + d.scheduled + ' · Expected ' + d.expected + ' · Platform ' + (d.platform || '—')
      + (d.cancelled ? ' · <span class="cancelled">Cancelled</span>' : '')
      + ' · <a href="#" onclick="trackTrain(\\'' + country + '\\',\\'' + id + '\\');return false">Track this train</a></p>'
      + (d.note ? '<p class="banner demo">' + d.note + '</p>' : '')
      + '<table><tr><th>Station</th><th>Scheduled</th><th>Expected</th><th>Platform</th><th>Status</th></tr>'
      + d.calling_points.map(cp => '<tr><td>' + cp.name + ' (' + cp.crs + ')</td><td>' + cp.scheduled
        + '</td><td>' + cp.expected + '</td><td>' + (cp.platform || '—') + '</td><td>'
        + (cp.cancelled ? '<span class="cancelled">Cancelled</span>' : 'On time') + '</td></tr>').join('') + '</table>';
  } catch (e) { box.innerHTML = '<p style="color:#c00">Error: ' + e.message + '</p>'; }
}

// ------------------------------------------------------- track a train
let trackMap = null;
let trackLayerGroup = null;
let trackCurrent = null;   // {country, serviceId}
let trackRouteKey = null;  // route key the map was last fitted to
let trackView = 'map';     // 'map' or 'line'
let trackData = null;      // last route load {tracked, others}
// Sequence guard for background /api/nearby loads: only the latest
// one may touch the list or the map, so a slow reply for a previous
// train (or an earlier refresh) can never overwrite the current one.
let nearbySeq = 0;
// Key ("country:serviceId") of the nearby load currently in flight,
// or null. A 30s refresh must NOT start a second nearby load while
// one is already running for the same train: the refresh would bump
// the sequence, every reply would arrive superseded and be thrown
// away, and the section would sit on "Loading other trains…" for
// ever (Italy nearby takes ~22-35s, i.e. about one refresh). The
// in-flight load is left alone and renders when it lands; its 45s
// AbortController is the backstop if the server never answers.
let nearbyInFlightKey = null;
// AbortController of the in-flight nearby load, so tracking a
// different train (or stopping) can abort it instead of leaving it
// hammering the upstream while its reply is discarded anyway.
let nearbyCtrl = null;
// Whether the last nearby load for the current train FAILED (abort,
// timeout, error, or render failure). After a failure the 30s refresh
// must NOT auto-restart the load: the Italy call takes ~22s+ live and
// can exceed the 45s client abort, so refresh -> restart -> abort ->
// "unavailable" -> refresh -> "Loading…" -> … oscillates for ever and
// spot checks keep catching the "Loading…" phase. The section instead
// settles on "Other trains unavailable right now." with a manual
// "Try again" button. The refresh only re-loads nearby when a
// previous load SUCCEEDED (there are others to refresh). Reset when a
// different train is tracked (startTracking) or tracking stops, and
// cleared by the manual retry.
let nearbyFailed = false;
let showOthers = true;    // "Show other trains" toggle
let showStations = true;  // "Show stations" toggle
let trackSearchStation = null;  // {country, key, name} from station search / dot
let trackStationSearchResults = [];  // last station-search results
// What the details panel is showing: {kind: 'train', serviceId, label}
// or {kind: 'station', key, name}. The selected dot is drawn in a
// darker shade (see the legend) in both Map and Line views.
let trackSelected = null;

function stationKeyFor(country, station) {
  // Board lookup key for a route station. Belgium boards take the
  // station NAME (iRail), the others take the station code.
  if (country === 'be') return (station.name || '').split('/')[0].trim();
  return station.code || station.name || '';
}
function clearTrackSelection() {
  trackSelected = null;
  const d = document.getElementById('trackDetails');
  d.style.display = 'none';
  d.innerHTML = '';
}
function setTrackView(view) {
  trackView = view;
  document.getElementById('mapViewBtn').classList.toggle('active', view === 'map');
  document.getElementById('lineViewBtn').classList.toggle('active', view === 'line');
  document.getElementById('trackMap').style.display = view === 'map' ? 'block' : 'none';
  document.getElementById('trackLine').style.display = view === 'line' ? 'block' : 'none';
  document.getElementById('trackFallback').style.display = 'none';
  if (!trackData) { updateHash(); return; }
  if (view === 'map') {
    renderTrackMap(trackData.tracked, false, trackData.others || []);
    if (trackMap) {
      // The map has just become visible (it was display:none in line
      // view): recalculate its size at once, and again after layout,
      // so tiles load instead of a blank grey pane.
      trackMap.invalidateSize();
      setTimeout(() => trackMap.invalidateSize(), 50);
    }
  } else {
    renderLineView(trackData.tracked, trackData.others || []);
  }
  // Synchronously — the URL must say view=map the moment the map is
  // shown, not after the next refresh.
  updateHash();
}

// Remove anything drawn for a previous train (map layers, line
// view, spread note) so a failed or superseded load can never leave
// a stale train on the map.
function clearTrackRender() {
  if (trackLayerGroup) trackLayerGroup.clearLayers();
  document.getElementById('trackLineInner').innerHTML = '';
  document.getElementById('trackSpreadNote').style.display = 'none';
  document.getElementById('trackFallback').style.display = 'none';
}
function startTracking() {
  const country = document.getElementById('trackCountry').value;
  const serviceId = document.getElementById('trackServiceId').value.trim();
  if (!serviceId) { document.getElementById('trackInfo').innerHTML = '<p>Enter a service ID.</p>'; return; }
  trackCurrent = {country: country, serviceId: serviceId};
  trackRouteKey = null;
  pendingRestore = null;
  nearbySeq++;  // abandon any in-flight nearby load for the old train
  if (nearbyCtrl) nearbyCtrl.abort();  // stop it upstream too
  nearbyCtrl = null;
  nearbyInFlightKey = null;
  nearbyFailed = false;  // a new train gets a fresh nearby attempt
  clearTrackSelection();
  // Show immediately that something is happening, and drop the old
  // train at once — a slow or failing fetch must not leave the
  // previous train on the map, and must not look like nothing happened.
  trackData = null;
  clearTrackRender();
  document.getElementById('nearbyList').innerHTML = '<p>Loading other trains…</p>';
  document.getElementById('trackInfo').innerHTML = '<p>Loading train…</p>';
  updateHash();
  maybeLoadBeDisturbances();
  loadRoute(true);
}
function stopTracking() {
  trackCurrent = null;
  trackData = null;
  pendingRestore = null;
  nearbySeq++;  // abandon any in-flight nearby load
  if (nearbyCtrl) nearbyCtrl.abort();
  nearbyCtrl = null;
  nearbyInFlightKey = null;
  nearbyFailed = false;
  document.getElementById('trackInfo').innerHTML = '<p>Tracking stopped.</p>';
  clearTrackSelection();
  clearTrackRender();
  renderNearbyList([]);
  updateHash();
}
// ------------------------------------------------------- track search
// "Find a train or station" at the top of the Track pane: search for
// a station (live, all four countries), then search by train number
// from that station's departures board.
async function trackSearchStations() {
  const q = document.getElementById('trackStationSearch').value.trim();
  const box = document.getElementById('trackStationResults');
  const country = document.getElementById('trackCountry').value;
  if (q.length < 2) { box.innerHTML = ''; trackStationSearchResults = []; return; }
  box.innerHTML = '<p>Searching…</p>';
  try {
    const r = country === 'uk'
      ? await api('/api/stations?q=' + encodeURIComponent(q))
      : await api('/api/europe/stations?country=' + country + '&q=' + encodeURIComponent(q));
    const list = (r.stations || []).slice(0, 8).map(s => country === 'uk'
      ? {name: s.stationName, code: s.crsCode}
      : {name: s.stationName, code: s.stationId});
    trackStationSearchResults = list;
    if (!list.length) { box.innerHTML = '<p>No stations matching \\'' + q + '\\'.</p>'; return; }
    box.innerHTML = list.map((s, i) => '<div data-i="' + i + '">' + s.name + ' (' + s.code + ')</div>').join('');
    box.querySelectorAll('div').forEach(el => el.addEventListener('click', () => {
      const s = list[+el.getAttribute('data-i')];
      trackPickStation(country, s.name, s.code);
    }));
  } catch (e) {
    box.innerHTML = '<p style="color:#c00">Station search failed: ' + e.message + '</p>';
  }
}
function trackPickStation(country, name, code) {
  const st = {name: name, code: code};
  trackSearchStation = {country: country, key: stationKeyFor(country, st), name: name};
  document.getElementById('trackStationSearch').value = name;
  document.getElementById('trackStationResults').innerHTML = '';
  document.getElementById('trackTrainResults').innerHTML = '';
  showStationDetails(country, st);
}
async function trackSearchTrain() {
  const num = document.getElementById('trackTrainSearch').value.trim();
  const box = document.getElementById('trackTrainResults');
  const country = document.getElementById('trackCountry').value;
  if (!num) { box.innerHTML = '<p>Enter a train number first.</p>'; return; }
  // Station context: the station just picked, else the top result of
  // the last station search, else ask the user to pick one.
  let station = trackSearchStation && trackSearchStation.country === country ? trackSearchStation : null;
  if (!station && trackStationSearchResults.length) {
    const s = trackStationSearchResults[0];
    station = {country: country, key: stationKeyFor(country, s), name: s.name};
  }
  if (!station) {
    box.innerHTML = '<p>Pick a station first — search for a station above, then search by train number.</p>';
    return;
  }
  box.innerHTML = '<p>Searching departures from ' + station.name + '…</p>';
  const path = country === 'uk'
    ? '/api/departures?station=' + encodeURIComponent(station.key) + '&rows=20'
    : '/api/europe/departures?country=' + country + '&station=' + encodeURIComponent(station.key) + '&rows=20';
  try {
    const b = await api(path);
    const needle = num.toLowerCase();
    const matches = (b.services || []).filter(s =>
      (s.uid || '').toLowerCase().indexOf(needle) >= 0
      || (s.service_id || '').toLowerCase().indexOf(needle) >= 0);
    if (!matches.length) {
      box.innerHTML = '<p>No train ' + num + ' found departing from ' + station.name + ' — try a different station or check the number.</p>';
      return;
    }
    box.innerHTML = matches.map((s, i) => '<div data-i="' + i + '"><strong>' + (s.uid || s.service_id) + '</strong> '
      + s.scheduled + ' → ' + s.destination + ' · '
      + (s.cancelled ? 'Cancelled' : s.delay_minutes ? s.delay_minutes + ' min late' : 'On time') + '</div>').join('');
    box.querySelectorAll('div').forEach(el => el.addEventListener('click', () => {
      const s = matches[+el.getAttribute('data-i')];
      trackTrain(country, s.service_id);
    }));
  } catch (e) {
    box.innerHTML = '<p style="color:#c00">Train search failed: ' + e.message + '</p>';
  }
}
function setTrackToggles() {
  showOthers = document.getElementById('showOthersToggle').checked;
  showStations = document.getElementById('showStationsToggle').checked;
  document.getElementById('trackNearby').style.display = showOthers ? 'block' : 'none';
  // Re-draw from the data already loaded — no need to re-track.
  if (trackData) renderTrackView(trackData.tracked, false, trackData.others || []);
  updateHash();
}
// iRail reports how busy a Belgian train is ("low"/"medium"/"high").
// Only Belgium reports it, and only when the value is present —
// anything else shows nothing.
function occupancyLabel(occ) {
  if (occ === 'low') return ' · quiet';
  if (occ === 'medium') return ' · busy';
  if (occ === 'high') return ' · very busy';
  return '';
}
// Belgian disruptions, shown only when the Track country is Belgium.
// Best-effort and fetched once per page load, independently of route
// and board loading — it must never block or delay them. An empty
// list or a failed fetch leaves the box hidden, with no error shown.
let beDisturbancesLoaded = false;
async function loadBeDisturbances() {
  if (beDisturbancesLoaded) return;
  beDisturbancesLoaded = true;
  const box = document.getElementById('beDisturbances');
  try {
    const r = await api('/api/europe/disturbances');
    const items = (r.disturbances || []).filter(d => d.title);
    if (!items.length) return;
    document.getElementById('beDisturbancesList').innerHTML = items.map(d =>
      '<p><strong>' + d.title + '</strong>'
      + (d.description ? '<br><small>' + d.description + '</small>' : '') + '</p>').join('');
    box.style.display = 'block';
  } catch (e) { /* best-effort: the box stays hidden */ }
}
function maybeLoadBeDisturbances() {
  const box = document.getElementById('beDisturbances');
  if (document.getElementById('trackCountry').value !== 'be') {
    // Not Belgium any more: hide the box. It is only ever shown for
    // Belgium, and nothing else hides it — switching back to Italy
    // used to leave it visible. Switching back to Belgium re-shows
    // it from the already-fetched list below, with no second fetch.
    box.style.display = 'none';
    return;
  }
  if (beDisturbancesLoaded) {
    if (document.getElementById('beDisturbancesList').innerHTML) box.style.display = 'block';
    return;
  }
  loadBeDisturbances();
}
function polylinePointAt(polyline, progress) {
  if (!polyline.length) return null;
  if (progress <= 0) return polyline[0];
  if (progress >= 1) return polyline[polyline.length - 1];
  let total = 0;
  const lens = [];
  for (let i = 0; i < polyline.length - 1; i++) {
    const d = Math.hypot(polyline[i + 1][0] - polyline[i][0], polyline[i + 1][1] - polyline[i][1]);
    lens.push(d); total += d;
  }
  if (total === 0) return polyline[0];
  let target = progress * total;
  for (let i = 0; i < lens.length; i++) {
    if (target <= lens[i]) {
      const f = lens[i] === 0 ? 0 : target / lens[i];
      return [polyline[i][0] + (polyline[i + 1][0] - polyline[i][0]) * f,
              polyline[i][1] + (polyline[i + 1][1] - polyline[i][1]) * f];
    }
    target -= lens[i];
  }
  return polyline[polyline.length - 1];
}
function travelledPolyline(polyline, progress) {
  const pts = [];
  let total = 0;
  const lens = [];
  for (let i = 0; i < polyline.length - 1; i++) {
    const d = Math.hypot(polyline[i + 1][0] - polyline[i][0], polyline[i + 1][1] - polyline[i][1]);
    lens.push(d); total += d;
  }
  if (total === 0) return [polyline[0]];
  let walked = 0;
  pts.push(polyline[0]);
  for (let i = 0; i < lens.length; i++) {
    const end = (walked + lens[i]) / total;
    if (end <= progress) { pts.push(polyline[i + 1]); walked += lens[i]; continue; }
    const at = polylinePointAt(polyline, progress);
    if (at) pts.push(at);
    break;
  }
  return pts;
}
function nearbyRow(o) {
  const status = o.cancelled ? 'Cancelled'
    : o.delay_minutes ? o.delay_minutes + ' min late' : 'On time';
  const next = o.next_stop ? ' · Next: <strong>' + o.next_stop.name + '</strong> ' + o.next_stop.expected : '';
  return '<div class="nearby-row" onclick="trackTrain(\\'' + trackCurrent.country + '\\',\\'' + o.service_id + '\\')">'
    + '<strong>' + o.label + '</strong> ' + o.scheduled + ' → ' + o.destination
    + ' · ' + status + ' · ' + (o.match === 'nearby' ? 'nearby' : 'same route') + next + '</div>';
}
function renderNearbyList(others) {
  const box = document.getElementById('nearbyList');
  if (!others || !others.length) {
    box.innerHTML = '<p>No other trains on this route right now.</p>';
    return;
  }
  box.innerHTML = '<p>Click a train to track it instead:</p>'
    + others.map(o => nearbyRow(o)).join('');
}
// "Other trains nearby" failed to load: settle on this message with a
// manual retry instead of letting the 30s refresh restart the load
// (see nearbyFailed). The button is wired with addEventListener —
// never an inline onclick: this dashboard is a Python string and
// Python eats a layer of backslashes, which has already broken an
// inline handler once.
function renderNearbyUnavailable() {
  const box = document.getElementById('nearbyList');
  box.innerHTML = '<p>Other trains unavailable right now. <button id="nearbyRetryBtn" type="button">Try again</button></p>';
  const btn = document.getElementById('nearbyRetryBtn');
  if (btn) btn.addEventListener('click', () => {
    if (!trackCurrent) return;
    if (nearbyInFlightKey) return;  // a load is already running
    nearbyFailed = false;  // manual retry clears the failure latch
    box.innerHTML = '<p>Loading other trains…</p>';
    loadNearby(trackCurrent.country + ':' + trackCurrent.serviceId);
  });
}
async function loadRoute(fit) {
  if (!trackCurrent) return;
  // If the user tracks a different train (or stops) while this fetch
  // is still in flight, this response is stale: discard it instead
  // of letting it overwrite the current train or re-fit the map.
  const myKey = trackCurrent.country + ':' + trackCurrent.serviceId;
  const info = document.getElementById('trackInfo');
  try {
    // Route FIRST, on its own: /api/route is the only thing the map
    // needs, and it must never wait for the other trains. The old
    // code fetched /api/nearby here, whose fan-out to next-station
    // boards and a route per other train could take 100s+ live —
    // the whole Track flow then timed out and the route never
    // appeared, even though /api/route itself worked. Nearby now
    // loads afterwards, in the background (loadNearby below).
    const r = await api('/api/route?country=' + trackCurrent.country
      + '&serviceId=' + encodeURIComponent(trackCurrent.serviceId), 25000);
    if (!trackCurrent || trackCurrent.country + ':' + trackCurrent.serviceId !== myKey) return;
    const pos = r.position;
    const between = pos.between ? ('between ' + pos.between[0] + ' and ' + pos.between[1]) : '';
    const at = pos.at_station ? ('at ' + pos.at_station) : between;
    info.innerHTML = '<h3>' + r.origin + ' → ' + r.destination + ' (' + r.operator + ')</h3>'
      + '<p><strong>Train is ' + at + '</strong> · Status: ' + r.status
      + (r.delay_minutes === null ? '' : ' · ' + (r.delay_minutes > 0 ? r.delay_minutes + ' min late' : 'On time'))
      + (r.next_stop ? ' · Next stop: <strong>' + r.next_stop.name + '</strong> ' + r.next_stop.expected : ' · No further stops')
      + '</p><p><small>' + r.note + ' Last updated: ' + r.generated_at
      + (r.unmapped_stops ? ' · ' + r.unmapped_stops + ' stop(s) could not be placed on the map.' : '') + '</small></p>';
    // Keep any other trains already loaded (from the previous
    // refresh) until the background nearby load replaces them —
    // a refresh must not flash the list empty every 30s.
    const prevOthers = (trackData && trackData.others) || [];
    trackData = {tracked: r, others: prevOthers};
    if (prevOthers.length) renderNearbyList(prevOthers);
    // Only write "Loading…" when a nearby load is about to start:
    // a refresh while one is already in flight must leave the
    // section alone (it already says "Loading…", and rewriting it
    // would hide that the pending load is still the live one), and
    // a refresh after a nearby FAILURE must leave the settled
    // "unavailable" message (with its Try again button) alone —
    // rewriting it to "Loading…" without starting a load is exactly
    // the oscillation that made the section look stuck for ever.
    else if (nearbyInFlightKey !== myKey && !nearbyFailed) document.getElementById('nearbyList').innerHTML = '<p>Loading other trains…</p>';
    // Fit the map bounds only the first time a route loads (when the
    // tracked service changes). Refreshes of the same train, view
    // switches and dot clicks never re-fit — the user's pan/zoom is
    // respected afterwards. (trackRouteKey itself is only recorded
    // by renderTrackMap when it actually fits, so a route first
    // loaded in line view still counts as never fitted.)
    const doFit = fit && trackRouteKey !== myKey;
    renderTrackView(r, doFit, prevOthers);
    updateHash();
    if (pendingRestore) {
      const pr = pendingRestore;
      pendingRestore = null;
      if (pr.station) {
        const st = (r.stations || []).find(s => s.code === pr.station || s.name === pr.station);
        if (st) showStationDetails(r.country, st);
      } else if (pr.preview) {
        showTrainDetails(r.country, pr.preview, trackLabel(r.country, pr.preview));
      }
    }
    // Other trains, in the background: this must never touch the
    // route, its info line, or the route error above. But only
    // start one if none is already in flight for this train — a
    // 30s refresh starting a second load would bump the sequence
    // and discard the first load's reply when it lands, so with a
    // ~22-35s Italy nearby call the section never resolves — and
    // never auto-restart after a failure (nearbyFailed): the load
    // would abort again at 45s and the section would flip between
    // "Loading…" and "unavailable" for ever. Only a previous
    // SUCCESS (others to refresh) or a manual retry re-starts it.
    if (nearbyInFlightKey !== myKey && !nearbyFailed) loadNearby(myKey);
  } catch (e) {
    if (!trackCurrent || trackCurrent.country + ':' + trackCurrent.serviceId !== myKey) return;
    // A failed REFRESH must not wipe the train: if a route for this
    // same service is already on screen, keep it — and the other
    // trains and the details panel — and say so in the info line
    // instead of clearing the whole view for one slow cycle (a
    // single 25s timeout used to blank the map and the line diagram
    // until the next refresh recovered). The notice is one <p>
    // re-used across failures; the next successful load rebuilds
    // the info line, which removes it. Only an INITIAL load failure
    // (no previous train) wipes the render and shows the error on
    // its own — and even then the details panel is not cleared: a
    // station panel the user opened must survive a route-load
    // failure, which used to make it vanish with no error.
    const prev = (trackData && trackData.tracked
      && trackData.tracked.country + ':' + trackData.tracked.service_id === myKey)
      ? trackData : null;
    if (prev) {
      let notice = document.getElementById('trackRefreshError');
      if (!notice) {
        notice = document.createElement('p');
        notice.id = 'trackRefreshError';
        notice.style.color = '#c00';
        info.appendChild(notice);
      }
      notice.textContent = 'Refresh failed — showing last update: ' + e.message;
      return;
    }
    trackData = null;
    pendingRestore = null;
    clearTrackRender();
    info.innerHTML = '<p style="color:#c00">Error loading route: ' + e.message + '</p>';
    renderNearbyList([]);
  }
}
async function loadNearby(myKey) {
  // Other trains load after the route is already on screen, and
  // independently of it. A slow or failing nearby call only affects
  // its own "Other trains nearby" section: that section shows a
  // plain message, and the tracked train, route line, station dots
  // and station panel all keep working.
  const seq = ++nearbySeq;
  nearbyInFlightKey = myKey;
  const box = document.getElementById('nearbyList');
  let myCtrl = null;
  try {
    const data = await api('/api/nearby?country=' + trackCurrent.country
      + '&serviceId=' + encodeURIComponent(trackCurrent.serviceId), 45000,
      c => { myCtrl = c; nearbyCtrl = c; });
    if (!trackCurrent || trackCurrent.country + ':' + trackCurrent.serviceId !== myKey) return;
    if (seq !== nearbySeq) return;  // superseded by a newer nearby load
    // Drop anything unusable before rendering: a null or
    // position-less summary would throw inside nearbyRow /
    // renderLineView (.filter(o => o.position)) and leave the
    // section on "Loading…" — and it must never reach trackData.
    const others = (data.others || []).filter(o => o && o.service_id && o.position);
    // Render FIRST, remember second: if rendering throws, the
    // section shows "unavailable" instead of staying on "Loading…"
    // with a half-remembered list that then breaks every later
    // render (view switches, station-panel re-renders). A render
    // failure latches nearbyFailed just like a fetch failure, so
    // the refresh does not restart the load and re-throw for ever.
    try {
      renderNearbyList(others);
    } catch (renderErr) {
      nearbyFailed = true;
      renderNearbyUnavailable();
      return;
    }
    nearbyFailed = false;  // this load succeeded: refreshes may re-run it
    if (trackData) {
      trackData.others = others;
      // The list is already on screen; a map/line render failure
      // must not take it down with it.
      try { renderTrackView(trackData.tracked, false, others); } catch (e) { /* list stays */ }
    }
  } catch (e) {
    if (!trackCurrent || trackCurrent.country + ':' + trackCurrent.serviceId !== myKey) return;
    if (seq !== nearbySeq) return;
    // Only replace the list if it never loaded any others: a failed
    // refresh must not wipe the trains already shown. When the list
    // IS replaced, latch nearbyFailed so the next refresh does not
    // auto-restart the load (see the flag's comment): the section
    // settles on "unavailable" with a manual Try again. A failed
    // refresh when others are already shown leaves the latch alone
    // — the old list stays up and the next refresh may retry, which
    // cannot produce the "Loading…" oscillation (the list is never
    // rewritten to "Loading…" while others are shown).
    if (!trackData || !(trackData.others || []).length) {
      nearbyFailed = true;
      renderNearbyUnavailable();
    }
  } finally {
    // Only clear what is still ours: a newer load for another
    // train may have taken over while this one was settling.
    if (nearbyInFlightKey === myKey) nearbyInFlightKey = null;
    if (myCtrl && nearbyCtrl === myCtrl) nearbyCtrl = null;
  }
}
function renderTrackView(r, fit, others) {
  if (trackView === 'line') { renderLineView(r, others); return; }
  renderTrackMap(r, fit, others);
}
// Trains sitting at the same place (e.g. two not-yet-departed trains
// at the same station) would hide under one marker. Spread each group
// of trains within ~100m of each other around a small ring so every
// train is visible and clickable. Returns {positions, spread} where
// positions are the display lat/lon per train, in the same order.
function spreadTrainPositions(trains) {
  const groups = {};
  trains.forEach((t, i) => {
    const key = t.position.lat.toFixed(3) + ',' + t.position.lon.toFixed(3);
    (groups[key] = groups[key] || []).push(i);
  });
  const positions = trains.map(t => [t.position.lat, t.position.lon]);
  let spread = false;
  Object.values(groups).forEach(idx => {
    if (idx.length < 2) return;
    spread = true;
    idx.forEach((trainIdx, k) => {
      const angle = (2 * Math.PI * k) / idx.length;
      positions[trainIdx] = [
        trains[trainIdx].position.lat + 0.0015 * Math.sin(angle),
        trains[trainIdx].position.lon + 0.0015 * Math.cos(angle)];
    });
  });
  return {positions: positions, spread: spread};
}
function renderTrackFallback(r) {
  const fb = document.getElementById('trackFallback');
  fb.style.display = 'block';
  fb.innerHTML = '<p><strong>Map unavailable</strong> — the Leaflet map library did not load. Calling points:</p><ol>'
    + r.stations.map(s => '<li>' + s.name + ' — scheduled ' + s.scheduled + ', expected ' + s.expected
      + (s.passed ? ' (passed)' : s.is_next ? ' (next)' : '') + occupancyLabel(s.occupancy) + '</li>').join('') + '</ol>';
}
function trackLabel(country, serviceId) {
  if (country === 'be' && serviceId.indexOf('BE.NMBS.') === 0) return serviceId.slice(8);
  if (country === 'it') {
    const parts = serviceId.split(':');
    if (parts.length === 4) return parts[2];
  }
  return serviceId;
}
function renderTrackMap(r, fit, others) {
  const fb = document.getElementById('trackFallback');
  if (typeof L === 'undefined') { renderTrackFallback(r); return; }
  fb.style.display = 'none';
  // Captured BEFORE the map is created below: a fresh map has no
  // view yet and may have measured a zero-size container.
  const fresh = !trackMap;
  if (!trackMap) {
    trackMap = L.map('trackMap');
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 18,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
    }).addTo(trackMap);
    trackLayerGroup = L.layerGroup().addTo(trackMap);
  }
  trackLayerGroup.clearLayers();
  const poly = r.polyline;
  L.polyline(poly, {color: '#999', weight: 4}).addTo(trackLayerGroup);
  const travelled = travelledPolyline(poly, r.position.progress);
  if (travelled.length > 1) L.polyline(travelled, {color: '#2563eb', weight: 5}).addTo(trackLayerGroup);
  const selStation = trackSelected && trackSelected.kind === 'station' ? trackSelected : null;
  // Stations are blue dots; clicking one opens its departures and
  // arrivals in the details panel below the map. Hidden entirely
  // when the "Show stations" toggle is off.
  (showStations ? r.stations : []).forEach(s => {
    const isSel = selStation && (s.code === selStation.key || s.name === selStation.name);
    const color = isSel ? '#0b2a6b' : s.cancelled ? '#c00' : s.passed ? '#1e40af' : s.is_next ? '#3b82f6' : '#93c5fd';
    L.circleMarker([s.lat, s.lon], {radius: isSel ? 8 : 6, color: '#fff', weight: isSel ? 3 : 1, fillColor: color, fillOpacity: 0.95})
      .bindPopup('<strong>' + s.name + '</strong><br>Scheduled ' + s.scheduled
        + ' · Expected ' + s.expected + (s.platform ? '<br>Platform ' + s.platform : '')
        + '<br>Click the dot for departures &amp; arrivals')
      .on('click', () => showStationDetails(r.country, s))
      .addTo(trackLayerGroup);
  });
  // Spread trains that sit on top of each other (e.g. two trains
  // not yet departed from the same station) so each is clickable.
  const trains = [{kind: 'tracked', route: r, label: trackLabel(r.country, r.service_id)}]
    .concat(((showOthers ? (others || []) : []).filter(o => o.position).map(o => ({kind: 'other', route: o, label: o.label}))));
  const spread = spreadTrainPositions(trains.map(t => ({position: t.route.position})));
  document.getElementById('trackSpreadNote').style.display = spread.spread ? 'block' : 'none';
  const selTrain = trackSelected && trackSelected.kind === 'train' ? trackSelected.serviceId : null;
  trains.forEach((t, i) => {
    const pos = t.route.position;
    const display = spread.positions[i];
    const isTracked = t.kind === 'tracked';
    const isPreview = !isTracked && selTrain === t.route.service_id;
    const fill = isTracked ? '#b45309' : isPreview ? '#f59e0b' : '#e67e22';
    const popup = '<strong>' + t.label + ' → ' + t.route.destination + '</strong><br>'
      + (pos.at_station ? 'At ' + pos.at_station : pos.between ? 'Between ' + pos.between[0] + ' and ' + pos.between[1] : '')
      + (t.route.next_stop ? '<br>Next stop: ' + t.route.next_stop.name + ' ' + t.route.next_stop.expected : '')
      + (t.route.delay_minutes === null ? '' : '<br>' + (t.route.delay_minutes > 0 ? t.route.delay_minutes + ' min late' : 'On time'))
      + '<br><a href="#" onclick="trackTrain(\\'' + r.country + '\\',\\'' + t.route.service_id + '\\');return false">Track this train</a>';
    L.circleMarker(display, {radius: isTracked ? 11 : isPreview ? 9 : 7, color: '#fff', weight: isPreview ? 3 : 2, fillColor: fill, fillOpacity: 1})
      .bindTooltip(t.label + ' → ' + t.route.destination)
      .bindPopup(popup)
      .on('click', () => showTrainDetails(r.country, t.route.service_id, t.label))
      .addTo(trackLayerGroup);
  });
  // Fit the bounds when the caller asked for it, or when this route
  // has never been fitted yet: a freshly created Leaflet map has no
  // view (world zoom), and a train first loaded in line view has
  // never been centred — switching to the map must centre it.
  // Refreshes, view switches and dot clicks for the SAME route never
  // re-fit (trackRouteKey records the last fitted route), so the
  // user's pan/zoom is respected afterwards.
  const routeKey = r.country + ':' + r.service_id;
  if ((fit || fresh || trackRouteKey !== routeKey) && poly.length) {
    trackMap.fitBounds(L.latLngBounds(poly.map(p => L.latLng(p[0], p[1]))).pad(0.15));
    trackRouteKey = routeKey;
  }
  // A map created in the same tick its container became visible may
  // have measured a zero size: recalculate now so tiles load.
  if (fresh) trackMap.invalidateSize();
}
// ------------------------------------------------------------- line view
// Straight-line schematic of the tracked route: stations are blue
// dots spaced evenly along the line in calling order, trains are
// orange dots positioned by their progress along the route. Same
// click behaviour as the map: a station dot opens its departures
// and arrivals, a train dot opens that train's details.
function renderLineView(r, others) {
  const inner = document.getElementById('trackLineInner');
  inner.innerHTML = '';
  const stations = r.stations || [];
  const width = Math.max(600, stations.length * 80);
  inner.style.width = width + 'px';
  const line = document.createElement('div');
  line.className = 'track-line';
  line.style.left = '20px';
  line.style.right = '20px';
  line.style.width = (width - 40) + 'px';
  inner.appendChild(line);
  const xAt = f => 20 + f * (width - 40);
  const selStation = trackSelected && trackSelected.kind === 'station' ? trackSelected : null;
  (showStations ? stations : []).forEach((s, i) => {
    const x = stations.length > 1 ? xAt(i / (stations.length - 1)) : width / 2;
    const isSel = selStation && (s.code === selStation.key || s.name === selStation.name);
    const dot = document.createElement('div');
    dot.className = 'line-dot ' + (isSel ? 'line-station-selected'
      : s.cancelled ? 'line-station-passed' : s.passed ? 'line-station-passed'
      : s.is_next ? 'line-station-next' : 'line-station-future');
    dot.style.left = x + 'px';
    dot.style.top = '60px';
    dot.title = s.name + ' — scheduled ' + s.scheduled + ', expected ' + s.expected;
    dot.addEventListener('click', () => showStationDetails(r.country, s));
    inner.appendChild(dot);
    const label = document.createElement('div');
    label.className = 'line-label';
    label.style.left = x + 'px';
    // Alternate labels between two rows so long names do not overlap,
    // and clamp the first/last labels inside the container so the
    // end labels (e.g. Bognor Regis) are not clipped at the edge.
    label.style.top = (i % 2 === 0 ? 76 : 102) + 'px';
    label.style.transform = i === 0 ? 'none' : i === stations.length - 1 ? 'translateX(-100%)' : 'translateX(-50%)';
    label.style.textAlign = i === 0 ? 'left' : i === stations.length - 1 ? 'right' : 'center';
    label.textContent = s.name + ' ' + s.scheduled;
    inner.appendChild(label);
  });
  const trains = [{kind: 'tracked', route: r, label: trackLabel(r.country, r.service_id)}]
    .concat(((showOthers ? (others || []) : []).filter(o => o.position).map(o => ({kind: 'other', route: o, label: o.label}))));
  // Trains at (nearly) the same progress would sit on top of each
  // other — offset them vertically so each stays clickable.
  const groups = {};
  trains.forEach((t, i) => {
    const key = Math.round((t.route.position.progress || 0) * 50);
    (groups[key] = groups[key] || []).push(i);
  });
  let spread = false;
  const dy = trains.map(() => 0);
  Object.values(groups).forEach(idx => {
    if (idx.length < 2) return;
    spread = true;
    idx.forEach((trainIdx, k) => { dy[trainIdx] = (k - (idx.length - 1) / 2) * 18; });
  });
  document.getElementById('trackSpreadNote').style.display = spread ? 'block' : 'none';
  const selTrain = trackSelected && trackSelected.kind === 'train' ? trackSelected.serviceId : null;
  trains.forEach((t, i) => {
    const progress = t.route.position.progress || 0;
    const isTracked = t.kind === 'tracked';
    const isPreview = !isTracked && selTrain === t.route.service_id;
    const dot = document.createElement('div');
    dot.className = 'line-dot ' + (isTracked ? 'line-train-tracked' : isPreview ? 'line-train-selected' : 'line-train');
    dot.style.left = xAt(progress) + 'px';
    dot.style.top = (60 + dy[i]) + 'px';
    dot.title = t.label + ' → ' + t.route.destination;
    dot.addEventListener('click', () => showTrainDetails(r.country, t.route.service_id, t.label));
    inner.appendChild(dot);
    const label = document.createElement('div');
    label.className = 'line-train-label';
    label.style.left = xAt(progress) + 'px';
    label.style.top = (60 + dy[i] - 26) + 'px';
    // Clamp the label inside the container at the ends of the line.
    label.style.transform = progress <= 0.01 ? 'none' : progress >= 0.99 ? 'translateX(-100%)' : 'translateX(-50%)';
    label.style.textAlign = progress <= 0.01 ? 'left' : progress >= 0.99 ? 'right' : 'center';
    label.textContent = t.label;
    inner.appendChild(label);
  });
}
// ---------------------------------------------------------- detail panels
function trackDetailsBox() {
  const d = document.getElementById('trackDetails');
  d.style.display = 'block';
  return d;
}
function serviceDetailsPath(country, serviceId) {
  return country === 'uk'
    ? '/api/service?serviceId=' + encodeURIComponent(serviceId)
    : '/api/europe/service?country=' + country + '&serviceId=' + encodeURIComponent(serviceId);
}
async function showTrainDetails(country, serviceId, label) {
  trackSelected = {kind: 'train', serviceId: serviceId, label: label || serviceId, country: country};
  updateHash();
  const box = trackDetailsBox();
  box.innerHTML = '<p>Loading train details… <button onclick="clearTrackSelection();if(trackData)renderTrackView(trackData.tracked,false,trackData.others||[])">Close</button></p>';
  if (box.scrollIntoView) box.scrollIntoView({behavior: 'smooth', block: 'nearest'});
  // Re-draw with the selected train highlighted — deferred a tick so
  // the click event on the marker fully completes before its layer
  // is destroyed and recreated.
  setTimeout(() => { if (trackData) renderTrackView(trackData.tracked, false, trackData.others || []); }, 0);
  try {
    const d = await api(serviceDetailsPath(country, serviceId));
    const isTracked = trackCurrent && trackCurrent.serviceId === serviceId;
    const next = (trackData && trackData.tracked.service_id === serviceId) ? trackData.tracked.next_stop
      : (trackData && (trackData.others || []).find(o => o.service_id === serviceId) || {}).next_stop;
    box.innerHTML = '<h3>' + (label || serviceId) + ' — ' + d.origin + ' → ' + d.destination + ' (' + d.operator + ')</h3>'
      + '<p>Scheduled ' + d.scheduled + ' · Expected ' + d.expected + ' · Platform ' + (d.platform || '—')
      + (d.cancelled ? ' · <span class="cancelled">Cancelled</span>' : '')
      + (next ? ' · Next stop: <strong>' + next.name + '</strong> ' + next.expected : '') + '</p>'
      + (d.note ? '<p class="banner demo">' + d.note + '</p>' : '')
      + (isTracked ? '<p><strong>This is the train you are tracking.</strong></p>'
        : '<p><button onclick="trackTrain(\\'' + country + '\\',\\'' + serviceId + '\\')">Track this train</button></p>')
      + '<table><tr><th>Station</th><th>Scheduled</th><th>Expected</th><th>Platform</th><th>Status</th></tr>'
      + d.calling_points.map(cp => '<tr><td>' + cp.name + ' (' + cp.crs + ')</td><td>' + cp.scheduled
        + '</td><td>' + cp.expected + '</td><td>' + (cp.platform || '—') + '</td><td>'
        + (cp.cancelled ? '<span class="cancelled">Cancelled</span>' : 'On time') + occupancyLabel(cp.occupancy) + '</td></tr>').join('') + '</table>'
      + '<p><button onclick="clearTrackSelection();if(trackData)renderTrackView(trackData.tracked,false,trackData.others||[])">Close</button></p>';
  } catch (e) {
    box.innerHTML = '<p style="color:#c00">Could not load details for this train: ' + e.message + '</p>'
      + '<p><button onclick="clearTrackSelection()">Close</button></p>';
  }
}
function boardRowHtml(country, s, kind) {
  const other = kind === 'arrival' ? s.origin : s.destination;
  const cls = s.cancelled ? 'cancelled' : (s.delay_minutes ? 'late' : 'ontime');
  const status = s.cancelled ? 'Cancelled' : (s.delay_minutes ? s.delay_minutes + ' min late' : 'On time');
  // Belgium only: iRail occupancy, shown only when reported.
  const occ = country === 'be' ? occupancyLabel(s.occupancy) : '';
  return '<tr class="detail-row" onclick="trackTrain(\\'' + country + '\\',\\'' + s.service_id + '\\')">'
    + '<td>' + s.scheduled + '</td><td class="' + cls + '">' + (s.cancelled ? 'Cancelled' : s.expected) + '</td>'
    + '<td>' + other + '</td><td>' + (s.operator || '') + '</td>'
    + '<td>' + (s.platform || '—') + '</td><td class="' + cls + '">' + status + occ + '</td></tr>';
}
async function showStationDetails(country, station, nameArg) {
  // station may be a route station object {name, code} or a bare key
  // string (from a map popup link); nameArg then carries the name.
  const name = typeof station === 'string' ? (nameArg || station) : (station.name || '');
  const key = typeof station === 'string' ? station : stationKeyFor(country, station);
  trackSelected = {kind: 'station', key: key, name: name, country: country};
  trackSearchStation = {country: country, key: key, name: name};
  const searchInput = document.getElementById('trackStationSearch');
  if (searchInput) searchInput.value = name;
  updateHash();
  const box = trackDetailsBox();
  box.innerHTML = '<p>Loading departures and arrivals for ' + name + '…</p>';
  if (box.scrollIntoView) box.scrollIntoView({behavior: 'smooth', block: 'nearest'});
  // Re-draw with the selected station highlighted — deferred a tick
  // so the click event on the dot fully completes before its layer
  // is destroyed and recreated.
  setTimeout(() => { if (trackData) renderTrackView(trackData.tracked, false, trackData.others || []); }, 0);
  const path = kind => country === 'uk'
    ? '/api/' + (kind === 'arrival' ? 'arrivals' : 'departures') + '?station=' + encodeURIComponent(key) + '&rows=10'
    : '/api/europe/' + (kind === 'arrival' ? 'arrivals' : 'departures') + '?country=' + country + '&station=' + encodeURIComponent(key) + '&rows=10';
  let deps = null, arrs = null, depErr = '', arrErr = '';
  try { deps = await api(path('departure')); } catch (e) { depErr = e.message; }
  try { arrs = await api(path('arrival')); } catch (e) { arrErr = e.message; }
  const table = (board, kind) => {
    if (!board) return '<p style="color:#c00">Could not load ' + kind + ': ' + (kind === 'departure' ? depErr : arrErr) + '</p>';
    if (!board.services || !board.services.length) return '<p>No ' + kind + ' right now.</p>';
    return '<table><tr><th>Scheduled</th><th>Expected</th><th>' + (kind === 'arrival' ? 'From' : 'To')
      + '</th><th>Operator</th><th>Platform</th><th>Status</th></tr>'
      + board.services.map(s => boardRowHtml(country, s, kind)).join('') + '</table>';
  };
  // Prefer the board's own station name for the title when it has a
  // real one (UK boards do; Italian boards echo the S-code, so the
  // name the user clicked stays in that case).
  const titleName = (deps && deps.station_name && deps.station_name !== key ? deps.station_name : null)
    || (arrs && arrs.station_name && arrs.station_name !== key ? arrs.station_name : null) || name;
  // If BOTH boards failed, say so plainly and offer a retry — the
  // panel must never sit empty or vanish when the data source is
  // down. (A single failed board already shows its own error above.)
  // The retry button is wired with addEventListener, not an inline
  // onclick, so station names with quotes need no escaping here.
  const bothFailed = !deps && !arrs;
  const retryHtml = bothFailed
    ? '<p style="color:#c00">Could not load departures or arrivals for ' + titleName
      + ' — the data source did not respond. Try again.</p>'
      + '<p><button id="stationRetryBtn">Try again</button></p>'
    : '';
  box.innerHTML = '<h3>' + titleName + ' (' + key + ')</h3>'
    + '<p><small>Click a train to track it on the map.</small></p>'
    + retryHtml
    + '<h4>Departures</h4>' + table(deps, 'departure')
    + '<h4>Arrivals</h4>' + table(arrs, 'arrival')
    + '<p><button onclick="clearTrackSelection();if(trackData)renderTrackView(trackData.tracked,false,trackData.others||[])">Close</button></p>';
  if (bothFailed) {
    document.getElementById('stationRetryBtn').addEventListener('click',
      () => showStationDetails(country, key, name));
  }
}
// ------------------------------------------------------------ shareable URL
// The current view is encoded in the URL hash, e.g.
//   #pane=track&country=it&serviceId=IT:S02593:16016:1796425200000&view=line&station=S02593
//   #pane=live&station=HRH
// Changing it never reloads the page (hash only) and the server
// needs no routing changes. history.replaceState is used, not
// pushState, so auto-refresh and repeated clicks do not spam the
// browser history — copying the URL at any moment gives the view
// on screen. On load, restoreFromHash() below rebuilds that view.
const HASH_PANES = ['live', 'service', 'history', 'it', 'be', 'de', 'track'];
const HASH_COUNTRIES = ['uk', 'it', 'be', 'de'];
let pendingRestore = null;  // {station, preview} applied after a route loads
function updateHash() {
  // Never run before restoreFromHash() has parsed the incoming hash
  // — otherwise a startup loadBoard() would clobber a deep link
  // with the empty default state before restore ever sees it.
  if (!hashReady) return;
  try {
    const p = new URLSearchParams();
    const active = document.querySelector('.pane.active');
    const pane = active ? active.id.replace('pane-', '') : 'live';
    p.set('pane', pane);
    if (pane === 'live') {
      const st = document.getElementById('crs').value.trim().toUpperCase();
      if (st) p.set('station', st);
    } else if (pane === 'it' || pane === 'be' || pane === 'de') {
      const st = document.getElementById(pane + 'Station').value.trim();
      if (st) p.set('station', st);
    } else if (pane === 'track') {
      // Country comes from the tracked train, or from the selected
      // station/train when no train is tracked yet — so a station
      // picked from search is shareable on its own.
      const c = trackCurrent ? trackCurrent.country
        : (trackSelected && trackSelected.country) || '';
      if (c) p.set('country', c);
      if (trackCurrent) {
        p.set('serviceId', trackCurrent.serviceId);
      }
      p.set('view', trackView);
      p.set('others', showOthers ? 'on' : 'off');
      p.set('stations', showStations ? 'on' : 'off');
      if (trackSelected) {
        if (trackSelected.kind === 'station') p.set('station', trackSelected.key);
        if (trackSelected.kind === 'train') p.set('preview', trackSelected.serviceId);
      }
      // A station in context is preserved even when no station panel
      // is open right now: the incoming deep link's station, or a
      // station picked from search / a dot. Without this, a failed
      // route load (which never sets trackSelected) rewrote the hash
      // and silently dropped &station= from the shared link.
      if (!p.has('station') && trackSearchStation && trackSearchStation.key
          && trackSearchStation.country === c) {
        p.set('station', trackSearchStation.key);
      }
    }
    history.replaceState(null, '', '#' + p.toString());
  } catch (e) { /* hash is best-effort; never break the page */ }
}
function restoreFromHash() {
  // Parse the hash captured when the script first ran — NOT the live
  // location.hash, which a startup loadBoard()/updateHash() may
  // already have overwritten with the empty default state.
  let params;
  try { params = new URLSearchParams(initialHashString.replace(/^#/, '')); }
  catch (e) { params = new URLSearchParams(); }
  // Track a train is the only enabled tab for now. A hash asking for
  // a disabled pane (live/service/history/it/be/de) falls back to
  // Track — but any Track parameters in the hash are still honoured.
  // No pane in the hash also means Track, the default view.
  const country = params.get('country');
  const countryOk = country && HASH_COUNTRIES.indexOf(country) >= 0 ? country : null;
  const serviceId = params.get('serviceId');
  const view = params.get('view');
  // Toggles first — updateHash() reads them from here on.
  if (params.get('others') === 'off') { showOthers = false; document.getElementById('showOthersToggle').checked = false; }
  if (params.get('stations') === 'off') { showStations = false; document.getElementById('showStationsToggle').checked = false; }
  if (view === 'line' || view === 'map') trackView = view;
  // State first, THEN any hash write: updateHash() reads trackCurrent
  // and trackView, so they must already hold the restored values
  // before showPane()/setTrackView() call it.
  if (countryOk && serviceId) {
    document.getElementById('trackCountry').value = countryOk;
    document.getElementById('trackServiceId').value = serviceId;
    trackCurrent = {country: countryOk, serviceId: serviceId};
    trackRouteKey = null;
    pendingRestore = {station: params.get('station') || null, preview: params.get('preview') || null};
    // The station from the deep link is in context from the start,
    // so updateHash() keeps &station= in the URL even if the route
    // load fails before the station panel ever opens.
    if (params.get('station')) {
      trackSearchStation = {country: countryOk, key: params.get('station'), name: params.get('station')};
    }
  }
  hashReady = true;
  showPane('track', document.getElementById('tab-track'));
  setTrackView(trackView);
  if (trackCurrent) {
    loadRoute(true);
  } else if (countryOk && params.get('station')) {
    // A station picked from search (no train tracked yet): open its
    // departures and arrivals straight away.
    showStationDetails(countryOk, params.get('station'), params.get('station'));
  } else if (countryOk && params.get('preview')) {
    showTrainDetails(countryOk, params.get('preview'), trackLabel(countryOk, params.get('preview')));
  }
}
document.getElementById('histDate').value = new Date().toISOString().slice(0, 10);
// Restore FIRST: it reads the hash captured at script start, before
// loadBoard()/updateHash() can overwrite it with the default state.
restoreFromHash();
maybeLoadBeDisturbances();
loadStatus(); loadBoard('departure'); loadWatchlist();
refreshTimer = setInterval(() => {
  if (document.getElementById('autoRefresh').checked
      && document.getElementById('pane-live').classList.contains('active')) loadBoard();
  for (const c of ['it', 'be', 'de']) {
    if (document.getElementById(c + 'AutoRefresh').checked
        && document.getElementById('pane-' + c).classList.contains('active')) countryLoadBoard(c);
  }
  if (trackCurrent && document.getElementById('trackAutoRefresh').checked
      && document.getElementById('pane-track').classList.contains('active')) loadRoute(false);
}, 30000);
</script>
</body></html>
"""


@app.get("/", response_class=HTMLResponse)
def dashboard():
    return DASHBOARD_HTML


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="0.0.0.0", port=8000)
