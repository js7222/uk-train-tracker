"""
UK train tracker (FastAPI).

Live and historical UK train data, sourced from National Rail Darwin
via the Rail Data Marketplace (free). Without a DARWIN_API_KEY the
app runs in demo mode with clearly labelled generated data.

  GET  /health                    -> {"ok": true, "service": "uk-train-tracker"}
  GET  /                          -> dashboard (live board / service / history)
         Track tab: explicit Train and Station views sharing a Leaflet
         map or straight-line diagram. Train view shows one train, its
         route and nearby trains; Station view shows routes through a
         station plus filtered departure/arrival boards. One search box
         finds stations or train numbers. Current view is encoded in
         the URL hash
         (#pane=track&mode=train&country=it&serviceId=...&view=line&station=...)
         so a link restores the same view; see README.
  GET  /api/status                -> data source in use + history store state
  GET  /api/stations?q=horsham   -> station search (Huxley CRS + fallback)
  GET  /api/departures?station=HRH&to=VIC&rows=10
  GET  /api/arrivals?station=HRH&rows=10
  GET  /api/service?serviceId=...
  GET  /api/route?country=uk|it|be|de|at|es|fr|ch&serviceId=...
         -> route polyline + live/estimated train position for the map
  GET  /api/nearby?country=uk|it|be|de|at|es|fr|ch&serviceId=...
         -> the tracked route + up to 12 other trains in both
            directions, classified by shared stations, each with
            "match" (same-route/nearby) and "direction" fields
  GET  /api/history?station=HRH&date=YYYY-MM-DD
  GET  /api/stats?station=HRH&days=7
  GET/POST/DELETE /api/watchlist  -> stations polled every 5 minutes

Every board fetch records a snapshot in data/history.jsonl (and in
Upstash Redis when UPSTASH_REDIS_REST_URL/TOKEN are set), so history
accumulates from both manual lookups and the watchlist poller.
"""
from __future__ import annotations

import hashlib
import json
import os
import threading
import time
from datetime import date, datetime
from pathlib import Path
from zoneinfo import ZoneInfo

from fastapi import FastAPI, Query, Request
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from src import darwin, debug_log, europe, geo, history, journey, route
from src import upstash_store
from src.cache import TTLCache
from src.persistent_cache import persister as _cache_persister

ROOT = Path(__file__).resolve().parent
DATA_DIR = ROOT / "data"
STATIC_DIR = ROOT / "static"
WATCHLIST_FILE = DATA_DIR / "watchlist.json"

app = FastAPI(title="uk-train-tracker",
              description="Live and historical UK train tracking (National Rail Darwin)")

# Gzip compresses the dashboard static JS/CSS and board/route
# JSON payloads (~75-85% reduction on mobile).
app.add_middleware(GZipMiddleware, minimum_size=500)
if STATIC_DIR.is_dir():
    app.mount("/static", StaticFiles(directory=str(STATIC_DIR)),
              name="static")


@app.middleware("http")
async def _api_cache_headers(request: Request, call_next):
    response = await call_next(request)
    # Short HTTP caching for the read-only data endpoints, so a
    # page reload or a second tab reuses what the browser already
    # has instead of re-asking Render (which then serves its own
    # stale-while-revalidate cache anyway — see src/cache.py).
    # max-age is deliberately tiny: the page's own caches and
    # 30s refresh keep data honest, payloads carry generated_at,
    # and stale-while-revalidate lets the browser answer instantly
    # while it revalidates behind the scenes. Errors, the
    # watchlist and history are never HTTP-cached.
    path = request.url.path
    if (request.method == "GET" and response.status_code == 200
            and "cache-control" not in response.headers
            and (path.startswith("/api/europe/")
                 or path in ("/api/stations", "/api/departures",
                             "/api/arrivals", "/api/service",
                             "/api/route", "/api/nearby",
                             "/api/station-routes", "/api/network"))):
        response.headers["Cache-Control"] = (
            "public, max-age=10, stale-while-revalidate=120")
    return response

POLL_INTERVAL_SECONDS = 300  # 5 minutes
_lock = threading.Lock()

# Board-level stale-while-revalidate (Lecce intermittent board
# failures, 6 Dec 2026). Upstream payloads are already cached
# in src/europe.py, but keyed by anchor minute — a new minute
# is a cold miss, so a slow/502 upstream surfaced straight to
# the page as "Could not load departures or arrivals" even
# though a good board existed a minute earlier. This cache is
# keyed by station/kind (live boards only; replay anchors
# bypass it): fresh 60s, then stale served instantly for up
# to 15 minutes while one coalesced background refresh runs,
# and a failed refresh never evicts the last good board.
# Empty boards are returned but never cached, so a degraded
# empty result cannot replace a fuller stale one.
_board_cache = TTLCache(max_entries=200)
# Persisted to Upstash (debounced) so a restart serves the last
# boards stale-instantly instead of re-pulling Trenitalia.
_cache_persister.register("boards", _board_cache)
BOARD_CACHE_TTL_SECONDS = 90.0
BOARD_CACHE_STALE_SECONDS = 900.0


def _error_kind(exc: Exception) -> str:
    """Classify a board failure for the page/console: timeout vs
    upstream HTTP vs other, so 'happens a lot' is diagnosable."""
    text = str(exc).lower()
    if "timed out" in text or "timeout" in text:
        return "timeout"
    if "http 5" in text or "502" in text or "503" in text:
        return "upstream"
    return "error"


def _cached_board(key, fetch):
    return _board_cache.get_or_fetch(
        key, BOARD_CACHE_TTL_SECONDS, fetch,
        stale_ttl=BOARD_CACHE_STALE_SECONDS,
        should_cache=lambda b: bool(b and b.get("services")))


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
    # Restore persisted caches (boards/routes/search) from Upstash
    # off the request path, then flush snapshots debounced. No env
    # vars / Upstash down => memory-only, exactly as before.
    _cache_persister.load_all_async()
    _cache_persister.start()
    thread = threading.Thread(target=_poller_loop, daemon=True)
    thread.start()


# -------------------------------------------------------------- endpoints

@app.get("/health")
def health():
    return {"ok": True, "service": "uk-train-tracker"}



@app.get("/api/debug")
def api_debug():
    """Ring-buffer log + cache/upstream/persistence status.
    No secrets: host/path only, scrubbed (src/debug_log.py)."""
    caches = {}
    for name, cache in (("boards", _board_cache),
                        ("europe_upstream", europe._upstream_cache),
                        ("routes", route._response_cache)):
        try:
            caches[name] = cache.stats()
        except Exception:
            caches[name] = {}
    try:
        persistence = {"configured": bool(_cache_persister.configured())}
    except Exception:
        persistence = {"configured": False}
    return debug_log.snapshot(cache_stats=caches,
                              persistence=persistence)

@app.get("/api/status")
def status():
    return {
        "source": "darwin" if darwin.darwin_configured() else "demo",
        "darwin_configured": darwin.darwin_configured(),
        "history_store": "upstash" if upstash_store.configured() else "local file",
        "upstash_configured": upstash_store.configured(),
        "cache_persistence": _cache_persister.configured(),
        "cache_persistence_stats": dict(_cache_persister.stats),
        "history_file": str(history.HISTORY_FILE),
        "watchlist_count": len(_load_watchlist()),
        "note": None if darwin.darwin_configured() else darwin.DEMO_NOTE,
    }


@app.get("/api/stations")
def stations(q: str = Query("", min_length=1)):
    return {"query": q, "stations": darwin.search_stations(q)}


def _parse_at(value: str | None, tz_name: str) -> datetime | None:
    """Parse an ISO anchor time (?at=... — replay clock, or the
    tracked train's departure/arrival in live mode) to an aware
    datetime in the station's timezone. Naive values are read in
    that zone. Returns None when no value is given; raises
    ValueError when the value is not a parseable datetime (the
    caller turns it into a 400)."""
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as exc:
        raise ValueError(f"Bad replay time {value!r} (use ISO format)") from exc
    tz = ZoneInfo(tz_name)
    if dt.tzinfo is None:
        return dt.replace(tzinfo=tz)
    return dt.astimezone(tz)


def _board_response(kind: str, station: str, to: str | None, rows: int,
                    at: str | None = None, recent: int | None = None):
    try:
        when = _parse_at(at, "Europe/London")
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)
    if when is not None and darwin.darwin_configured():
        # Live Darwin has no historical boards: refuse, instead of
        # silently returning a current board as if it were the past.
        return JSONResponse(
            {"error": "Past boards aren't available for live UK data"},
            status_code=501)
    try:
        if when is None:
            board = _cached_board(
                ("uk", station.upper(), kind, to, rows, recent),
                lambda: darwin.get_board(station, to=to, rows=rows,
                                         kind=kind, when=None,
                                         recent_cap=recent))
        else:
            board = darwin.get_board(station, to=to, rows=rows, kind=kind,
                                     when=when, recent_cap=recent)
    except Exception as exc:  # noqa: BLE001
        return JSONResponse({"error": str(exc),
                             "error_kind": _error_kind(exc)},
                            status_code=502)
    history.record_board(board, kind=kind)
    return board


@app.get("/api/departures")
def departures(station: str = Query(..., min_length=3, max_length=3),
               to: str | None = Query(None, min_length=3, max_length=3),
               rows: int = Query(10, ge=1, le=50),
               at: str | None = Query(None),
               recent: int | None = Query(None, ge=0, le=60)):
    # ``recent`` widens the just-departed/arrived side of the
    # board for train-number search; default keeps station
    # boards as they were.
    return _board_response("departure", station, to, rows, at=at,
                           recent=recent)


@app.get("/api/arrivals")
def arrivals(station: str = Query(..., min_length=3, max_length=3),
             rows: int = Query(10, ge=1, le=50),
             at: str | None = Query(None),
             recent: int | None = Query(None, ge=0, le=60)):
    return _board_response("arrival", station, None, rows, at=at,
                           recent=recent)


@app.get("/api/service")
def service(serviceId: str = Query(..., min_length=1),
            at: str | None = Query(None)):
    try:
        when = _parse_at(at, "Europe/London")
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)
    try:
        return darwin.get_service_details(serviceId, when=when)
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


def _europe_board(country: str, station: str, kind: str, rows: int,
                  at: str | None = None, recent: int | None = None):
    try:
        provider = europe.get_provider(country)
        when = _parse_at(at, {"it": "Europe/Rome", "be": "Europe/Brussels",
                              "de": "Europe/Berlin", "at": "Europe/Vienna",
                              "es": "Europe/Madrid", "fr": "Europe/Paris",
                              "ch": "Europe/Zurich"}.get(provider.country, "Europe/Rome"))
        if when is None:
            board = _cached_board(
                (provider.country, station, kind, rows, recent),
                lambda: provider.get_board(station, kind=kind,
                                           rows=rows, when=None,
                                           recent_cap=recent))
        else:
            board = provider.get_board(station, kind=kind, rows=rows,
                                       when=when, recent_cap=recent)
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)
    except Exception as exc:  # noqa: BLE001
        return JSONResponse({"error": str(exc),
                             "error_kind": _error_kind(exc)},
                            status_code=502)
    history.record_board(board, kind=kind)
    return board


@app.get("/api/europe/departures")
def europe_departures(country: str = Query(...),
                      station: str = Query(..., min_length=1, max_length=64),
                      rows: int = Query(10, ge=1, le=50),
                      at: str | None = Query(None),
                      recent: int | None = Query(None, ge=0, le=60)):
    return _europe_board(country, station, "departure", rows, at=at,
                         recent=recent)


@app.get("/api/europe/arrivals")
def europe_arrivals(country: str = Query(...),
                    station: str = Query(..., min_length=1, max_length=64),
                    rows: int = Query(10, ge=1, le=50),
                    at: str | None = Query(None),
                    recent: int | None = Query(None, ge=0, le=60)):
    return _europe_board(country, station, "arrival", rows, at=at,
                         recent=recent)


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
                   serviceId: str = Query(..., min_length=1),
                   at: str | None = Query(None)):
    country = (country or "").strip().lower()
    if country not in ("uk", "it", "be", "de", "at", "es", "fr", "ch"):
        return JSONResponse(
            {"error": f"Unknown country: {country!r} (use uk, it, be, de, at, es, fr or ch)"},
            status_code=400)
    try:
        when = _parse_at(at, {"uk": "Europe/London", "it": "Europe/Rome",
                              "be": "Europe/Brussels", "de": "Europe/Berlin",
                              "at": "Europe/Vienna", "es": "Europe/Madrid",
                              "fr": "Europe/Paris",
                              "ch": "Europe/Zurich"}[country])
        at_ts = int(when.timestamp()) if when is not None else None
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)
    try:
        # Short server-side cache (see src/route.py): a refresh or a
        # retry within ~60s returns the last good route instantly
        # instead of re-doing the upstream fetch. The anchor ``at``
        # is part of the key, so anchored/replay positions are
        # cached per moment, never mixed with live ones.
        return route.cached_route(country, serviceId, at=at_ts)
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)
    except Exception as exc:  # noqa: BLE001 — provider failure / no mappable points
        return JSONResponse({"error": str(exc)}, status_code=502)


@app.get("/api/station-routes")
def station_routes_endpoint(country: str = Query("uk"),
                            ids: str = Query(..., min_length=1,
                                             max_length=2000),
                            at: str | None = Query(None)):
    """Slim routes for a priority-ordered chunk of station-board
    trains (Station-view graph). One request per chunk instead of
    one per train; server fans out through the SWR route cache
    with capped concurrency and caches the assembled chunk, so
    the page draws each chunk as it lands. See
    route.cached_station_routes."""
    country = (country or "").strip().lower()
    if country not in ("uk", "it", "be", "de", "at", "es", "fr", "ch"):
        return JSONResponse(
            {"error": f"Unknown country: {country!r} (use uk, it, be, de, at, es, fr or ch)"},
            status_code=400)
    service_ids = [s.strip() for s in ids.split(",") if s.strip()][:24]
    if not service_ids or any(len(s) > 80 for s in service_ids):
        return JSONResponse({"error": "ids must be 1-24 service ids"},
                            status_code=400)
    try:
        when = _parse_at(at, {"uk": "Europe/London", "it": "Europe/Rome",
                              "be": "Europe/Brussels", "de": "Europe/Berlin",
                              "at": "Europe/Vienna", "es": "Europe/Madrid",
                              "fr": "Europe/Paris",
                              "ch": "Europe/Zurich"}[country])
        at_ts = int(when.timestamp()) if when is not None else None
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)
    return route.cached_station_routes(country, service_ids, at=at_ts)


@app.get("/api/station-dots")
def station_dots_endpoint():
    """Seeded/cached stations as importance-tiered map dots
    (other stations, clickable even when unconnected to the
    route — Ancona from a Venezia->Reggio train). Static-ish:
    short HTTP cache + gzip; the page also session-caches it.
    ``version`` is a hash of the payload: the client revalidates
    its session cache against it, so a deploy that ships new
    seeds (Sutton->London Bridge via Sydenham, 12 Dec 2026)
    cannot leave a tab drawing the old dataset for ever — the
    24h cache + unversioned session cache did exactly that.
    max-age is 300s (was 86400) so a reload revalidates the
    dataset promptly after a deploy."""
    dots = geo.station_dots()
    version = hashlib.sha256(
        json.dumps(dots, sort_keys=True).encode()).hexdigest()[:12]
    return JSONResponse(
        {"stations": dots, "version": version},
        headers={"Cache-Control":
                 "public, max-age=300, stale-while-revalidate=3600"})


@app.get("/api/network")
def network_endpoint(
    south: float = Query(..., ge=-90.0, le=90.0),
    west: float = Query(..., ge=-180.0, le=180.0),
    north: float = Query(..., ge=-90.0, le=90.0),
    east: float = Query(..., ge=-180.0, le=180.0),
    zoom: float = Query(6.0, ge=2.0, le=18.0),
    exclude_country: str | None = Query(None),
    exclude_station: str | None = Query(None),
    at: str | None = Query(None),
):
    """Important stations & routes across the visible map viewport.

    Zoomed out: major hubs and long-distance/intercity corridors.
    Zoomed in: regional/local services too. See
    route.cached_viewport_network — edges are real board
    destinations, never invented geometry."""
    if south > north or west > east:
        return JSONResponse({"error": "Invalid viewport bounds"},
                            status_code=400)
    at_ts = None
    if at:
        try:
            tz_country = (exclude_country or "uk").strip().lower()
            tz_name = {"uk": "Europe/London", "it": "Europe/Rome",
                       "be": "Europe/Brussels", "de": "Europe/Berlin",
                       "at": "Europe/Vienna", "es": "Europe/Madrid",
                       "fr": "Europe/Paris",
                       "ch": "Europe/Zurich"}.get(tz_country, "Europe/London")
            when = _parse_at(at, tz_name)
            at_ts = int(when.timestamp()) if when is not None else None
        except ValueError as exc:
            return JSONResponse({"error": str(exc)}, status_code=400)
    try:
        return route.cached_viewport_network(
            south, west, north, east, zoom=zoom,
            exclude_country=exclude_country,
            exclude_station=exclude_station, at=at_ts)
    except Exception as exc:  # noqa: BLE001
        return JSONResponse(
            {"hubs": [], "routes": [], "error": str(exc)}, status_code=200)


@app.get("/api/nearby")
def nearby_endpoint(country: str = Query("uk"),
                    serviceId: str = Query(..., min_length=1),
                    at: str | None = Query(None)):
    """Tracked route plus up to 5 other trains on a similar route
    (same destination, or a destination on the tracked train's route)
    — one call for the whole Track map. The tracked route failing
    is a 502; other trains failing individually are just skipped,
    so "others" may be empty."""
    country = (country or "").strip().lower()
    if country not in ("uk", "it", "be", "de", "at", "es", "fr", "ch"):
        return JSONResponse(
            {"error": f"Unknown country: {country!r} (use uk, it, be, de, at, es, fr or ch)"},
            status_code=400)
    try:
        when = _parse_at(at, {"uk": "Europe/London", "it": "Europe/Rome",
                              "be": "Europe/Brussels", "de": "Europe/Berlin",
                              "at": "Europe/Vienna", "es": "Europe/Madrid",
                              "fr": "Europe/Paris",
                              "ch": "Europe/Zurich"}[country])
        at_ts = int(when.timestamp()) if when is not None else None
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)
    try:
        # Short server-side cache (see src/route.py): a refresh or a
        # retry within ~90s returns the last good nearby list
        # instantly instead of re-doing the whole upstream fan-out.
        # The anchor ``at`` is part of the key.
        return route.cached_nearby(country, serviceId, at=at_ts)
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)
    except Exception as exc:  # noqa: BLE001 — provider failure / no mappable points
        return JSONResponse({"error": str(exc)}, status_code=502)


@app.get("/api/train-search")
def train_search_endpoint(q: str = Query(..., min_length=1, max_length=24),
                          country: str = Query(...),
                          station: str | None = Query(None, min_length=3,
                                                      max_length=3)):
    """Direct train-number lookup for ONE country — no station
    board, no station search. The page fires these in parallel
    per country and renders matches as they land, so "RJ 84"
    with no station selected never checks a station (James,
    6 Dec 2026). Providers without a direct lookup return [].
    UK takes an 8-digit Darwin RID ("11587640", James 12 Dec
    2026); ``station`` is only a lookup hint — the board the
    user is looking at, fetched when the RID is not already in
    memory — never a filter on the result."""
    country = (country or "").strip().lower()
    if country == "uk":
        try:
            trains = darwin.search_train(
                q, station=(station or "").strip().upper() or None)
        except Exception:  # noqa: BLE001 — one country failing is fine
            trains = []
        return {"country": country, "trains": trains[:10]}
    if country not in ("it", "at", "be", "fr", "es"):
        return {"country": country, "trains": []}
    try:
        provider = europe.get_provider(country)
        search = getattr(provider, "search_train", None)
        trains = search(q) if search else []
    except Exception:  # noqa: BLE001 — one country failing is fine
        trains = []
    return {"country": country, "trains": trains[:10]}


@app.get("/api/journey")
def journey_endpoint(from_country: str = Query(...),
                     from_id: str = Query(..., min_length=1, max_length=64),
                     to_country: str = Query(...),
                     to_id: str = Query(..., min_length=1, max_length=64),
                     when: str | None = Query(None),
                     from_name: str | None = Query(None, max_length=120),
                     to_name: str | None = Query(None, max_length=120)):
    """Journey planner: from/to stations -> trains, times,
    platforms, direct or with changes (see src/journey.py).
    The Journey UI was removed 6 Dec 2026 (James: restyle the
    existing search instead); the endpoint is retained dormant
    in case it returns."""
    tz_name = journey.TIMEZONES.get((from_country or "").strip().lower(),
                                    "Europe/London")
    try:
        anchor = _parse_at(when, tz_name)
        return journey.plan(from_country, from_id, to_country, to_id,
                            when=anchor, from_name=from_name,
                            to_name=to_name)
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)
    except Exception as exc:  # noqa: BLE001 — provider failure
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



def _load_dashboard_html() -> str:
    """Load the frontend shell from static/dashboard.html and stamp
    asset cache-busters from static/dashboard.{css,js}."""
    html_tpl = (STATIC_DIR / "dashboard.html").read_text(encoding="utf-8")
    digest = hashlib.sha256()
    for name in ("dashboard.css", "dashboard.js"):
        asset = STATIC_DIR / name
        if asset.is_file():
            digest.update(asset.read_bytes())
    return html_tpl.replace("__ASSET_V__", digest.hexdigest()[:10])


@app.get("/", response_class=HTMLResponse)
def dashboard():
    # No-cache on the HTML shell so Render deploys pick up new
    # versioned ?v= asset URLs immediately without stale mobile caches.
    return HTMLResponse(_load_dashboard_html(), headers={
        "Cache-Control": "no-cache, must-revalidate"})


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="0.0.0.0", port=8000)
