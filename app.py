"""
UK train tracker (FastAPI).

Live and historical UK train data, sourced from National Rail Darwin
via the Rail Data Marketplace (free). Without a DARWIN_API_KEY the
app runs in demo mode with clearly labelled generated data.

  GET  /health                    -> {"ok": true, "service": "uk-train-tracker"}
  GET  /                          -> dashboard (live board / service / history)
  GET  /api/status                -> data source in use + history store state
  GET  /api/stations?q=horsham   -> station search (Huxley CRS + fallback)
  GET  /api/departures?station=HRH&to=VIC&rows=10
  GET  /api/arrivals?station=HRH&rows=10
  GET  /api/service?serviceId=...
  GET  /api/route?country=uk|it|be|de&serviceId=...
         -> route polyline + live/estimated train position for the map
  GET  /api/nearby?country=uk|it|be|de&serviceId=...
         -> the tracked route + up to 5 other trains on a similar route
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


@app.get("/api/route")
def route_endpoint(country: str = Query("uk"),
                   serviceId: str = Query(..., min_length=1)):
    country = (country or "").strip().lower()
    if country not in ("uk", "it", "be", "de"):
        return JSONResponse(
            {"error": f"Unknown country: {country!r} (use uk, it, be or de)"},
            status_code=400)
    try:
        return route.build_route(country, serviceId)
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
        return route.build_nearby(country, serviceId)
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
body{font-family:system-ui,sans-serif;max-width:900px;margin:2em auto;padding:0 1em}
table{border-collapse:collapse;width:100%}td,th{border:1px solid #ccc;padding:6px 10px;text-align:left}
th{background:#f0f0f0}
.banner{padding:10px;border-radius:6px;margin:1em 0;font-weight:bold}
.banner.demo{background:#fff3cd;border:1px solid #e6c200}
.banner.live{background:#d4edda;border:1px solid #28a745}
.pane{display:none}.pane.active{display:block}
button.tab{padding:8px 16px;margin-right:4px;cursor:pointer;border:1px solid #888;border-radius:6px 6px 0 0;background:#eee}
button.tab.active{background:#fff;font-weight:bold;border-bottom-color:#fff}
.cancelled{color:#c00;font-weight:bold}.late{color:#b60}.ontime{color:#080}
input,select{padding:6px;margin:2px}button{padding:6px 12px;cursor:pointer}
#searchResults div{padding:4px;cursor:pointer}#searchResults div:hover{background:#eef}
small{color:#555}
</style></head><body>
<h1>UK Train Tracker</h1>
<div id="banner" class="banner demo">Checking data source…</div>
<div>
<button class="tab active" id="tab-live" onclick="showPane('live',this)">Live board</button>
<button class="tab" id="tab-service" onclick="showPane('service',this)">Service details</button>
<button class="tab" id="tab-history" onclick="showPane('history',this)">History &amp; stats</button>
<button class="tab" id="tab-it" onclick="showPane('it',this)">Italy</button>
<button class="tab" id="tab-be" onclick="showPane('be',this)">Belgium</button>
<button class="tab" id="tab-de" onclick="showPane('de',this)">Germany</button>
<button class="tab" id="tab-track" onclick="showPane('track',this)">Track a train</button>
</div>

<div id="pane-live" class="pane active">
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

<div id="pane-track" class="pane">
<h2>Track a train</h2>
<p>Pick a train — from any board (use the <strong>Track</strong> link next to a service) or paste a service ID — and watch it move along its route on the map. Other trains on the same route are shown too, and they all move; click one on the map (or in the list below) to track it instead. The map refreshes while this pane is open.</p>
<p><label>Country: <select id="trackCountry">
<option value="uk">UK</option>
<option value="it">Italy</option>
<option value="be">Belgium</option>
<option value="de">Germany</option>
</select></label>
<label>Service ID: <input id="trackServiceId" size="40" placeholder="e.g. DEMO-HRH-2030-0"></label>
<button onclick="startTracking()">Track</button>
<button onclick="stopTracking()">Stop</button>
<label><input type="checkbox" id="trackAutoRefresh" checked> Auto-refresh every 30s</label></p>
<div id="trackInfo"><p>No train selected yet.</p></div>
<div id="trackMap"></div>
<div id="trackFallback" class="track-fallback" style="display:none"></div>
<div id="trackNearby"><h3>Other trains on this route</h3><div id="nearbyList"><p>No train selected yet.</p></div></div>
<p><small>Position accuracy: <strong>Belgium</strong> — live position reported by iRail. <strong>UK, Italy, Germany</strong> — estimated from the timetable between stops (Darwin / ViaggiaTreno do not report a live location); the map says so on each train. Germany's upstream is flaky and may return a 502 instead of a route.</small></p>
</div>

<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
<script>
let currentKind = 'departure';
let refreshTimer = null;

async function api(path) {
  const r = await fetch(path);
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
  return j;
}
function showPane(name, btn) {
  document.querySelectorAll('.pane').forEach(p => p.classList.remove('active'));
  document.querySelectorAll('button.tab').forEach(b => b.classList.remove('active'));
  document.getElementById('pane-' + name).classList.add('active');
  btn.classList.add('active');
  if (name === 'track' && typeof trackMap !== 'undefined' && trackMap) {
    // Leaflet needs a size recalculation after being hidden.
    setTimeout(() => trackMap.invalidateSize(), 50);
  }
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
let trackRouteKey = null;  // route key the map is currently fitted to

function startTracking() {
  const country = document.getElementById('trackCountry').value;
  const serviceId = document.getElementById('trackServiceId').value.trim();
  if (!serviceId) { document.getElementById('trackInfo').innerHTML = '<p>Enter a service ID.</p>'; return; }
  trackCurrent = {country: country, serviceId: serviceId};
  trackRouteKey = null;
  loadRoute(true);
}
function stopTracking() {
  trackCurrent = null;
  document.getElementById('trackInfo').innerHTML = '<p>Tracking stopped.</p>';
  renderNearbyList([]);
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
    + ' · ' + status + next + '</div>';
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
async function loadRoute(fit) {
  if (!trackCurrent) return;
  const info = document.getElementById('trackInfo');
  try {
    // One call returns the tracked route plus the other trains on
    // this route, so the whole map refreshes together every 30s.
    const data = await api('/api/nearby?country=' + trackCurrent.country
      + '&serviceId=' + encodeURIComponent(trackCurrent.serviceId));
    const r = data.tracked;
    const others = data.others || [];
    const pos = r.position;
    const between = pos.between ? ('between ' + pos.between[0] + ' and ' + pos.between[1]) : '';
    const at = pos.at_station ? ('at ' + pos.at_station) : between;
    info.innerHTML = '<h3>' + r.origin + ' → ' + r.destination + ' (' + r.operator + ')</h3>'
      + '<p><strong>Train is ' + at + '</strong> · Status: ' + r.status
      + (r.delay_minutes === null ? '' : ' · ' + (r.delay_minutes > 0 ? r.delay_minutes + ' min late' : 'On time'))
      + (r.next_stop ? ' · Next stop: <strong>' + r.next_stop.name + '</strong> ' + r.next_stop.expected : ' · No further stops')
      + '</p><p><small>' + r.note + ' Last updated: ' + r.generated_at
      + (r.unmapped_stops ? ' · ' + r.unmapped_stops + ' stop(s) could not be placed on the map.' : '') + '</small></p>';
    renderNearbyList(others);
    renderTrackMap(r, fit, others);
  } catch (e) {
    info.innerHTML = '<p style="color:#c00">Error loading route: ' + e.message + '</p>';
    renderNearbyList([]);
  }
}
function renderTrackFallback(r) {
  const fb = document.getElementById('trackFallback');
  fb.style.display = 'block';
  fb.innerHTML = '<p><strong>Map unavailable</strong> — the Leaflet map library did not load. Calling points:</p><ol>'
    + r.stations.map(s => '<li>' + s.name + ' — scheduled ' + s.scheduled + ', expected ' + s.expected
      + (s.passed ? ' (passed)' : s.is_next ? ' (next)' : '') + '</li>').join('') + '</ol>';
}
function renderTrackMap(r, fit, others) {
  const fb = document.getElementById('trackFallback');
  if (typeof L === 'undefined') { renderTrackFallback(r); return; }
  fb.style.display = 'none';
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
  r.stations.forEach(s => {
    const color = s.cancelled ? '#c00' : s.passed ? '#28a745' : s.is_next ? '#e67e22' : '#999';
    L.circleMarker([s.lat, s.lon], {radius: 6, color: color, fillColor: color, fillOpacity: 0.9})
      .bindPopup('<strong>' + s.name + '</strong><br>Scheduled ' + s.scheduled
        + ' · Expected ' + s.expected + (s.platform ? '<br>Platform ' + s.platform : ''))
      .addTo(trackLayerGroup);
  });
  const pos = r.position;
  const popup = '<strong>' + r.origin + ' → ' + r.destination + '</strong><br>'
    + (pos.at_station ? 'At ' + pos.at_station : pos.between ? 'Between ' + pos.between[0] + ' and ' + pos.between[1] : '')
    + (r.next_stop ? '<br>Next stop: ' + r.next_stop.name + ' ' + r.next_stop.expected : '')
    + (r.delay_minutes === null ? '' : '<br>' + (r.delay_minutes > 0 ? r.delay_minutes + ' min late' : 'On time'));
  L.circleMarker([pos.lat, pos.lon], {radius: 11, color: '#fff', weight: 2, fillColor: '#2563eb', fillOpacity: 1})
    .bindPopup(popup).addTo(trackLayerGroup);
  // Other trains on a similar route: smaller orange markers, each
  // clickable to make it the tracked train. They move too, because
  // loadRoute re-fetches /api/nearby on every refresh.
  (others || []).forEach(o => {
    if (!o.position) return;
    const op = o.position;
    const otherPopup = '<strong>' + o.label + ' → ' + o.destination + '</strong><br>'
      + (op.at_station ? 'At ' + op.at_station : op.between ? 'Between ' + op.between[0] + ' and ' + op.between[1] : '')
      + (o.next_stop ? '<br>Next stop: ' + o.next_stop.name + ' ' + o.next_stop.expected : '')
      + (o.delay_minutes === null ? '' : '<br>' + (o.delay_minutes > 0 ? o.delay_minutes + ' min late' : 'On time'))
      + '<br><a href="#" onclick="trackTrain(\\'' + trackCurrent.country + '\\',\\'' + o.service_id + '\\');return false">Track this train</a>';
    L.circleMarker([op.lat, op.lon], {radius: 7, color: '#fff', weight: 2, fillColor: '#e67e22', fillOpacity: 1})
      .bindTooltip(o.label + ' → ' + o.destination)
      .bindPopup(otherPopup)
      .on('click', () => trackTrain(trackCurrent.country, o.service_id))
      .addTo(trackLayerGroup);
  });
  const key = r.country + ':' + r.service_id;
  if (fit || trackRouteKey !== key) {
    trackRouteKey = key;
    trackMap.fitBounds(L.latLngBounds(poly.map(p => L.latLng(p[0], p[1]))).pad(0.15));
  }
}
document.getElementById('histDate').value = new Date().toISOString().slice(0, 10);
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
