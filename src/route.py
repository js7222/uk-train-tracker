"""One normalised route model for the live train-tracking map.

``build_route(country, service_id)`` fetches a service's calling
points (UK Darwin via ``src/darwin.py``, Europe via ``src/europe.py``),
geocodes every point (``src/geo.py``), and works out where the train
is right now:

  * Belgium iRail reports a live position (``vehicleinfo`` lat/lon)
    — that is used as-is, source ``"live"``.
  * Otherwise the position is estimated from the timetable: at a
    station if the train is due there within 2 minutes, otherwise
    interpolated in time between the last departed stop and the
    next stop, source ``"estimated"``. Darwin / ViaggiaTreno /
    db.transport.rest do not report a live location, and the response
    says so honestly in ``note``.

No coordinates are ever invented: points that cannot be geocoded
stay in ``stations`` (the stops list must show every calling
point — James, 6 Dec 2026: Treviso/Mestre missing from a
Conegliano->Venezia list) with ``lat``/``lon`` None and
``mapped`` False; they are dropped only from the polyline/map
and counted in ``unmapped_stops``. If no point can be placed at
all, ``RuntimeError`` is raised.
"""
from __future__ import annotations

import math
import re
import threading
import time
import unicodedata
from concurrent.futures import ThreadPoolExecutor, wait
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from src import darwin, europe
from src.cache import TTLCache
from src.persistent_cache import register_cache as _register_persistent
from src.geo import geocode_station, station_dots

COUNTRIES = {"uk", "it", "be", "de", "at", "es", "fr", "ch"}
TZ = {
    "uk": ZoneInfo("Europe/London"),
    "it": ZoneInfo("Europe/Rome"),
    "be": ZoneInfo("Europe/Brussels"),
    "de": ZoneInfo("Europe/Berlin"),
    "at": ZoneInfo("Europe/Vienna"),
    "es": ZoneInfo("Europe/Madrid"),
    "fr": ZoneInfo("Europe/Paris"),
    "ch": ZoneInfo("Europe/Zurich"),
}
AT_STATION_WINDOW = 120  # seconds either side of a point's expected time
MAX_OTHERS = 16  # LOD superset cap on other trains in /api/nearby;
# the client draws 8 at the default zoom tier and reveals the
# rest (relevance-ranked) as the user zooms in — no refetch
# Nearby selection reserves room for trains coming the other way:
# aim for 2-3 reverse-direction neighbours when they exist around
# the anchor, without letting them (or same-direction trains) take
# every slot. Candidates are routed in parallel from a bounded
# pool — serial routing burned the whole budget on busy corridors
# (8506 Napoli -> Bolzano returned one neighbour in 24s live).
MAX_REVERSE_OTHERS = 4
# Route only pre-selected finalists, all in ONE parallel wave.
# Live corridor evidence (8506, 6 Dec 2026): boards took ~2s but
# candidate detail calls took several seconds each, so a pool of
# 15 through 5 workers needed multiple waves and the 20s budget
# expired with only the first — reverse-heavy, because the pool
# was hint-sorted — wave routed: 2 others, both reverse, in
# 19.7s. Finalists are quota'd by hint direction (reverse 4 /
# same 6 / other 4, capped at 14; "other" is mostly partial-
# corridor same-direction trains whose destination is off the
# tracked route) and submitted interleaved, so even the first
# completions contain a direction mix. 10 workers is a wider
# burst than 5, but total detail calls drop from 15-25 to 14 (LOD superset)
# (backups only on shortfall), identical calls coalesce, routes
# cache for 60s and the nearby result for 90s — so the burst
# happens at most once per train per cache window, not per
# refresh. Waiting is adaptive: stop once enough eligible trains
# in both directions have landed (see _route_wave), otherwise
# keep waiting to the hard budget; abandoned calls still finish
# into the route cache for the next build.
NEARBY_CANDIDATES_TO_ROUTE = 16
NEARBY_ROUTE_WORKERS = 12
NEARBY_BOARD_WORKERS = 7
# Soft deadline for a cold build: with >=6 eligible others in
# both directions by then, return rather than wait for stragglers.
NEARBY_SOFT_DEADLINE_SECONDS = 6.0
# Wall-clock budget for the whole /api/nearby fan-out (tracked route
# plus boards plus routing each other train). Live, one slow upstream
# (ViaggiaTreno from Render) used to blow the response past 100s,
# which stalled the entire Track flow; the fan-out now stops starting
# new upstream work once the budget is nearly spent and returns what
# it has. The client loads nearby in the background anyway, so a
# short list beats a timed-out one.
NEARBY_BUDGET_SECONDS = 9.5
# Stop starting new upstream work with less than this left.
NEARBY_MIN_REMAINING = 3.0
# ... and routing one more train needs a little more headroom, since
# a single route build is itself an upstream fetch.
NEARBY_ROUTE_MIN_REMAINING = 5.0

# Short in-memory cache for the two expensive endpoints. The Track
# pane refreshes /api/route every 30s and /api/nearby whenever it
# succeeds, and every one of those calls re-does the full upstream
# fan-out (ViaggiaTreno boards + a route build per train) from
# Render's single IP — under the page's concurrent load that fan-out
# slows down and starts failing, so the browser's retries each pay
# the full ~22s+ again and the section never resolves. Caching
# successes only (never errors) means a retry or a refresh returns
# instantly instead of re-hammering the upstream. Positions are
# timetable-estimated (or iRail live, which moves slowly), and
# stops are static while delays move slowly, so a 60s-old route /
# 90s-old nearby list is still fresh enough for the map — and the
# payload's generated_at says honestly when it was built.
# Concurrent identical requests coalesce into one build (see
# src/cache.py), and keys use the CANONICAL service identity, so
# the board spelling of an Italy id (midnight timestamp) and a
# deep-link spelling (departure moment) hit the same entry.
#
# The anchor ``at`` is part of the cache key: nearby/branch calls
# for a train that has not departed yet are anchored to its
# departure time (a stable scheduled timestamp), so refreshes hit
# the same entry instead of re-fanning-out every 30s. A cached
# anchored response is correct by construction — its positions
# were computed as of that anchor. (Replay ``at`` values vary as
# the user seeks; entries are capped and pruned, and a repeated
# seek to the same moment hits.)
ROUTE_CACHE_TTL_SECONDS = 90.0
NEARBY_CACHE_TTL_SECONDS = 120.0
_response_cache = TTLCache(max_entries=300)
_register_persistent("route-response", _response_cache)
# Global cap on concurrent upstream route builds. The station
# graph wants ~18 routes at once and nearby up to 10; firing all
# of them at ViaggiaTreno from Render's single IP is what made
# each build slow (and risks the rate limit). Six at a time,
# coalesced by the cache above, is the measured sweet spot;
# queued builds still land in priority order because callers
# submit their most-wanted routes first.
_ROUTE_BUILD_SEMAPHORE = threading.BoundedSemaphore(6)


def _build_route_capped(country: str, service_id: str,
                        at: int | None = None) -> dict:
    with _ROUTE_BUILD_SEMAPHORE:
        return build_route(country, service_id, at=at)


def cached_route(country: str, service_id: str, at: int | None = None) -> dict:
    """build_route with a ~90s success cache, keyed by the
    canonical service identity and the anchor ``at``. Concurrent
    identical requests share one build."""
    key = ("route", country,
           europe.canonical_service_key(country, service_id), at)
    # Long stale window (15min): a refresh almost always hits
    # SWR and returns instantly while rebuilding behind, even
    # if the page was idle — hard expiry was what made a 30s
    # refresh wait on ViaggiaTreno + the build semaphore queue
    # and hit the client's 25s timeout (9584, 6 Dec 2026).
    return _response_cache.get_or_fetch(
        key, ROUTE_CACHE_TTL_SECONDS,
        lambda: _build_route_capped(country, service_id, at=at),
        stale_ttl=900.0)


def cached_nearby(country: str, service_id: str, at: int | None = None) -> dict:
    """build_nearby with a ~120s success cache, keyed by the
    canonical service identity and the anchor ``at``. Failures are
    never cached — a raised exception propagates and the caller
    returns its 502."""
    key = ("nearby", country,
           europe.canonical_service_key(country, service_id), at)
    # Never cache an empty OR THIN others list (unless boards
    # are legitimately unavailable, which carries a note): a
    # budget-starved fan-out returning others=0 was SWR-cached
    # and kept serving empty (8419, 6 Dec 2026), and a degraded
    # others=1 (9584 Reggio->Torino at Roma, only a Fiumicino
    # local) was cached and served in 0.65s with no trains at
    # either end of a busy corridor. Thin is returned once,
    # next call retries; a degraded background refresh keeps
    # the fuller stale entry instead of replacing it.
    # Fast-first: the synchronous build is hard-capped ~10s and
    # may return a partial (board-filled) list; a background
    # build with a longer budget then enriches the cache with
    # fully routed summaries, and the client revalidates.
    def fetch():
        result = build_nearby(country, service_id, at=at)
        if result.get("partial") or len(result.get("others") or []) < 4:
            _enrich_nearby_bg(key, country, service_id, at,
                              len(result.get("others") or []))
        return result

    return _response_cache.get_or_fetch(
        key, NEARBY_CACHE_TTL_SECONDS, fetch,
        stale_ttl=900.0,
        should_cache=lambda v: bool(v.get("note")
                                    or (not v.get("partial")
                                        and len(v.get("others") or []) >= 4)))


_nearby_enriching: set = set()
_nearby_enrich_lock = threading.Lock()


def _enrich_nearby_bg(key, country, service_id, at, have: int) -> None:
    with _nearby_enrich_lock:
        if key in _nearby_enriching:
            return
        _nearby_enriching.add(key)

    def run():
        try:
            result = build_nearby(country, service_id, at=at,
                                  budget_cap=25.0)
            others = result.get("others") or []
            if len(others) >= 4 and not result.get("partial"):
                _response_cache.put(key, NEARBY_CACHE_TTL_SECONDS,
                                    result, stale_ttl=900.0)
            elif len(others) > have:
                # Fuller partial still beats thin; client
                # revalidation will pick it up, next build retries.
                _response_cache.put(key, 20.0, result, stale_ttl=120.0)
        except Exception:  # noqa: BLE001 — enrichment is best-effort
            pass
        finally:
            with _nearby_enrich_lock:
                _nearby_enriching.discard(key)

    threading.Thread(target=run, daemon=True,
                     name="nearby-enrich").start()


# ------------------------------------------------- viewport network
# GET /api/network: the zoomed-out map overlay — important
# stations + real corridor edges across the visible viewport,
# filtered by zoom level (zoomed out: major hubs and
# intercity corridors; zoomed in: regional/local too).
# Edges are REAL board destinations, never invented geometry:
# for up to 5 coded major hubs in view, one departures board
# each (parallel, 6s bound, best-effort — a failed board just
# drops that hub's edges), and a destination becomes an edge
# only when it resolves to a seeded dot. Edge geometry is the
# hub->destination straight segment: this is a network
# overview, not a routed line — the routed geometry replaces
# it the moment a train/station is selected. Cached 90s
# (stale 15min) per rounded viewport+zoom, so panning does
# not re-fan-out upstream on every move.
NETWORK_CACHE_TTL_SECONDS = 90.0
_NETWORK_BOARD_HUBS = 8  # one board per country (it/at/be/ch/de/es/fr)
# plus one spare: the old 5 starved Italy in a wide viewport
# (round-robin pass 1 filled all 5 slots with AT/BE/CH/DE/ES).
_NETWORK_BOARD_TIMEOUT = 6.0


def _network_max_imp(zoom: float) -> int:
    if zoom <= 5:
        return 1
    if zoom <= 6:
        return 2
    if zoom <= 7:
        return 3
    if zoom <= 8:
        return 4
    return 5


def _viewport_network(south: float, west: float, north: float,
                      east: float, zoom: float,
                      exclude_country: str | None = None,
                      exclude_station: str | None = None,
                      at: int | None = None) -> dict:
    dots = station_dots()
    max_imp = _network_max_imp(zoom)
    excl = _norm_name(exclude_station or "") if exclude_station else ""
    hubs = [d for d in dots
            if d.get("imp", 5) <= max_imp
            and south <= d["lat"] <= north and west <= d["lon"] <= east
            and not (exclude_country and d["country"] == exclude_country
                     and excl and _norm_name(d["name"]) == excl)]
    # Fair-share hub cap: sorting by (imp, country, name) then
    # taking 40 starved whole countries in a wide viewport (live
    # 12 Dec 2026: 43 AT/BE/CH/DE/ES/FR imp-1 hubs filled the
    # cap and no Italian hub appeared at all at zoom 5).
    # Round-robin by country instead, imp-first within each.
    _by_country: dict[str, list[dict]] = {}
    for _d in sorted(hubs, key=lambda d: (d.get("imp", 5), d["name"])):
        _by_country.setdefault(_d["country"], []).append(_d)
    hubs = []
    while len(hubs) < 40 and any(_by_country.values()):
        for _c in sorted(_by_country):
            if _by_country[_c]:
                hubs.append(_by_country[_c].pop(0))
                if len(hubs) >= 40:
                    break
    by_name: dict[tuple[str, str], dict] = {}
    for d in dots:
        by_name.setdefault((d["country"], _norm_name(d["name"])), d)
        by_name.setdefault(("", _norm_name(d["name"])), d)
    routes: list[dict] = []
    network_trains: list[dict] = []
    partial = False
    # Round-robin per country (max 2 each): the old "first 5
    # sorted by (imp, country, name)" always picked AT/CH hubs
    # in a wide viewport (country sorts alphabetically) and
    # Italian hubs never got a board fan-out — live 12 Dec 2026
    # a Europe-wide /api/network returned 12 trains, all AT/CH.
    # Two passes (one hub per country, then a second each):
    # a plain max-2 scan still starves the 4th country when
    # the 5 slots fill with 2+2+1.
    _board_candidates = [h for h in hubs
                         if h.get("imp", 5) <= 2 and h.get("code")
                         and h["country"] != "uk"]
    board_hubs: list[dict] = []
    _per_country: dict[str, int] = {}
    for _max_per in (1, 2):
        for _h in _board_candidates:
            if len(board_hubs) >= _NETWORK_BOARD_HUBS:
                break
            if _per_country.get(_h["country"], 0) >= _max_per:
                continue
            _per_country[_h["country"]] = \
                _per_country.get(_h["country"], 0) + 1
            board_hubs.append(_h)
        if len(board_hubs) >= _NETWORK_BOARD_HUBS:
            break
    if board_hubs and at is None and zoom <= 7:
        counts: dict[tuple[str, str], dict] = {}

        def one(hub: dict):
            try:
                provider = europe.get_provider(hub["country"])
                board = provider.get_board(hub["code"], kind="departure",
                                           rows=10, when=None)
                return hub, board
            except Exception:  # noqa: BLE001 — hub drops its edges
                return hub, None

        pool = ThreadPoolExecutor(max_workers=len(board_hubs))
        futs = {pool.submit(one, h): h for h in board_hubs}
        done, _pending = wait(futs, timeout=_NETWORK_BOARD_TIMEOUT)
        for fut in done:
            hub, board = fut.result()
            if not board:
                partial = True
                continue
            for svc in (board.get("services") or []):
                dest = by_name.get(
                    (hub["country"], _norm_name(svc.get("destination") or "")))
                if not dest:
                    continue
                # Edge counts as a corridor only if the far end is
                # in/near the viewport (expanded 1 degree).
                if not (south - 1 <= dest["lat"] <= north + 1
                        and west - 1 <= dest["lon"] <= east + 1):
                    continue
                # Network train (James, 12 Dec 2026): zoomed-out
                # trains on IMPORTANT routes elsewhere in the
                # viewport, not only through the hub — long-distance
                # services (IC+ category) from other hubs. Position
                # is estimated along the hub->destination edge at a
                # nominal 100km/h from the scheduled departure
                # (same honest estimate as board-spine trains),
                # flagged estimated:true; the routed line replaces
                # it on selection.
                bonus = _category_bonus(svc.get("uid"))
                dist_km = math.hypot(
                    (dest["lat"] - hub["lat"]) * 110.57,
                    (dest["lon"] - hub["lon"]) * 111.32
                    * math.cos(hub["lat"] * math.pi / 180))
                # Long-distance = IC+ category OR a far destination
                # (>=120km): ViaggiaTreno uids are bare numbers
                # ("9613"), so _category_bonus is 0 for every
                # Italian service — Frecciarossa Roma->Milano
                # included — and no Italian network train ever
                # qualified (live 12 Dec 2026). Distance is
                # geography, not a category guess: Roma->Frascati
                # (20km) stays local, Roma->Napoli (190km) counts.
                if bonus >= 10.0 or dist_km >= 120.0:
                    tz = TZ.get(hub["country"], ZoneInfo("UTC"))
                    now_dt = datetime.now(tz)
                    dep_ts = _hhmm_to_ts(
                        svc.get("expected") or svc.get("scheduled") or "",
                        tz, now_dt)
                    dur_s = max(600.0, dist_km / 100.0 * 3600.0)
                    prog = 0.0
                    if dep_ts is not None:
                        prog = min(0.95, max(0.0, (int(now_dt.timestamp())
                                                    - dep_ts) / dur_s))
                    network_trains.append({
                        "label": svc.get("uid") or "",
                        "service_id": svc.get("service_id") or "",
                        "operator": svc.get("operator") or "",
                        "origin": hub["name"], "country": hub["country"],
                        "destination": dest["name"],
                        "from_lat": hub["lat"], "from_lon": hub["lon"],
                        "to_lat": dest["lat"], "to_lon": dest["lon"],
                        "scheduled": svc.get("scheduled") or "",
                        "delay_minutes": svc.get("delay_minutes") or 0,
                        "lat": round(hub["lat"] + (dest["lat"] - hub["lat"])
                                     * prog, 5),
                        "lon": round(hub["lon"] + (dest["lon"] - hub["lon"])
                                     * prog, 5),
                        "progress": round(prog, 3),
                        "estimated": True,
                        "category_bonus": bonus,
                        "dist_km": round(dist_km, 1),
                    })
                key = (hub["name"], dest["name"])
                entry = counts.get(key)
                if entry is None:
                    entry = counts[key] = {
                        "from": {"name": hub["name"], "country": hub["country"],
                                 "lat": hub["lat"], "lon": hub["lon"]},
                        "to": {"name": dest["name"], "country": dest["country"],
                               "lat": dest["lat"], "lon": dest["lon"]},
                        "trains": 0, "sample": svc.get("uid") or "",
                    }
                entry["trains"] += 1
        pool.shutdown(wait=False)
        routes = sorted(counts.values(), key=lambda r: -r["trains"])[:60]
        # Relevance-ranked, deduped network trains: long-distance
        # first (category, then distance — the Italian qualifier),
        # then earliest departure. Per-country cap 4 so one
        # country's boards cannot crowd the others out again.
        seen_ids: set[str] = set()
        ranked_trains = []
        per_country_trains: dict[str, int] = {}
        for t in sorted(network_trains,
                        key=lambda t: (-t["category_bonus"],
                                       -t.get("dist_km", 0.0), t["label"])):
            key_id = t["service_id"] or (t["country"] + ":" + t["label"]
                                         + ":" + t["origin"])
            if key_id in seen_ids:
                continue
            if per_country_trains.get(t["country"], 0) >= 4:
                continue
            per_country_trains[t["country"]] = \
                per_country_trains.get(t["country"], 0) + 1
            seen_ids.add(key_id)
            ranked_trains.append(t)
        network_trains = ranked_trains[:12]
    return {"hubs": [{"name": h["name"], "country": h["country"],
                      "lat": h["lat"], "lon": h["lon"],
                      "code": h.get("code") or "", "imp": h.get("imp", 5)}
                     for h in hubs],
            "routes": routes, "trains": network_trains,
            "zoom": zoom, "partial": partial,
            "generated_at": datetime.now(
                ZoneInfo("UTC")).isoformat()}


def cached_viewport_network(south: float, west: float, north: float,
                            east: float, zoom: float = 6.0,
                            exclude_country: str | None = None,
                            exclude_station: str | None = None,
                            at: int | None = None) -> dict:
    """cached _viewport_network: 90s success cache per rounded
    viewport+zoom (stale 15min). Empty hub lists are never
    cached — a viewport with no seeded hubs retries next time."""
    key = ("network", round(float(south), 2), round(float(west), 2),
           round(float(north), 2), round(float(east), 2),
           round(float(zoom), 1), exclude_country, exclude_station, at)
    return _response_cache.get_or_fetch(
        key, NETWORK_CACHE_TTL_SECONDS,
        lambda: _viewport_network(south, west, north, east, zoom,
                                  exclude_country, exclude_station, at),
        stale_ttl=900.0,
        should_cache=lambda v: bool(v.get("hubs")))


# ------------------------------------------------- station graph batch
# Station view needs the routes of up to 18 board trains + 8
# representative routes. Fetching them one HTTP request each and
# waiting for ALL of them before drawing anything is why
# "Drawing the routes…" sat there (James, 6 Dec 2026). The page
# now asks for priority-ordered chunks of a few ids at a time
# (default-tier trains first, zoom superset behind), draws each
# chunk as it lands, and this endpoint fans the chunk out
# server-side through the same SWR route cache (concurrency
# capped above), returning SLIM routes: station points only, no
# dense polyline, only the fields the graph + click hint read.
# The assembled chunk payload is itself SWR-cached per
# ids+anchor, so a revisit/refresh/hover-prefetch is instant and
# refreshes behind the scenes. Replay anchors are part of the
# key — a live graph can never be served for a replay moment.
_SLIM_ROUTE_KEYS = (
    "country", "service_id", "uid", "operator", "origin",
    "destination", "scheduled", "expected", "delay_minutes",
    "cancelled", "status", "generated_at", "as_of_ts",
    "unmapped_stops", "position", "next_stop")
_SLIM_STATION_KEYS = (
    "name", "code", "country", "lat", "lon", "mapped",
    "scheduled", "expected", "scheduled_ts", "expected_ts",
    "platform", "cancelled", "passed", "is_next")


def slim_route(route: dict) -> dict:
    """Graph-sized route: calling points + position, geometry
    simplified to the mapped station points themselves."""
    out = {k: route.get(k) for k in _SLIM_ROUTE_KEYS}
    stations = [{k: s.get(k) for k in _SLIM_STATION_KEYS}
                for s in route.get("stations") or []]
    out["stations"] = stations
    out["polyline"] = [[s["lat"], s["lon"]] for s in stations
                       if s.get("mapped") and s.get("lat") is not None
                       and s.get("lon") is not None]
    out["_slim"] = True
    return out


def _country_from_service_id(service_id: str, fallback: str) -> str:
    for prefix, country in (("IT:", "it"), ("BE:", "be"),
                            ("BE.", "be"), ("DE:", "de"),
                            ("AT:", "at"), ("ES:", "es"),
                            ("FR:", "fr"), ("CH:", "ch")):
        if service_id.startswith(prefix):
            return country
    return fallback


def cached_station_routes(country: str, service_ids: list[str],
                          at: int | None = None) -> dict:
    """Slim routes for a chunk of board trains, by requested id.

    Individual failures are None (that train just doesn't draw);
    the chunk as a whole only fails on bad input, handled by the
    endpoint. Order of ``service_ids`` is priority order and part
    of the cache key, matching how the page chunks its waves.
    """
    ids = list(dict.fromkeys(service_ids))[:24]
    key = ("station-routes", country,
           tuple(europe.canonical_service_key(
               _country_from_service_id(sid, country), sid)
               for sid in ids),
           at)

    def build() -> dict:
        def one(sid: str):
            try:
                return slim_route(cached_route(
                    _country_from_service_id(sid, country), sid, at=at))
            except Exception:  # noqa: BLE001 — train just doesn't draw
                return None

        # Per-route cap: one slow upstream route must not block
        # the chunk (Roma graph ~62s to first routes live).
        # Pending routes return None for now; their background
        # fetch still warms the route cache for the refresh.
        pool = ThreadPoolExecutor(max_workers=min(6, len(ids) or 1))
        futures = {pool.submit(one, sid): sid for sid in ids}
        done, _pending = wait(futures, timeout=6.0)
        routes = []
        for sid in ids:
            fut = next(f for f, s in futures.items() if s == sid)
            routes.append(fut.result() if fut in done else None)
        pool.shutdown(wait=False)
        return {"routes": dict(zip(ids, routes)),
                "generated_at": datetime.now(
                    TZ.get(country, ZoneInfo("UTC"))).isoformat()}

    # Longer SWR for graph chunks: stale graph instantly,
    # refresh behind (positions a few minutes old at worst).
    return _response_cache.get_or_fetch(
        key, 180.0, build, stale_ttl=900.0)


def _norm_name(name: str) -> str:
    """Lowercase, strip accents/punctuation, collapse spaces — for
    comparing station names across providers (e.g. "GALLARATE" vs
    "Gallarate", "Brussels-South/Brussels-Midi" vs "Brussels-South")."""
    text = unicodedata.normalize("NFKD", name or "")
    text = "".join(c for c in text if not unicodedata.combining(c))
    text = text.lower()
    text = re.sub(r"[^a-z0-9]+", " ", text)
    return re.sub(r"\s+", " ", text).strip()


_CLOCK_RE = re.compile(r"^\d{1,2}:\d{2}$")


def _expected_clock(expected, scheduled) -> str:
    """An expected TIME, always: providers variously report the
    words "On time" / "Delayed" in their expected field, and the
    page renders "Departs <station> <expected>" — which read
    "Departs Venezia S.lucia On time · On time" live. A non-clock
    expected falls back to the scheduled time; lateness itself is
    carried by delay_minutes/status, never by this string."""
    expected = str(expected or "")
    if _CLOCK_RE.match(expected):
        return expected
    scheduled = str(scheduled or "")
    return scheduled if _CLOCK_RE.match(scheduled) else expected


def _service_key(country: str, service_id) -> str:
    """Canonical identity of a service, for dedupe, cache keys and
    keeping the tracked train out of its own nearby list. See
    europe.canonical_service_key for why Italy ids need this."""
    return europe.canonical_service_key(country, service_id)


def _hhmm_to_ts(hhmm: str, tz: ZoneInfo, now: datetime) -> int | None:
    """Convert a "HH:MM" time to unix seconds, assuming today, with
    midnight rollover: if the time is more than 12h from now, shift
    it by a day so late-night / early-morning services line up."""
    if not hhmm or ":" not in str(hhmm):
        return None
    try:
        hour, minute = (int(p) for p in str(hhmm).split(":")[:2])
    except ValueError:
        return None
    candidate = now.replace(hour=hour, minute=minute, second=0, microsecond=0)
    if candidate > now + timedelta(hours=12):
        candidate -= timedelta(days=1)
    elif candidate < now - timedelta(hours=12):
        candidate += timedelta(days=1)
    return int(candidate.timestamp())


def _ts(value) -> int | None:
    """Normalise a timestamp to unix seconds (int), or None."""
    if value is None:
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _point_times(point: dict, tz: ZoneInfo, now: datetime) -> tuple[int | None, int | None]:
    """(scheduled_ts, expected_ts) for one calling point, using the
    provider-supplied timestamps when present, else the "HH:MM"
    strings with today's date."""
    scheduled = _ts(point.get("scheduled_ts"))
    expected = _ts(point.get("expected_ts"))
    if scheduled is None:
        scheduled = _hhmm_to_ts(point.get("scheduled") or "", tz, now)
    if expected is None:
        expected = _hhmm_to_ts(point.get("expected") or "", tz, now)
        if expected is None:
            expected = scheduled
    return scheduled, expected


def _delay_for(point: dict, scheduled: int | None, expected: int | None) -> int | None:
    delay = point.get("delay_minutes")
    if isinstance(delay, (int, float)):
        return int(delay)
    if scheduled is not None and expected is not None:
        return round((expected - scheduled) / 60)
    return None


def _progress_along_polyline(lat: float, lon: float,
                             polyline: list[list[float]]) -> float:
    """Fraction (0..1) along the polyline nearest to (lat, lon),
    by projecting onto each segment."""
    if len(polyline) < 2:
        return 0.0
    # Segment lengths in (approx) degrees; fine for short routes.
    lengths = []
    total = 0.0
    for a, b in zip(polyline, polyline[1:]):
        seg = math.hypot(b[0] - a[0], b[1] - a[1])
        lengths.append(seg)
        total += seg
    if total == 0:
        return 0.0
    best_dist, best_progress = float("inf"), 0.0
    walked = 0.0
    for (a, b), seg in zip(zip(polyline, polyline[1:]), lengths):
        dx, dy = b[0] - a[0], b[1] - a[1]
        denom = dx * dx + dy * dy
        t = 0.0 if denom == 0 else max(0.0, min(1.0, ((lat - a[0]) * dx + (lon - a[1]) * dy) / denom))
        px, py = a[0] + t * dx, a[1] + t * dy
        dist = math.hypot(lat - px, lon - py)
        if dist < best_dist:
            best_dist = dist
            best_progress = (walked + t * seg) / total
        walked += seg
    return best_progress


# ------------------------------------------------- cross-border stitching
# ViaggiaTreno truncates international trains at the border (RJ/EC 84
# Venezia -> München appears as Venezia -> BRENNERO; Nightjets from
# Venezia do not appear at all), while ÖBB Scotty carries the full
# journey including the Italian leg (verified live 6 Dec 2026:
# RJ 84 Venezia S. Lucia -> München Hbf 18 stops, NJ 40236
# Venezia -> Wien Hbf 16 stops). Stitching merges the two legs by
# train number + date into one journey: ViaggiaTreno times/delays
# win where both providers report a stop (its realtime is richer
# Italian-side), Scotty supplies the rest. Failure at any step
# leaves the single-provider route untouched, with an honest note
# when a border truncation is detected but could not be stitched.
_BORDER_AT_EXTID = {
    # normalised name -> Scotty extId (board id; journey stops may
    # carry the neighbouring administration's id for the same place)
    "brennero": "8398301", "brenner": "8398301",
    "brennero brenner": "8398301", "tarvisio boscoverde": "8303915",
    "villach hbf": "8100147", "villach": "8100147",
}
_BORDER_CH_ID = {
    # ViaggiaTreno truncates ECs at the Swiss border; Swiss data
    # starts at Como/Domodossola. Ids verified live 6 Dec 2026
    # (transport.opendata.ch): Chiasso 8505307, Domodossola
    # 8301003 (Italian UIC in Swiss data).
    "chiasso": "8505307",
    "domodossola": "8301003",
}
# French border endpoints a ViaggiaTreno TGV leg may end at;
# resolved to SNCF UIC ids through France station search.
_BORDER_FR_NAMES = {"modane", "bardonecchia", "ventimiglia",
                    "vintimille", "menton"}
_IT_ORIGIN_SCODES = {
    # Only codes verified against live data; anything else is
    # resolved through Italy station search at stitch time.
    "venezia s lucia": "S02593", "venezia santa lucia": "S02593",
    "venezia mestre": "S02589",
    "verona porta nuova": "S00616",
}


def _point_country(point: dict, default: str) -> str:
    """Country of one calling point, for per-station boards on a
    merged cross-border route. Provider-supplied country wins;
    else infer from the station code shape."""
    c = str(point.get("country") or "").strip().lower()
    if c in COUNTRIES or c in ("fr", "pt", "ch"):
        return c
    code = str(point.get("crs") or "")
    if re.fullmatch(r"S\d+", code):
        return "it"
    if re.fullmatch(r"8[13]\d{5}", code):
        return "at" if code.startswith("81") else "it"
    if re.fullmatch(r"(11|12|13)\d{5}", code):
        return "at"
    if re.fullmatch(r"87\d{6}", code):
        return "fr"
    if re.fullmatch(r"85\d{6}", code):
        return "ch"
    if re.fullmatch(r"88\d{6}", code):
        return "be"
    if re.fullmatch(r"83\d{6}", code):
        return "it"
    if re.fullmatch(r"71\d{6}", code):
        return "es"
    if re.fullmatch(r"\d{5}", code):
        return "es"
    if re.fullmatch(r"80\d{5}", code):
        return "de"
    return default


def _merge_calling_points(primary: list[dict], extra: list[dict]) -> list[dict]:
    """Merge two providers' calling points for one train. Primary
    (ViaggiaTreno) wins per stop; extra (Scotty) fills the rest.
    Stops match by normalised name; the border stop appears in
    both with different codes (S02031 vs 8300092) and name forms
    (BRENNERO vs Brennero/Brenner), so border aliases fold too."""
    def key(point: dict) -> str:
        name = _norm_name(str(point.get("name") or "").split("/")[0])
        name = re.sub(r"\b(i|ch|a|d|f)$", "", name).strip()
        aliases = {
            "brennero": "brennero", "brenner": "brennero",
            "domodossola": "domodossola",
            "como s giovanni": "como san giovanni",
            "como san giovanni": "como san giovanni",
            "zurich hb": "zurich hb", "zuerich hb": "zurich hb",
            "geneve": "geneve", "genf": "geneve", "geneva": "geneve",
            "bruxelles midi": "bruxelles midi",
            "brussels south": "bruxelles midi",
            "brussel zuid": "bruxelles midi",
            "barcelone sants": "barcelona sants",
            "barcelona sants": "barcelona sants",
            "ventimiglia": "ventimiglia", "vintimille": "ventimiglia",
            "wien hbf": "wien hbf", "vienna hbf": "wien hbf",
            "munchen hbf": "munchen hbf", "munich hbf": "munchen hbf",
            "milano porta garibaldi": "milano porta garibaldi",
            "milan porta garibaldi": "milano porta garibaldi",
        }
        if name in aliases:
            return aliases[name]
        # ViaggiaTreno abbreviates: "Venezia S.lucia" is Scotty's
        # "Venezia Santa Lucia".
        name = re.sub(r"\bs lucia\b", "santa lucia", name)
        name = re.sub(r"\bs maria\b", "santa maria", name)
        return name

    merged: dict[str, dict] = {}
    for point in extra:
        merged[key(point)] = dict(point)
    for point in primary:
        k = key(point)
        existing = merged.get(k)
        if existing is None:
            merged[k] = dict(point)
        else:
            # Keep primary times/delay/platform; fill gaps (coords,
            # country, border flag) from the extra leg.
            combined = {**existing, **point}
            for field in ("lat", "lon", "country", "border", "platform"):
                if combined.get(field) in (None, "", False) \
                        and existing.get(field) not in (None, "", False):
                    combined[field] = existing[field]
            merged[k] = combined
    points = [p for p in merged.values()
              if _ts(p.get("scheduled_ts")) is not None]
    points.sort(key=lambda p: _ts(p.get("scheduled_ts")))
    return points


def _service_number_date(country: str, service_id: str,
                         details: dict) -> tuple[str, str]:
    """(train number, yyyymmdd service date) from a service id,
    falling back to the first calling point / uid digits."""
    parts = str(service_id).split(":")
    number, date = "", ""
    if country == "it" and len(parts) == 4:
        number = parts[2]
        try:
            date = datetime.fromtimestamp(
                int(parts[3]) / 1000, TZ["it"]).strftime("%Y%m%d")
        except (ValueError, OverflowError, OSError):
            pass
    elif country == "at" and len(parts) == 5:
        number, date = parts[1], parts[2]
    elif country == "fr" and len(parts) == 3:
        number, date = parts[1], parts[2]
    elif country == "ch" and len(parts) >= 3:
        date, number = parts[1], parts[2]
    elif country == "be":
        m = re.search(r"(\d{2,6})\s*$", str(details.get("uid") or ""))
        number = m.group(1) if m else ""
    if not number:
        m = re.search(r"(\d{2,6})\s*$", str(details.get("uid") or ""))
        number = m.group(1) if m else ""
    if not date:
        points = details.get("calling_points") or []
        first_ts = _ts(points[0].get("scheduled_ts")) if points else None
        base = datetime.fromtimestamp(first_ts, TZ[country]) \
            if first_ts else datetime.now(TZ[country])
        date = base.strftime("%Y%m%d")
    return number, date


def _merged_details(details: dict, primary: list[dict],
                    extra: list[dict], with_country: str,
                    number: str, note: str,
                    uid: str | None = None) -> dict | None:
    merged = _merge_calling_points(primary, extra)
    if len(merged) < max(len(primary), len(extra)):
        return None
    return {**details,
            "calling_points": merged,
            "origin": merged[0]["name"],
            "destination": merged[-1]["name"],
            "uid": uid or details.get("uid"),
            "stitched": {"with": with_country, "number": number},
            "cross_border_note": note}


def _consistent(primary: list[dict], extra: list[dict]) -> bool:
    """Two legs are the same train only if they share a stop name
    at a close scheduled time (guards against same-number reverse
    workings, e.g. constructing a ViaggiaTreno id from the Italian
    terminus of a Paris->Milano TGV)."""
    def index(points):
        out = {}
        for pt in points:
            name = _norm_name(str(pt.get("name") or "").split("/")[0])
            ts = _ts(pt.get("scheduled_ts"))
            if name and ts:
                out.setdefault(name, []).append(ts)
        return out
    a, b = index(primary), index(extra)
    for name in set(a) & set(b):
        if any(abs(x - y) <= 3 * 3600 for x in a[name] for y in b[name]):
            return True
    return False


def _it_details_for(number: str, date_yyyymmdd: str,
                    origin_name: str) -> dict | None:
    """ViaggiaTreno details by number/date/origin-name, or None.
    Origin resolved via seed codes then Italy search."""
    name = _norm_name(origin_name)
    scode = _IT_ORIGIN_SCODES.get(name)
    if not scode:
        for hit in europe.get_provider("it").search_stations(origin_name):
            if _norm_name(hit["stationName"]) == name:
                scode = hit["stationId"]
                break
    if not scode:
        return None
    try:
        day = datetime.strptime(date_yyyymmdd, "%Y%m%d").replace(
            tzinfo=TZ["it"])
    except ValueError:
        return None
    it_id = f"IT:{scode}:{number}:{int(day.timestamp() * 1000)}"
    try:
        return europe.get_provider("it").get_service_details(it_id)
    except Exception:  # noqa: BLE001 — absent from IT feed
        return None


def _stitch_cross_border(country: str, service_id: str,
                         details: dict) -> dict:
    """Merge neighbouring providers' legs into ``details`` for
    cross-border trains. Best-effort: any failure returns details
    unchanged (plus an honest truncation note where a border
    endpoint is recognised but could not be stitched).

    Verified patterns (6 Dec 2026): IT truncates at Brennero
    (AT leg via Scotty), Chiasso/Domodossola (CH leg via
    opendata.ch, Swiss data starts Como/Domodossola, Milano leg
    only in ViaggiaTreno); Scotty/SNCF/Renfe carry full journeys
    incl. foreign legs, so AT/FR/ES mainly enrich realtime from
    the neighbouring provider; CH enriches its Italian leg from
    ViaggiaTreno and Austrian/French legs via Scotty/SNCF."""
    points = details.get("calling_points") or []
    if not points:
        return details
    try:
        number, date = _service_number_date(country, service_id, details)
        if not number.isdigit():
            return details
        endpoints = [points[0], points[-1]]
        foreign = {c for c in (_point_country(p, country) for p in points)
                   if c != country}

        if country == "it":
            for point in endpoints:
                name = _norm_name(str(point.get("name") or ""))
                sched = _ts(point.get("scheduled_ts"))
                approx = datetime.fromtimestamp(
                    sched, TZ["at"]).strftime("%H%M") if sched else None
                if name in _BORDER_AT_EXTID:
                    other = europe.get_provider("at").find_journey(
                        number, date, _BORDER_AT_EXTID[name],
                        approx_hhmm=approx)
                    if other and other.get("calling_points"):
                        out = _merged_details(
                            details, points, other["calling_points"],
                            "at", number,
                            "Cross-border journey stitched from"
                            " ViaggiaTreno (Italian leg) and ÖBB"
                            " Scotty (Austrian leg).",
                            uid=other.get("uid"))
                        if out:
                            return out
                    return {**details, "cross_border_note":
                        "Continues across the border; the Austrian"
                        " leg could not be loaded."}
                if name in _BORDER_CH_ID:
                    other = europe.get_provider("ch").find_journey(
                        number, date, _BORDER_CH_ID[name],
                        approx_hhmm=approx)
                    if other and other.get("calling_points") \
                            and _consistent(points,
                                            other["calling_points"]):
                        out = _merged_details(
                            details, points, other["calling_points"],
                            "ch", number,
                            "Cross-border journey stitched from"
                            " ViaggiaTreno (Italian leg) and Swiss"
                            " timetable data (opentransportdata.swiss).",
                            uid=other.get("uid"))
                        if out:
                            return out
                    return {**details, "cross_border_note":
                        "Continues into Switzerland; the Swiss"
                        " leg could not be loaded."}
                if name in _BORDER_FR_NAMES:
                    fr = europe.get_provider("fr")
                    station_id = None
                    for hit in fr.search_stations(
                            point.get("name") or ""):
                        if _norm_name(hit["stationName"]) == name:
                            station_id = hit["stationId"]
                            break
                    other = fr.find_journey(
                        number, date, station_id,
                        approx_hhmm=approx) if station_id else None
                    if other and other.get("calling_points") \
                            and _consistent(points,
                                            other["calling_points"]):
                        out = _merged_details(
                            details, points, other["calling_points"],
                            "fr", number,
                            "Cross-border journey stitched from"
                            " ViaggiaTreno (Italian leg) and SNCF"
                            " open data (French leg).",
                            uid=other.get("uid"))
                        if out:
                            return out
                    return {**details, "cross_border_note":
                        "Continues into France; the French"
                        " leg could not be loaded."}
            return details

        if country == "at":
            if "it" in foreign:
                it_details = _it_details_for(
                    number, date, points[0].get("name") or "")
                if it_details and _consistent(
                        it_details.get("calling_points") or [], points):
                    out = _merged_details(
                        details,
                        it_details.get("calling_points") or [], points,
                        "it", number,
                        "Cross-border journey stitched from"
                        " ÖBB Scotty and ViaggiaTreno (Italian leg).")
                    if out:
                        return out
                return {**details, "cross_border_note":
                    "Full cross-border journey from ÖBB Scotty;"
                    " this train does not appear in ViaggiaTreno."}
            if "ch" in foreign:
                ch_point = next(p for p in points
                                if _point_country(p, "at") == "ch")
                other = europe.get_provider("ch").find_journey(
                    number, date, ch_point.get("crs") or "")
                if other and other.get("calling_points") \
                        and _consistent(points, other["calling_points"]):
                    out = _merged_details(
                        details, points, other["calling_points"],
                        "ch", number,
                        "Cross-border journey stitched from ÖBB"
                        " Scotty and Swiss timetable data.")
                    if out:
                        return out
            return details

        if country == "ch":
            if "it" in foreign:
                names = {_norm_name(str(p.get("name") or ""))
                         for p in points}
                # Gotthard/Simplon ECs: Swiss data starts at
                # Como/Domodossola, Italian origin is Milano.
                origin = "Milano Centrale" if names & {
                    "chiasso", "domodossola", "como s giovanni",
                    "como san giovanni"} else points[0].get("name") or ""
                it_details = _it_details_for(number, date, origin)
                if it_details and _consistent(
                        it_details.get("calling_points") or [], points):
                    out = _merged_details(
                        details,
                        it_details.get("calling_points") or [], points,
                        "it", number,
                        "Cross-border journey stitched from Swiss"
                        " timetable data and ViaggiaTreno"
                        " (Italian leg).")
                    if out:
                        return out
                return {**details, "cross_border_note":
                    "Swiss timetable data starts at the border;"
                    " the Italian leg could not be loaded."}
            if "at" in foreign:
                at_point = next(p for p in points
                                if _point_country(p, "ch") == "at")
                other = europe.get_provider("at").find_journey(
                    number, date, at_point.get("crs") or "")
                if other and other.get("calling_points") \
                        and _consistent(points, other["calling_points"]):
                    out = _merged_details(
                        details, points, other["calling_points"],
                        "at", number,
                        "Cross-border journey stitched from Swiss"
                        " timetable data and ÖBB Scotty.")
                    if out:
                        return out
            if "fr" in foreign:
                fr_point = next(p for p in points
                                if _point_country(p, "ch") == "fr")
                other = europe.get_provider("fr").find_journey(
                    number, date, fr_point.get("crs") or "")
                if other and other.get("calling_points") \
                        and _consistent(points, other["calling_points"]):
                    out = _merged_details(
                        details, points, other["calling_points"],
                        "fr", number,
                        "Cross-border journey stitched from Swiss"
                        " timetable data and SNCF open data.")
                    if out:
                        return out
            return details

        if country == "fr":
            if "it" in foreign:
                it_point = next(p for p in reversed(points)
                                if _point_country(p, "fr") == "it")
                it_details = _it_details_for(
                    number, date, it_point.get("name") or "")
                if it_details and _consistent(
                        it_details.get("calling_points") or [], points):
                    out = _merged_details(
                        details,
                        it_details.get("calling_points") or [], points,
                        "it", number,
                        "Cross-border journey stitched from SNCF"
                        " open data and ViaggiaTreno (Italian leg).")
                    if out:
                        return out
            if foreign:
                return {**details, "cross_border_note":
                    "Full cross-border journey from SNCF open data."}
            return details

        if country == "be" and foreign & {"fr"}:
            other = europe.get_provider("fr").find_journey(
                number, date, None)
            if other and other.get("calling_points") \
                    and _consistent(points, other["calling_points"]):
                out = _merged_details(
                    details, points, other["calling_points"],
                    "fr", number,
                    "Cross-border journey stitched from iRail and"
                    " SNCF open data (French leg).",
                    uid=other.get("uid"))
                if out:
                    return out
            return details

        if country == "es" and foreign:
            return {**details, "cross_border_note":
                "Full cross-border journey from Renfe open data."}
    except Exception:  # noqa: BLE001 — stitching must never break a route
        return details
    return details


def build_route(country: str, service_id: str, at: int | None = None) -> dict:
    """Route + position for one service. ``at`` is a unix-seconds
    replay clock: positions, passed/next flags and status are
    computed as of ``at`` instead of now, so a past train can be
    replayed (Italy service ids embed the origin timestamp, so the
    upstream still serves that train). Without ``at`` this is the
    live behaviour, unchanged."""
    country = (country or "").strip().lower()
    if country not in COUNTRIES:
        raise ValueError(
            f"Unknown country: {country!r} (use uk, it, be, de, at, es, fr or ch)")
    tz = TZ[country]
    if at is not None:
        now = datetime.fromtimestamp(at, tz)
        now_ts = int(at)
    else:
        now = datetime.now(tz)
        now_ts = int(time.time())

    when = datetime.fromtimestamp(at, tz) if at is not None else None
    if country == "uk":
        # Replay/anchor: the demo generator anchors its calling
        # points on that date; live Darwin details are current-only.
        details = darwin.get_service_details(service_id, when=when)
    else:
        # ``when`` lets Belgium ask iRail for that date's journey
        # (anchored nearby for a train departing tonight); Italy
        # and Germany ignore it — their ids are already dated.
        details = europe.get_provider(country).get_service_details(
            service_id, when=when)
        if country in ("it", "at", "ch", "fr", "be", "es"):
            details = _stitch_cross_border(country, service_id, details)

    live = details.get("live_position") or {}
    live_lat, live_lon = live.get("lat"), live.get("lon")
    has_live = isinstance(live_lat, (int, float)) and isinstance(live_lon, (int, float))

    points = details.get("calling_points") or []
    stations: list[dict] = []
    unmapped = 0
    # Geocode budget: local seed/cache first for every stop.
    # Network (Nominatim, 1 req/s serial) only for a bounded
    # few stops / seconds — a long Sicily route (IC 1962)
    # otherwise serialises past the client's 25s timeout.
    # Unmapped stops stay in the stops list, honestly unmapped.
    _geo_deadline = time.monotonic() + 4.0
    _geo_network_left = 4
    for point in points:
        lat = point.get("lat")
        lon = point.get("lon")
        if not (isinstance(lat, (int, float)) and isinstance(lon, (int, float))):
            found = geocode_station(
                point.get("name") or "",
                _point_country(point, country),
                code=point.get("crs") or None, network=False)
            if not found and _geo_network_left > 0 \
                    and time.monotonic() < _geo_deadline:
                _geo_network_left -= 1
                found = geocode_station(
                    point.get("name") or "",
                    _point_country(point, country),
                    code=point.get("crs") or None)
            if found:
                lat, lon = found
        mapped = (isinstance(lat, (int, float))
                  and isinstance(lon, (int, float)))
        if not mapped:
            unmapped += 1
        scheduled, expected = _point_times(point, tz, now)
        departed = bool(point.get("departed"))
        arrived = bool(point.get("arrived"))
        if expected is not None and expected <= now_ts - AT_STATION_WINDOW:
            departed = True
            arrived = True
        stations.append({
            "name": point.get("name") or "",
            "code": point.get("crs") or "",
            "country": _point_country(point, country),
            "lat": float(lat) if mapped else None,
            "lon": float(lon) if mapped else None,
            "mapped": mapped,
            "scheduled": point.get("scheduled") or "",
            "expected": _expected_clock(point.get("expected"),
                                        point.get("scheduled")),
            "platform": point.get("platform") or "",
            "cancelled": bool(point.get("cancelled")),
            "passed": departed,
            "is_next": False,
            "_scheduled_ts": scheduled,
            "_expected_ts": expected,
            "_delay": _delay_for(point, scheduled, expected),
            "_departed": departed,
            "_arrived": arrived,
            # Belgium iRail reports how busy the train is per calling
            # point ("low"/"medium"/"high"); the other providers
            # report nothing, so this is None for them.
            "_occupancy": point.get("occupancy"),
        })
    mapped_stations = [s for s in stations if s["mapped"]]
    if not mapped_stations:
        raise RuntimeError(
            "No calling points could be placed on a map for this service "
            f"({len(points)} stops, {unmapped} unmapped) — geocoding failed "
            "for every stop, so there is no route to draw")

    polyline = [[s["lat"], s["lon"]] for s in mapped_stations]
    n = len(stations)

    def _coords(idx: int) -> tuple[float, float]:
        """Coordinates for station ``idx``: its own when mapped,
        else the nearest mapped stop's (an unmapped stop has no
        invented position — the marker sits at the closest known
        point while status/stops still name the real stop)."""
        s = stations[idx]
        if s["mapped"]:
            return s["lat"], s["lon"]
        for dist in range(1, n):
            for j in (idx - dist, idx + dist):
                if 0 <= j < n and stations[j]["mapped"]:
                    return stations[j]["lat"], stations[j]["lon"]
        return mapped_stations[0]["lat"], mapped_stations[0]["lon"]

    # Next stop: first station not yet passed.
    next_idx = next((i for i, s in enumerate(stations) if not s["passed"]), None)
    if next_idx is not None:
        stations[next_idx]["is_next"] = True

    position: dict
    status = "running"
    if has_live:
        progress = _progress_along_polyline(float(live_lat), float(live_lon), polyline)
        position = {
            "lat": float(live_lat), "lon": float(live_lon),
            "source": "live", "between": None, "at_station": None,
            "progress": round(progress, 4),
        }
        live_source = {"be": "iRail", "at": "ÖBB Scotty",
                       "es": "Renfe GPS"}.get(country, "the provider")
        note = f"Live position reported by {live_source}."
    else:
        # At a station? Due within 2 minutes, or arrived but not departed.
        at_idx = None
        for i, s in enumerate(stations):
            exp = s["_expected_ts"]
            if exp is not None and abs(now_ts - exp) <= AT_STATION_WINDOW:
                at_idx = i
                break
            if s["_arrived"] and not s["_departed"]:
                at_idx = i
                break
        if next_idx == 0:
            # Not yet departed — including inside the at-station
            # window around the origin time. An anchored payload
            # built exactly at departure (nearby for a tonight
            # train) used to fall into the at-station branch and
            # report status "running" with "Next stop: <origin>"
            # (James's 17079 screenshot, 6 Dec 2026).
            s = stations[0]
            lat, lon = _coords(0)
            position = {
                "lat": lat, "lon": lon, "source": "station",
                "between": None, "at_station": s["name"],
                "progress": 0.0,
            }
            status = "not yet departed"
        elif at_idx is not None:
            s = stations[at_idx]
            lat, lon = _coords(at_idx)
            position = {
                "lat": lat, "lon": lon, "source": "station",
                "between": None, "at_station": s["name"],
                "progress": round(at_idx / (n - 1), 4) if n > 1 else 1.0,
            }
        elif next_idx is None:
            # All points in the past.
            s = stations[-1]
            lat, lon = _coords(n - 1)
            position = {
                "lat": lat, "lon": lon, "source": "station",
                "between": None, "at_station": s["name"],
                "progress": 1.0,
            }
            status = "arrived"
        else:
            prev, nxt = stations[next_idx - 1], stations[next_idx]
            t0, t1 = prev["_expected_ts"], nxt["_expected_ts"]
            if t0 is not None and t1 is not None and t1 > t0:
                frac = max(0.0, min(1.0, (now_ts - t0) / (t1 - t0)))
            else:
                frac = 0.5
            plat, plon = _coords(next_idx - 1)
            nlat, nlon = _coords(next_idx)
            lat = plat + (nlat - plat) * frac
            lon = plon + (nlon - plon) * frac
            position = {
                "lat": round(lat, 6), "lon": round(lon, 6),
                "source": "estimated", "between": [prev["name"], nxt["name"]],
                "at_station": None,
                "progress": round(((next_idx - 1) + frac) / (n - 1), 4) if n > 1 else 0.0,
            }
        if position["source"] != "live":
            note = ("Position estimated from the timetable between stops — "
                    "no live location is being reported for this train.")
            if position["source"] == "station":
                note = ("Train shown at the station it is due at now; "
                        "position is from the timetable, not a live feed.")

    next_stop = None
    if next_idx is not None:
        s = stations[next_idx]
        next_stop = {"name": s["name"], "scheduled": s["scheduled"],
                     "expected": s["expected"]}

    # Current lateness: the latest point the train has passed (its
    # delay is the train's delay right now), else the next stop's,
    # else the destination's. The destination's delay alone can be
    # 0 for a train that is still 10 minutes late en route.
    delay = None
    passed = [s for s in stations if s["passed"]]
    candidates = list(reversed(passed))
    if next_idx is not None:
        candidates.append(stations[next_idx])
    candidates += list(reversed(stations))
    for s in candidates:
        if s["_delay"] is not None:
            delay = s["_delay"]
            break

    # "occupancy" is only present when the provider reported a real
    # value (Belgium iRail, "low"/"medium"/"high"). Nothing is shown
    # for unknown occupancy — no invented data, and the other
    # countries' responses are unchanged.
    public_stations = []
    for s in stations:
        pub = {
            "name": s["name"], "code": s["code"],
            "country": s.get("country") or country,
            "lat": s["lat"], "lon": s["lon"], "mapped": s["mapped"],
            "scheduled": s["scheduled"], "expected": s["expected"],
            "platform": s["platform"], "cancelled": s["cancelled"],
            "passed": s["passed"], "is_next": s["is_next"],
            # Unix timestamps for client-side replay: the page
            # re-computes positions from these + a replay clock
            # without refetching, so a paused/playing replay moves
            # the train dot purely by moving the clock.
            "scheduled_ts": s["_scheduled_ts"],
            "expected_ts": s["_expected_ts"],
        }
        if s["_occupancy"]:
            pub["occupancy"] = s["_occupancy"]
        public_stations.append(pub)

    if details.get("cross_border_note"):
        note = (note + " " + details["cross_border_note"]).strip()
    # Darwin details rebuilt from the last board row that listed
    # the train (it has dropped off its origin board): the
    # calling points are unchanged, but the delay/expected times
    # are as of that row, not live. Say so — the client shows it
    # next to "Updated" — instead of letting a freshly built
    # payload pose as live data.
    details_stale = bool(details.get("details_stale"))
    if details_stale:
        note = (note + " Live updates unavailable — showing last "
                "reported times.").strip()
    return {
        "source": details.get("source", "darwin" if country == "uk" else country),
        "country": country,
        "service_id": details.get("service_id", service_id),
        "uid": details.get("uid") or "",
        "stitched": details.get("stitched"),
        "operator": details.get("operator", ""),
        "origin": details.get("origin", stations[0]["name"]),
        "destination": details.get("destination", stations[-1]["name"]),
        "scheduled": details.get("scheduled", stations[0]["scheduled"]),
        "expected": _expected_clock(
            details.get("expected", stations[0]["expected"]),
            details.get("scheduled", stations[0]["scheduled"])),
        "delay_minutes": delay,
        "cancelled": bool(details.get("cancelled")),
        "generated_at": now.isoformat(timespec="seconds"),
        "details_stale": details_stale,
        "details_as_of": details.get("details_as_of") or "",
        # The moment this payload describes (anchor for replay /
        # tonight's nearby, else now). The client must never
        # present a future anchor as the live "Updated" time.
        "as_of_ts": now_ts,
        "status": status,
        "position": position,
        "next_stop": next_stop,
        "stations": public_stations,
        "polyline": polyline,
        "unmapped_stops": unmapped,
        "note": note,
    }


def _station_board(country: str, station: dict, kind: str = "departure",
                   when: datetime | None = None) -> dict:
    """Board for one station on the tracked train's route.

    ``station`` is one of the route's station dicts (name + code).
    UK and Germany boards take the station code (CRS / numeric stop
    id), Italy takes the S-code, Belgium takes the station name
    (first half of a "Brussels-South/Brussels-Midi" style name).
    ``when`` anchors the board (replay, or the tracked train's
    departure/arrival in live mode): Italy merges across
    midnight as of that moment, the UK demo board is generated
    around it, Belgium's iRail liveboard takes a date/time for
    future boards; Germany has no anchored boards, so the caller
    skips it instead of showing current data as if it were the
    anchor time."""
    # A merged cross-border route carries per-station countries:
    # boards for its Austrian stations come from Scotty even when
    # the tracked train was opened via Italy (and vice versa).
    country = station.get("country") or country
    if country == "uk":
        return darwin.get_board(station.get("code") or "", rows=20,
                                kind=kind, when=when)
    if country not in ("it", "be", "de", "at", "es", "fr", "ch"):
        raise ValueError(f"No board provider for {country!r}")
    provider = europe.get_provider(country)
    key = station.get("name") or "" if country == "be" else station.get("code") or ""
    if country == "be":
        key = key.split("/")[0].strip()
    return provider.get_board(key, kind=kind, rows=20, when=when)


def _route_label(country: str, service_id: str) -> str:
    """Short display label for a train, e.g. "IC542", "2978"."""
    if country == "uk":
        # Darwin serviceIDs are "11612583THBDGS__" (RID + board
        # station): the RID digits are the closest thing to a
        # train number, and the raw id must never be shown as a
        # label (James, Three Bridges 12 Dec 2026).
        m = re.match(r"(\d+)", service_id or "")
        return m.group(1) if m else service_id
    if country == "be" and service_id.startswith("BE.NMBS."):
        return service_id[len("BE.NMBS."):]
    if country == "it":
        parts = service_id.split(":")
        if len(parts) == 4:
            return parts[2]
    if country == "at":
        parts = service_id.split(":")
        if len(parts) == 5:
            return parts[1]
    if country == "es":
        # ES:<trip_id>; LD trip ids embed the train number first.
        trip = service_id[3:] if service_id.startswith("ES:") else service_id
        match = re.match(r"^(\d{4,5})", trip)
        return match.group(1) if match else trip
    if country == "fr":
        parts = service_id.split(":")
        if len(parts) == 3:
            return parts[1]
    if country == "ch":
        parts = service_id.split(":")
        if len(parts) >= 3:
            return parts[2]
    return service_id


_CROSS_BORDER_CATS = {"RJ", "RJX", "NJ", "EN", "EC", "ICE"}


def _category_bonus(uid) -> float:
    """Long-distance category relevance (RJ/EC/NJ/ICE high, IC
    next) — shared by nearby hint/classify scoring so a Railjet
    on the corridor ranks with Trenitalia long-distance trains,
    never segregated below locals by provider (James, 6 Dec
    2026). Mirrors the client's trainCategoryScore tiers."""
    m = re.match(r"\s*([A-Za-z]+)", str(uid or ""))
    cat = m.group(1).upper() if m else ""
    if cat in _CROSS_BORDER_CATS or cat in ("TGV", "AVE", "FR"):
        return 18.0
    if cat in ("IC", "IR", "ICN", "ECN"):
        return 10.0
    return 0.0


def _route_summary(route: dict, match: str = "same-route",
                   direction: str = "same", shared_stations: int = 0) -> dict:
    """Slimmed route for the other trains on the map: position and
    next stop, but no stations list and no polyline, to keep the
    /api/nearby payload small. ``match`` is "same-route" only when
    the train shares BOTH endpoints with the tracked train (either
    direction — a reverse working is same-route), else "nearby"
    for a partial/proximity train. ``direction`` is relative to
    the tracked train: "same", "reverse" or "other"."""
    return {
        "service_id": route["service_id"],
        "match": match,
        "direction": direction,
        "shared_stations": shared_stations,
        "label": route.get("uid") or _route_label(
            route["country"], route["service_id"]),
        "country": route["country"],
        "operator": route["operator"],
        "origin": route["origin"],
        "destination": route["destination"],
        "scheduled": route["scheduled"],
        "expected": route["expected"],
        "delay_minutes": route["delay_minutes"],
        "cancelled": route["cancelled"],
        "status": route["status"],
        "position": route["position"],
        "next_stop": route["next_stop"],
        "stations_count": len(route["stations"]),
    }


def _station_index_maps(stations: list[dict]) -> tuple[dict, dict]:
    """(code -> index, normalised name -> index) for a route's
    stations, for matching another train's calling points (and
    board destinations/origins) against the tracked route."""
    by_code: dict[str, int] = {}
    by_name: dict[str, int] = {}
    for i, s in enumerate(stations):
        code = str(s.get("code") or "").strip().upper()
        if code and code not in by_code:
            by_code[code] = i
        name = _norm_name(str(s.get("name") or "").split("/")[0])
        if name and name not in by_name:
            by_name[name] = i
    return by_code, by_name


def _endpoint_index(by_code: dict, by_name: dict, code, name) -> int | None:
    code = str(code or "").strip().upper()
    if code and code in by_code:
        return by_code[code]
    return by_name.get(_norm_name(str(name or "").split("/")[0]))


def _classify_other(tracked: dict, other: dict, hint_direction: str,
                    hint_score: float, anchor_ts: int,
                    tracked_idx: float,
                    route_wide: bool = False) -> dict:
    """Classify a routed candidate against the tracked route by
    SHARED STATIONS — not by its destination name. The old
    destination-name gate excluded exactly the trains James
    expects on a corridor: Roma -> Milano shares Roma, Firenze
    and Bologna with Napoli -> Bolzano, but Milano is not a
    calling point of the tracked train, so it was filtered out
    before routing. Direction comes from the order the train
    visits shared stations; "same-route" means it shares both
    endpoints, in either direction."""
    stations = tracked["stations"]
    n = len(stations)
    by_code, by_name = _station_index_maps(stations)
    shared: list[tuple[int, int]] = []  # (other idx, tracked idx)
    seen_main: set[int] = set()
    for oi, s in enumerate(other.get("stations") or []):
        mi = _endpoint_index(by_code, by_name, s.get("code"), s.get("name"))
        if mi is not None and mi not in seen_main:
            shared.append((oi, mi))
            seen_main.add(mi)
    if len(shared) >= 2:
        score_sign = sum(
            (shared[i][1] > shared[i - 1][1]) - (shared[i][1] < shared[i - 1][1])
            for i in range(1, len(shared)))
        direction = "same" if score_sign > 0 else "reverse" if score_sign < 0 \
            else hint_direction
    else:
        direction = hint_direction
    same_route = n >= 2 and 0 in seen_main and (n - 1) in seen_main
    span = (max(seen_main) - min(seen_main)) if len(seen_main) >= 2 else 0

    times = [t for t in (_ts(s.get("expected_ts")) or _ts(s.get("scheduled_ts"))
                         for s in other.get("stations") or []) if t is not None]
    active = bool(times) and min(times) <= anchor_ts <= max(times)
    if active or not times:
        outside_minutes = 0.0
    elif anchor_ts < min(times):
        outside_minutes = (min(times) - anchor_ts) / 60.0
    else:
        outside_minutes = (anchor_ts - max(times)) / 60.0

    # Where the train sits along the TRACKED line (station-index
    # space), interpolated over shared stations — so a reverse
    # train at the far end scores below one about to pass us.
    main_pos = tracked_idx
    if shared:
        other_stations = other.get("stations") or []
        progress = (other.get("position") or {}).get("progress") or 0
        other_pos = progress * max(0, len(other_stations) - 1)
        if other_pos <= shared[0][0]:
            main_pos = float(shared[0][1])
        elif other_pos >= shared[-1][0]:
            main_pos = float(shared[-1][1])
        else:
            for (o0, m0), (o1, m1) in zip(shared, shared[1:]):
                if o0 <= other_pos <= o1:
                    frac = (other_pos - o0) / (o1 - o0) if o1 > o0 else 0
                    main_pos = m0 + (m1 - m0) * frac
                    break

    # Route-wide sampling (long routes): a Roma->Napoli corridor
    # train is exactly what James wants further down the route,
    # so distance from the tracked train barely penalises it;
    # shared stops / same-route / active-now decide.
    proximity_penalty = (min(12.0, abs(main_pos - tracked_idx) * 1.2)
                         if route_wide else
                         min(30.0, abs(main_pos - tracked_idx) * 6))
    score = (len(shared) * 24 + span * 8
             + _category_bonus(other.get("uid"))
             + (36 if same_route else 0)
             + (34 if active else -min(36.0, outside_minutes * 0.45))
             - proximity_penalty
             + hint_score * 0.2)
    if len(shared) == 1:
        score -= 20  # a local touching one station, or a branch join
    elif not shared:
        score -= 70  # proximity only; fills a list, never leads it
    return {
        "direction": direction,
        "match": "same-route" if same_route else "nearby",
        "shared_stations": len(shared),
        "active": active,
        "score": score,
        "main_pos": main_pos,
    }


def build_nearby(country: str, service_id: str, at: int | None = None,
                 budget_cap: float = 10.5) -> dict:
    """The tracked train's full route plus up to ``MAX_OTHERS`` other
    trains, for the Track map. ``at`` is a unix-seconds anchor —
    the replay clock, or in live mode the tracked train's
    departure/arrival time when it is not currently running, so
    nearby trains are the ones around it rather than this
    morning's. Boards are only used where they can be anchored at
    ``at`` (Italy and UK demo past/future; Belgium future only) —
    Germany and live Darwin have no anchored boards, so their
    other-trains list is empty with a note, rather than showing
    current trains as if they ran at the anchor time.

    Exception — live Darwin, not-yet-departed train (12 Dec 2026,
    11597350 Victoria -> Portsmouth Harbour, checked 14:58 before
    its 15:05 departure): the client anchors at the departure
    time, which used to make boards_ok False and return zero
    others with the "can't be shown for that time" note. Live
    Darwin boards are live-only — they cannot be anchored at a
    future time, but they CAN show the trains running NOW. So
    for a future anchor on live UK data the boards (and the
    candidate hints / active checks) are anchored at now
    instead, and the others shown are the ones running now on
    the route. A past anchor (finished train / replay) still
    cannot be served from live boards and keeps the note.

    Selection (rebuilt 6 Dec 2026 after James found one neighbour
    on the Napoli-Roma corridor and arrows pointing one way):
    departure boards at the tracked train's current segment and
    the next two stations, plus arrivals at the segment start
    (the one extra board — it catches reverse trains approaching
    or terminating there; Belgium's raw board carries both kinds,
    so there it is a cache hit). Candidates from those boards are
    taken in BOTH directions; destination/origin names are only a
    prioritisation hint for which candidates to route first.
    A bounded pool is routed in parallel, then classified by
    shared stations with the tracked route (see
    ``_classify_other``) and selected with reserved slots for
    reverse-direction trains. The tracked service itself
    (canonical identity) and cancelled services are excluded.

    Time budget: the whole fan-out is capped at
    ``NEARBY_BUDGET_SECONDS`` wall-clock; boards and candidate
    routes run in parallel inside it, and whatever has completed
    by the deadline is returned — a slow upstream degrades to a
    short list, never a hung response. The tracked route itself
    is built first (through the route cache) and is not subject
    to the budget."""
    country = (country or "").strip().lower()
    started = time.monotonic()
    tz = TZ[country]
    anchor_ts = int(at) if at is not None else int(time.time())
    # Live Darwin boards are live-only: a future anchor (a
    # not-yet-departed tracked train) cannot anchor them, but
    # the trains running NOW are a true answer — so board
    # anchoring (board fetches, candidate hints, active checks)
    # falls back to now. A past anchor still cannot be served.
    now_ts = int(time.time())
    uk_live_future = (country == "uk" and darwin.darwin_configured()
                      and at is not None and at > now_ts + 120)
    board_anchor_ts = now_ts if uk_live_future else anchor_ts
    board_anchor_dt = datetime.fromtimestamp(board_anchor_ts, tz)
    # Which boards can be anchored at ``at`` (see docstring).
    # Austria Scotty boards work past and future (realtime retained
    # for past boards); Spain boards are timetable-derived for any
    # anchor in the loaded window — both always anchorable.
    if at is None or country in ("it", "at", "es", "fr", "ch") \
            or (country == "uk" and not darwin.darwin_configured()) \
            or uk_live_future:
        boards_ok = True
    elif country == "be":
        boards_ok = at >= int(time.time()) - 300
    else:
        boards_ok = False

    def _budget_left() -> float:
        return budget_seconds - (time.monotonic() - started)

    # Mutable: the empty-result fallback below may extend it
    # (still inside the client's 45s abort) rather than return
    # others=0 when corridor trains exist.
    budget_seconds = min(NEARBY_BUDGET_SECONDS, budget_cap) \
        if budget_cap <= 10.5 else budget_cap

    # Through the route cache: the page fetches the tracked route
    # and each other train's route (branches) separately, and
    # switching trains re-asks for all of them — sharing the cache
    # means those are hits, not fresh upstream builds, and
    # concurrent identical builds coalesce into one.
    tracked = cached_route(country, service_id, at=at)
    stations = tracked["stations"]
    n = len(stations)
    seen = {_service_key(country, tracked["service_id"]),
            _service_key(country, service_id)}
    board_note = None
    if not boards_ok:
        board_note = ("Other trains can't be shown for that time for "
                      + {"be": "Belgium", "de": "Germany", "uk": "live UK data"}[country]
                      + " — showing this train only.")

    others: list[dict] = []
    if boards_ok and n:
        progress = (tracked.get("position") or {}).get("progress") or 0
        tracked_idx = progress * max(0, n - 1)
        segment_idx = max(0, min(n - 1, int(math.floor(tracked_idx + 1e-9))))
        if tracked.get("status") == "arrived":
            segment_idx = n - 1
        dep_indices: list[int] = []
        for idx in (segment_idx, segment_idx + 1, segment_idx + 2,
                    segment_idx - 1, segment_idx - 2,
                    segment_idx + 3, segment_idx - 3):
            # Boards need a station key (code, or name for
            # Belgium); an unmapped stop without one cannot
            # anchor a board — skip to the next candidate.
            if 0 <= idx < n and idx not in dep_indices and (
                    stations[idx].get("code")
                    or (stations[idx].get("country") or country) == "be"):
                dep_indices.append(idx)
            if len(dep_indices) >= 2:
                break
        if segment_idx not in dep_indices and dep_indices:
            segment_idx = dep_indices[0]
        board_specs = [(idx, "departure") for idx in dep_indices]
        board_specs.append((segment_idx, "arrival"))
        # Route-wide sampling for long routes (8419 Venezia ->
        # Reggio Calabria: every other train was clustered at
        # Venezia because boards were only sampled at the tracked
        # train's current segment). Sample departure boards at
        # ~1/4, 1/2, 3/4 along the route (major stops there),
        # anchored at the same time (replay-safe), boards through
        # the providers' SWR caches, total board fetches capped
        # at 7. Partial corridor trains (Roma->Napoli,
        # Firenze->Bologna) sharing >=2 stops are wanted, not
        # only exact same-route trains. Short routes unchanged.
        times = [t for t in (_ts(s.get("scheduled_ts"))
                             for s in stations) if t is not None]
        duration_h = ((max(times) - min(times)) / 3600.0
                      if len(times) >= 2 else 0)
        lats = [s["lat"] for s in stations if s.get("lat") is not None]
        lons = [s["lon"] for s in stations if s.get("lon") is not None]
        span_deg = max((max(lats) - min(lats)) if lats else 0,
                       (max(lons) - min(lons)) if lons else 0)
        route_wide = n >= 10 or duration_h >= 3 or span_deg >= 3
        sample_indices: list[int] = []
        if route_wide:
            # Five samples, not three: with only 1/4, 1/2, 3/4
            # the stretch far from the tracked train got a
            # single board — on Victoria -> Portsmouth with the
            # tracked train near Horsham, the whole London end
            # (Victoria -> Gatwick, the busiest stretch) had only
            # the thin Horley board, so no Brighton-line train
            # ever reached the candidate pool (James, 12 Dec
            # 2026: "are there no services running between
            # Croydon and Horley?"). 1/8 and 7/8 cover both ends.
            for frac in (0.125, 0.25, 0.5, 0.75, 0.875):
                target = round(frac * (n - 1))
                # Nearest boardable stop to the fraction point.
                # No distance guard vs the tracked segment: the
                # old "within 2 of segment" guard excluded East
                # Croydon (2 stops from Victoria) even though no
                # local board covered it, so the London-end sample
                # landed on thin Purley and no Brighton-line train
                # ever reached the pool (James, 12 Dec 2026).
                # dep_indices/sample_indices dedupe is enough.
                for cand_idx in sorted(
                        range(n), key=lambda i: abs(i - target)):
                    if cand_idx in dep_indices or cand_idx in sample_indices:
                        continue
                    if stations[cand_idx].get("code") or (
                            stations[cand_idx].get("country")
                            or country) == "be":
                        sample_indices.append(cand_idx)
                        break
            board_specs.extend((idx, "departure")
                               for idx in sample_indices)
        candidates_cap = (NEARBY_CANDIDATES_TO_ROUTE + 6 if route_wide
                          else NEARBY_CANDIDATES_TO_ROUTE)

        # Boards in parallel, inside the budget: serial board +
        # serial route builds are what made a corridor take 24s.
        # The board wait is CAPPED so routing always keeps its
        # share: route-wide sampling raised this to 7 boards on
        # 4 workers, and waiting budget-1s for them starved the
        # routing wave entirely — 8419 returned others=0/total=0
        # live (6 Dec 2026) where the pre-sampling build found 8.
        # Local segment boards are submitted first, so they land
        # first; sample boards that miss the cap are abandoned
        # (their fetches still warm the provider caches).
        boards: list[tuple[int, str, dict]] = []
        executor = ThreadPoolExecutor(max_workers=NEARBY_BOARD_WORKERS)
        try:
            futures = {executor.submit(_station_board, country,
                                       stations[idx], kind, board_anchor_dt): (idx, kind)
                       for idx, kind in board_specs}

            def _collect(done_futs) -> None:
                for fut in done_futs:
                    idx, kind = futures[fut]
                    try:
                        board = fut.result()
                    except Exception:  # noqa: BLE001 — one board failing is fine
                        continue
                    if board and board.get("services"):
                        boards.append((idx, kind, board))

            board_wait = max(0.1, min(_budget_left() - 4.5, 3.5))
            done, pending = wait(futures, timeout=board_wait)
            _collect(done)
            if not boards and pending:
                # Fall back to previous (pre-sampling) behaviour:
                # wait longer, but only for the LOCAL segment
                # boards, with an extended budget that still
                # reserves routing time. Sampling failure must
                # never empty the list.
                budget_seconds = min(budget_seconds + 1.0, budget_cap)
                local_pending = [f for f in pending
                                 if futures[f][0] not in sample_indices]
                if local_pending:
                    done, _pending = wait(
                        local_pending,
                        timeout=max(0.1, min(_budget_left() - 4.0, 2.5)))
                    _collect(done)
        finally:
            executor.shutdown(wait=False, cancel_futures=True)
        # Thin-board retry: boards that failed/timed out fast
        # (ViaggiaTreno hiccup) left 9584 with effectively one
        # usable board and others=1 on the Roma corridor, even
        # though Firenze/Bologna/Salerno boards exist. If any
        # board spec is missing, resubmit just those once on an
        # extended budget before candidate selection — sampling
        # failure must degrade to more waiting, not a thin list.
        got_specs = {(idx, kind) for idx, kind, _b in boards}
        missing_specs = [spec for spec in board_specs
                         if spec not in got_specs]
        if missing_specs:
            budget_seconds = min(budget_seconds + 1.0, budget_cap)
            executor = ThreadPoolExecutor(
                max_workers=NEARBY_BOARD_WORKERS)
            try:
                futures = {executor.submit(
                    _station_board, country, stations[idx], kind,
                    board_anchor_dt): (idx, kind) for idx, kind in missing_specs}
                done, _pending = wait(
                    futures,
                    timeout=max(0.1, min(_budget_left() - 4.0, 2.5)))
                for fut in done:
                    idx, kind = futures[fut]
                    try:
                        board = fut.result()
                    except Exception:  # noqa: BLE001
                        continue
                    if board and board.get("services"):
                        boards.append((idx, kind, board))
            finally:
                executor.shutdown(wait=False, cancel_futures=True)

        by_code, by_name = _station_index_maps(stations)
        # Cross-provider self-exclusion: the tracked train opened
        # via Italy (IT:...:84:...) also appears on Austrian boards
        # as AT:84:... — same number + same day means same train.
        def _train_number(c: str, sid: str) -> str | None:
            parts = str(sid).split(":")
            if c == "it" and len(parts) == 4:
                return parts[2]
            if c == "at" and len(parts) == 5:
                return parts[1]
            if c == "fr" and len(parts) == 3:
                return parts[1]
            if c == "ch" and len(parts) >= 3:
                return parts[2]
            return None

        tracked_number = _train_number(country, service_id)
        candidates: dict[str, dict] = {}
        cross_seen: dict[tuple, str] = {}
        for board_idx, kind, board in boards:
            board_country = board.get("country") or country
            for svc in board.get("services") or []:
                sid = svc.get("service_id")
                if not sid or svc.get("cancelled"):
                    continue
                # A merged Italian board carries Scotty AT rows
                # among Trenitalia IT rows: the service's own
                # country (or its id prefix) decides routing,
                # never the board's — otherwise RJ 84 would be
                # routed as an Italian id and dropped.
                svc_country = svc.get("country") or _country_from_service_id(
                    sid, board_country)
                if tracked_number and svc_country in ("it", "at", "fr", "ch") \
                        and country in ("it", "at", "fr", "ch") \
                        and _train_number(svc_country, sid) == tracked_number:
                    continue
                key = _service_key(svc_country, sid)
                if key in seen:
                    continue
                if kind == "departure":
                    endpoint_idx = _endpoint_index(
                        by_code, by_name, svc.get("destination_crs"),
                        svc.get("destination"))
                    delta = None if endpoint_idx is None \
                        else endpoint_idx - board_idx
                else:
                    endpoint_idx = _endpoint_index(
                        by_code, by_name, svc.get("origin_crs"),
                        svc.get("origin"))
                    delta = None if endpoint_idx is None \
                        else board_idx - endpoint_idx
                board_ts = _hhmm_to_ts(svc.get("scheduled") or "", tz, board_anchor_dt)
                hint = 10.0 - (0 if board_idx in sample_indices else
                               min(12.0, abs(board_idx - tracked_idx) * 3))
                if board_ts is not None:
                    hint -= min(30.0, abs(board_ts - board_anchor_ts) / 360.0)
                hint += _category_bonus(svc.get("uid"))
                if delta is None:
                    # Destination/origin off the tracked route: a
                    # possible partial-corridor train (Roma ->
                    # Milano) or a local. Routing decides.
                    hint += 16
                    hint_direction = "other"
                elif delta > 0:
                    hint_direction = "same"
                    hint += 42 + min(18, delta * 4)
                    if endpoint_idx in (0, n - 1):
                        hint += 14
                elif delta < 0:
                    hint_direction = "reverse"
                    hint += 42 + min(18, -delta * 4)
                    if endpoint_idx in (0, n - 1):
                        hint += 14
                else:
                    hint_direction = "other"
                    hint -= 20
                cand = {"svc": svc, "key": key, "hint": hint,
                        "country": svc_country,
                        "hint_direction": hint_direction,
                        "board_idx": board_idx, "board_ts": board_ts,
                        "endpoint_idx": endpoint_idx, "delta": delta,
                        "kind": kind}
                # Same cross-border train from two providers
                # (IT:...:84:... truncated + AT:84:... full):
                # one candidate, the richer Scotty row wins.
                cross_key = None
                if svc_country in ("it", "at") and board_ts is not None:
                    num = _train_number(svc_country, sid)
                    if num:
                        cross_key = (num, board_ts // 600)
                if cross_key and cross_key in cross_seen \
                        and cross_seen[cross_key] != key:
                    old_key = cross_seen[cross_key]
                    old_cand = candidates.get(old_key)
                    if old_cand is not None and not (
                            svc_country == "at"
                            and old_cand["country"] == "it"):
                        continue
                    if old_cand is not None:
                        del candidates[old_key]
                if cross_key:
                    cross_seen[cross_key] = key
                existing = candidates.get(key)
                if existing is None or hint > existing["hint"]:
                    candidates[key] = cand

        # Routing pool: quotas by hint direction so reverse and
        # unknown-destination (partial corridor) candidates are
        # routed even when same-direction hints score higher.
        ranked = sorted(candidates.values(), key=lambda c: -c["hint"])
        pool: list[dict] = []
        pool_keys: set[str] = set()

        def _take(direction: str, cap: int) -> None:
            taken = 0
            for cand in ranked:
                if taken >= cap or len(pool) >= candidates_cap:
                    return
                if cand["hint_direction"] != direction \
                        or cand["key"] in pool_keys:
                    continue
                pool.append(cand)
                pool_keys.add(cand["key"])
                taken += 1

        # Corridor trains whose terminus is off the tracked route
        # (e.g. Victoria -> Brighton on a Victoria -> Portsmouth
        # working) score far below exact same-route trains, so
        # they never reach the pool on hint alone — yet they are
        # the trains actually running on the shared stretch
        # (James, 12 Dec 2026: "are there no services running
        # between Croydon and Horley?"). Reserve one routing
        # slot per board for the best off-route-terminus
        # candidate from that board FIRST, before the sample
        # reserves below fill the pool with same-direction
        # trains (the pool cap used to be reached before this
        # reserve ran at all).
        for board_idx, _kind in board_specs:
            if len(pool) >= candidates_cap:
                break
            for cand in ranked:
                if cand["key"] in pool_keys:
                    continue
                if cand["board_idx"] != board_idx:
                    continue
                if cand["delta"] is not None:
                    continue
                pool.append(cand)
                pool_keys.add(cand["key"])
                break
        # Route-wide: reserve routing slots for the best
        # candidates from each sampled board first, so corridor
        # trains along the whole route are represented instead of
        # the pool filling with origin-cluster trains.
        for sample_idx in sample_indices:
            taken_here = 0
            for cand in ranked:
                if taken_here >= 2 or len(pool) >= candidates_cap:
                    break
                if cand["board_idx"] != sample_idx \
                        or cand["key"] in pool_keys:
                    continue
                pool.append(cand)
                pool_keys.add(cand["key"])
                taken_here += 1
        _take("reverse", MAX_REVERSE_OTHERS)
        _take("same", 6)
        _take("other", 4)
        # Fill remaining finalist slots, but not with a 4th reverse
        # train while alternatives exist: selection caps reverse at
        # 3, so that slot is better spent on a same/other candidate
        # (a spare reverse is only a backup, and backups are the
        # second wave's job).
        for skip_reverse in (True, False):
            for cand in ranked:
                if len(pool) >= candidates_cap:
                    break
                if cand["key"] in pool_keys:
                    continue
                if skip_reverse and cand["hint_direction"] == "reverse" \
                        and sum(1 for c in pool
                                if c["hint_direction"] == "reverse") \
                        >= MAX_REVERSE_OTHERS:
                    continue
                pool.append(cand)
                pool_keys.add(cand["key"])
        remaining = [c for c in ranked if c["key"] not in pool_keys]

        def _interleave(cands: list[dict]) -> list[dict]:
            """Round-robin by hint direction (reverse, other, same)
            so submission order — and therefore the first parallel
            wave and the first completions — always contains a
            direction mix. Hint-sorting the pool is what made the
            first live wave 4-reverse/1-same."""
            groups = {d: [c for c in cands if c["hint_direction"] == d]
                      for d in ("reverse", "other", "same")}
            out: list[dict] = []
            while any(groups.values()):
                for d in ("reverse", "other", "same"):
                    if groups[d]:
                        out.append(groups[d].pop(0))
            return out

        pool = _interleave(pool)

        routed: list[dict] = []
        routed_keys: set[str] = set(seen)
        attempted_keys: set[str] = set()

        def _enough() -> bool:
            """Adaptive stop: enough eligible others, in BOTH
            directions, that waiting for stragglers only trades
            latency for marginal quality. >=7 both-ways stops
            immediately; >=6 both-ways stops at the soft deadline.
            A one-direction set never counts as enough while the
            other direction may still land — ordering/latency must
            not starve a direction."""
            eligible = [r for r in routed if r["shared_stations"] >= 1]
            dirs = {r["direction"] for r in eligible}
            if not ({"same", "reverse"} <= dirs):
                return False
            # Count only what selection can actually take under
            # the direction caps — 4 reverse + 1 same + 1 other
            # is 5 selectable, not 6.
            caps = {"reverse": MAX_REVERSE_OTHERS, "same": 8, "other": 4}
            selectable = sum(
                min(caps[d], sum(1 for r in eligible
                                 if r["direction"] == d))
                for d in caps)
            if route_wide:
                far = [r for r in eligible
                       if abs(r.get("main_pos", tracked_idx)
                              - tracked_idx) > max(2.0, (n - 1) / 4)
                       and r["shared_stations"] >= 2]
                if len(far) < 2:
                    return (time.monotonic() - started
                            >= NEARBY_SOFT_DEADLINE_SECONDS
                            and selectable >= 8)
            if selectable >= 10:
                return True
            return (selectable >= 8
                    and time.monotonic() - started
                    >= NEARBY_SOFT_DEADLINE_SECONDS)

        def _route_wave(wave: list[dict]) -> None:
            if not wave:
                return
            for c in wave:
                attempted_keys.add(c["key"])
            executor = ThreadPoolExecutor(max_workers=NEARBY_ROUTE_WORKERS)
            try:
                futures = {executor.submit(
                    cached_route, c.get("country") or country,
                    c["svc"]["service_id"], at): c
                    for c in wave}
                pending = set(futures)
                while pending:
                    # Poll in short slices so the adaptive stop can
                    # fire as soon as the set is good enough, and
                    # the hard budget still bounds a slow upstream.
                    timeout = min(0.25, max(0.05, _budget_left() - 0.75))
                    done, pending = wait(pending, timeout=timeout)
                    for fut in done:
                        cand = futures[fut]
                        try:
                            other_route = fut.result()
                        except Exception:  # noqa: BLE001 — skip this train
                            continue
                        # The routed train may carry another spelling
                        # of an id already shown (or of the tracked
                        # train): canonical check before it is listed.
                        routed_key = _service_key(
                            cand.get("country") or country,
                            other_route.get("service_id"))
                        if routed_key in routed_keys or other_route.get("cancelled"):
                            continue
                        routed_keys.add(routed_key)
                        cls = _classify_other(
                            tracked, other_route, cand["hint_direction"],
                            cand["hint"], board_anchor_ts, tracked_idx,
                            route_wide=route_wide)
                        routed.append({"cand": cand, "route": other_route, **cls})
                    if _enough() or _budget_left() <= 0.75:
                        break
            finally:
                # Abandoned calls keep running into the route cache
                # (coalesced leaders), warming the next build.
                executor.shutdown(wait=False, cancel_futures=True)

        _route_wave(pool)
        # Second wave when the first yielded too little OR a whole
        # direction is missing while candidates for it were
        # collected but unrouted (failures/slowness must not leave
        # a reverse-only or same-only list). Backups are chosen
        # for the missing direction first, interleaved, bounded.
        eligible = [r for r in routed if r["shared_stations"] >= 1]
        dirs = {r["direction"] for r in eligible}
        missing = [d for d in ("same", "reverse") if d not in dirs]
        if remaining and len(eligible) < 8 \
                and _budget_left() <= 6:
            # Thin/empty because the budget ran out (slow boards
            # or route builds queued behind the global build
            # cap), not because no corridor trains exist: extend
            # rather than return a near-empty list.
            budget_seconds = min(budget_seconds + 1.0, budget_cap)
        if remaining and _budget_left() > 6 and (len(eligible) < 8 or missing):
            backups: list[dict] = []
            # "other" backups can classify as either direction, so
            # they count towards a missing same/reverse alike.
            wanted = set(missing) | {"other"} if missing else \
                {"same", "reverse", "other"}
            for cand in remaining:
                if len(backups) >= 8:
                    break
                if cand["hint_direction"] in wanted:
                    backups.append(cand)
            _route_wave(_interleave(backups))

        # Last-resort fallback: candidates existed but nothing
        # eligible routed (every build timed out / queued behind
        # the global route-build cap / sampling displaced the
        # local pool). Nearby must never return empty when
        # corridor trains exist — route the unattempted
        # candidates, then retry the original pool (abandoned
        # builds have been warming the route cache meanwhile),
        # on an extended budget capped at 32s (client abort 35s).
        if len([r for r in routed
                if r["shared_stations"] >= 1]) < 4 \
                and (pool or remaining):
            budget_seconds = min(budget_cap, max(
                budget_seconds,
                (time.monotonic() - started) + 3.0))
            unattempted = [c for c in pool + remaining
                           if c["key"] not in attempted_keys]
            if unattempted:
                _route_wave(_interleave(unattempted[:16]))
            if len([r for r in routed
                    if r["shared_stations"] >= 1]) < 4 and pool:
                budget_seconds = min(budget_cap, max(
                    budget_seconds,
                    (time.monotonic() - started) + 2.0))
                _route_wave(pool[:16])

        # Selection: reserve reverse slots first, then fill by
        # score under direction caps, then any remaining by score.
        by_score = sorted(routed, key=lambda r: -r["score"])
        selected: list[dict] = []
        selected_ids: set[int] = set()

        def _accept(item: dict) -> None:
            selected.append(item)
            selected_ids.add(id(item))

        reverse_eligible = [r for r in by_score
                            if r["direction"] == "reverse"
                            and (r["shared_stations"] >= 2
                                 or r["match"] == "same-route"
                                 or (r["shared_stations"] == 1 and r["active"]))]
        for item in reverse_eligible[:2]:
            if len(selected) < MAX_OTHERS:
                _accept(item)
        # Corridor reserve (James, 12 Dec 2026): trains that share
        # a stretch of the tracked route but not its termini
        # (Victoria -> Brighton on a Victoria -> Portsmouth
        # working) score below exact same-route trains in every
        # quarter, so score fill alone leaves whole stretches
        # empty. Reserve one slot per route quarter for the best
        # such train (shared>=3), before the far-by-quarter
        # reserve — the trains actually running on each stretch
        # stay represented, spread along the route.
        corridor_by_quarter: dict[int, list] = {}
        for item in by_score:
            if id(item) in selected_ids \
                    or item["match"] == "same-route" \
                    or item["shared_stations"] < 3:
                continue
            quarter = min(3, int(item.get("main_pos", 0)
                                 / max(1, n - 1) * 4))
            corridor_by_quarter.setdefault(quarter, []).append(item)
        for quarter in sorted(corridor_by_quarter):
            if len(selected) >= MAX_OTHERS:
                break
            item = corridor_by_quarter[quarter][0]
            if id(item) not in selected_ids:
                _accept(item)
        if route_wide:
            # Spread along the route: reserve slots for the best
            # shared>=2 corridor/same-route trains far from the
            # tracked position, one per route quarter where
            # available, before score fill clusters at the origin.
            far_by_quarter: dict[int, list] = {}
            for item in by_score:
                if id(item) in selected_ids \
                        or item["shared_stations"] < 2:
                    continue
                quarter = min(3, int(item.get("main_pos", 0)
                                     / max(1, n - 1) * 4))
                far_by_quarter.setdefault(quarter, []).append(item)
            for quarter in sorted(far_by_quarter):
                if len(selected) >= MAX_OTHERS:
                    break
                item = far_by_quarter[quarter][0]
                if id(item) not in selected_ids:
                    _accept(item)
        caps = {"reverse": MAX_REVERSE_OTHERS, "same": 8, "other": 4}
        counts = {d: sum(1 for r in selected if r["direction"] == d)
                  for d in caps}
        for item in by_score:
            if len(selected) >= MAX_OTHERS:
                break
            if id(item) in selected_ids:
                continue
            if counts.get(item["direction"], 0) >= caps.get(item["direction"], 3):
                continue
            _accept(item)
            counts[item["direction"]] = counts.get(item["direction"], 0) + 1
        # Caps are hard (total <=12, reverse <=4, same <=8): the
        # old uncapped final fill could return 4 reverse trains.

        # List order reads by the time the train is at a station
        # on the tracked route (its board time), then relevance.
        selected.sort(key=lambda r: (
            r["cand"]["board_ts"] is None,
            r["cand"]["board_ts"] or 0,
            -r["score"]))
        others = [_route_summary(r["route"], match=r["match"],
                                 direction=r["direction"],
                                 shared_stations=r["shared_stations"])
                  for r in selected]
        # Fast fill from board rows: routing every candidate is
        # the slow part live (each is a full andamentoTreno call,
        # 15s timeout, semaphore-queued) and is why 9584 returned
        # others=1 after 53s. Candidates whose board station and
        # endpoint both lie on the tracked route are corridor
        # trains by construction — summarise them from the board
        # row now (position at the board station), mark the
        # result partial, and let background enrichment replace
        # it with fully routed summaries.
        partial = False
        if len(others) < 8:
            have = {_service_key(o.get("country") or country,
                                  o["service_id"]) for o in others}
            for cand in ranked:
                if len(others) >= MAX_OTHERS:
                    break
                cross_border = bool(cand["svc"].get("cross_border")) \
                    or _category_bonus(cand["svc"].get("uid")) >= 18.0
                if cand["key"] in have or cand["delta"] == 0 \
                        or (cand["delta"] is None and not cross_border):
                    # A Railjet whose destination (München) is off
                    # the tracked route still belongs in the list
                    # from its board station on the corridor.
                    continue
                st = stations[cand["board_idx"]]
                if st.get("lat") is None or st.get("lon") is None:
                    continue
                svc = cand["svc"]
                direction = ("same" if (cand["delta"] or 0) > 0
                             else "reverse" if (cand["delta"] or 0) < 0
                             else cand["hint_direction"])
                termini = {cand["board_idx"], cand["endpoint_idx"]}
                others.append({
                    "service_id": svc["service_id"],
                    "match": "same-route" if termini == {0, n - 1}
                             else "nearby",
                    "direction": direction,
                    "shared_stations": (min(abs(cand["delta"]) + 1, n)
                                        if cand["delta"] is not None
                                        else 1),
                    "label": svc.get("uid") or _route_label(
                        cand["country"], svc["service_id"]),
                    "country": cand["country"],
                    "operator": svc.get("operator") or "",
                    "origin": svc.get("origin") or st["name"],
                    "destination": svc.get("destination") or st["name"],
                    "scheduled": svc.get("scheduled") or "",
                    "expected": svc.get("expected") or "",
                    "delay_minutes": svc.get("delay_minutes"),
                    "cancelled": False,
                    "status": "not yet departed"
                              if (cand["board_ts"] or 0) > board_anchor_ts + 120
                              else "running",
                    "position": {
                        "lat": st["lat"], "lon": st["lon"],
                        "source": "estimated", "between": None,
                        "at_station": st["name"],
                        "progress": round(
                            cand["board_idx"] / max(1, n - 1), 4)},
                    "next_stop": None,
                    "stations_count": 0,
                    "_board_fill": True,
                })
                have.add(cand["key"])
                partial = True
        if len(others) < 4:
            partial = True

    result = {
        "tracked": tracked,
        "others": others,
        "generated_at": tracked["generated_at"],
    }
    if boards_ok and n:
        result["total_others"] = max(
            len(others),
            len([r for r in routed if r["shared_stations"] >= 1])
            if 'routed' in locals() else len(others))
        result["route_wide"] = bool(route_wide) \
            if 'route_wide' in locals() else False
        result["partial"] = bool(partial) if 'partial' in locals() else False
    if board_note:
        result["note"] = board_note
    return result
