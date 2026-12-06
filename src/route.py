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
are dropped from the polyline and counted in ``unmapped_stops``.
If no point can be placed at all, ``RuntimeError`` is raised.
"""
from __future__ import annotations

import math
import re
import time
import unicodedata
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from src import darwin, europe
from src.geo import geocode_station

COUNTRIES = {"uk", "it", "be", "de"}
TZ = {
    "uk": ZoneInfo("Europe/London"),
    "it": ZoneInfo("Europe/Rome"),
    "be": ZoneInfo("Europe/Brussels"),
    "de": ZoneInfo("Europe/Berlin"),
}
AT_STATION_WINDOW = 120  # seconds either side of a point's expected time
MAX_SAME_ROUTE = 5  # cap on same-route trains in /api/nearby
MAX_NEARBY_EXTRA = 3  # cap on extra "nearby" (proximity) trains
MAX_OTHERS = 8  # total cap on other trains shown on the map / in /api/nearby
# Wall-clock budget for the whole /api/nearby fan-out (tracked route
# plus boards plus routing each other train). Live, one slow upstream
# (ViaggiaTreno from Render) used to blow the response past 100s,
# which stalled the entire Track flow; the fan-out now stops starting
# new upstream work once the budget is nearly spent and returns what
# it has. The client loads nearby in the background anyway, so a
# short list beats a timed-out one.
NEARBY_BUDGET_SECONDS = 20.0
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
# successes only (never errors) for about one refresh cycle means a
# retry or a refresh returns instantly instead of re-hammering the
# upstream. Positions are timetable-estimated (or iRail live, which
# moves slowly), so a 30s-old route / 90s-old nearby list is still
# fresh enough for the map. Single Render instance, plain dict —
# get/set under the GIL is fine, and entries are pruned when the
# cache grows so it stays small.
#
# The anchor ``at`` is part of the cache key: nearby/branch calls
# for a train that has not departed yet are anchored to its
# departure time (a stable scheduled timestamp), so refreshes hit
# the same entry instead of re-fanning-out every 30s. A cached
# anchored response is correct by construction — its positions
# were computed as of that anchor. (Replay ``at`` values vary as
# the user seeks; entries are pruned past 200, and a repeated seek
# to the same moment hits.)
ROUTE_CACHE_TTL_SECONDS = 30.0
NEARBY_CACHE_TTL_SECONDS = 90.0
_response_cache: dict[tuple[str, str, str, int | None], tuple[float, dict]] = {}


def _cache_get(kind: str, country: str, service_id: str,
               at: int | None) -> dict | None:
    entry = _response_cache.get((kind, country, service_id, at))
    if entry and entry[0] > time.monotonic():
        return entry[1]
    return None


def _cache_put(kind: str, country: str, service_id: str,
               at: int | None, payload: dict) -> None:
    ttl = (ROUTE_CACHE_TTL_SECONDS if kind == "route"
           else NEARBY_CACHE_TTL_SECONDS)
    _response_cache[(kind, country, service_id, at)] = (
        time.monotonic() + ttl, payload)
    if len(_response_cache) > 200:
        now = time.monotonic()
        for key in [k for k, v in _response_cache.items() if v[0] <= now]:
            del _response_cache[key]


def cached_route(country: str, service_id: str, at: int | None = None) -> dict:
    """build_route with a ~30s success cache (one refresh cycle),
    keyed by the anchor ``at`` as well as the service."""
    hit = _cache_get("route", country, service_id, at)
    if hit is not None:
        return hit
    result = build_route(country, service_id, at=at)
    _cache_put("route", country, service_id, at, result)
    return result


def cached_nearby(country: str, service_id: str, at: int | None = None) -> dict:
    """build_nearby with a ~90s success cache, keyed by the anchor
    ``at`` as well as the service. Failures are never cached — a
    raised exception propagates and the caller returns its 502."""
    hit = _cache_get("nearby", country, service_id, at)
    if hit is not None:
        return hit
    result = build_nearby(country, service_id, at=at)
    _cache_put("nearby", country, service_id, at, result)
    return result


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
    """Canonical identity of a service, for dedupe and for keeping
    the tracked train out of its own nearby list.

    Italy ids are IT:{origin}:{number}:{timestampMs}, but the
    timestamp is not stable: boards embed the service DATE at
    midnight (ViaggiaTreno's dataPartenzaTreno), while a deep link
    may embed the departure moment itself (the parent computed
    22:39 for train 3447; the board's id for the same train ends
    in that date's midnight). Exact-string comparison therefore
    let 3447 appear as its own neighbour. Canonicalise the
    timestamp to its Europe/Rome calendar date; origin + number +
    date identifies the working. Other countries' ids are already
    stable, so they key on the exact string."""
    sid = str(service_id or "")
    if country == "it":
        parts = sid.split(":")
        if len(parts) == 4 and parts[0] == "IT":
            try:
                ts_ms = int(parts[3])
            except ValueError:
                return sid
            day = datetime.fromtimestamp(ts_ms / 1000, TZ["it"]).date()
            return f"IT:{parts[1]}:{parts[2]}:{day.isoformat()}"
    return sid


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


def build_route(country: str, service_id: str, at: int | None = None) -> dict:
    """Route + position for one service. ``at`` is a unix-seconds
    replay clock: positions, passed/next flags and status are
    computed as of ``at`` instead of now, so a past train can be
    replayed (Italy service ids embed the origin timestamp, so the
    upstream still serves that train). Without ``at`` this is the
    live behaviour, unchanged."""
    country = (country or "").strip().lower()
    if country not in COUNTRIES:
        raise ValueError(f"Unknown country: {country!r} (use uk, it, be or de)")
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

    live = details.get("live_position") or {}
    live_lat, live_lon = live.get("lat"), live.get("lon")
    has_live = isinstance(live_lat, (int, float)) and isinstance(live_lon, (int, float))

    points = details.get("calling_points") or []
    stations: list[dict] = []
    unmapped = 0
    for point in points:
        lat = point.get("lat")
        lon = point.get("lon")
        if not (isinstance(lat, (int, float)) and isinstance(lon, (int, float))):
            found = geocode_station(point.get("name") or "",
                                    country, code=point.get("crs") or None)
            if found:
                lat, lon = found
        if not (isinstance(lat, (int, float)) and isinstance(lon, (int, float))):
            unmapped += 1
            continue
        scheduled, expected = _point_times(point, tz, now)
        departed = bool(point.get("departed"))
        arrived = bool(point.get("arrived"))
        if expected is not None and expected <= now_ts - AT_STATION_WINDOW:
            departed = True
            arrived = True
        stations.append({
            "name": point.get("name") or "",
            "code": point.get("crs") or "",
            "lat": float(lat),
            "lon": float(lon),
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
    if not stations:
        raise RuntimeError(
            "No calling points could be placed on a map for this service "
            f"({len(points)} stops, {unmapped} unmapped) — geocoding failed "
            "for every stop, so there is no route to draw")

    polyline = [[s["lat"], s["lon"]] for s in stations]
    n = len(stations)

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
        note = "Live position reported by iRail."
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
        if at_idx is not None:
            s = stations[at_idx]
            position = {
                "lat": s["lat"], "lon": s["lon"], "source": "station",
                "between": None, "at_station": s["name"],
                "progress": round(at_idx / (n - 1), 4) if n > 1 else 1.0,
            }
        elif next_idx is None:
            # All points in the past.
            s = stations[-1]
            position = {
                "lat": s["lat"], "lon": s["lon"], "source": "station",
                "between": None, "at_station": s["name"],
                "progress": 1.0,
            }
            status = "arrived"
        elif next_idx == 0:
            s = stations[0]
            position = {
                "lat": s["lat"], "lon": s["lon"], "source": "station",
                "between": None, "at_station": s["name"],
                "progress": 0.0,
            }
            status = "not yet departed"
        else:
            prev, nxt = stations[next_idx - 1], stations[next_idx]
            t0, t1 = prev["_expected_ts"], nxt["_expected_ts"]
            if t0 is not None and t1 is not None and t1 > t0:
                frac = max(0.0, min(1.0, (now_ts - t0) / (t1 - t0)))
            else:
                frac = 0.5
            lat = prev["lat"] + (nxt["lat"] - prev["lat"]) * frac
            lon = prev["lon"] + (nxt["lon"] - prev["lon"]) * frac
            position = {
                "lat": round(lat, 6), "lon": round(lon, 6),
                "source": "estimated", "between": [prev["name"], nxt["name"]],
                "at_station": None,
                "progress": round(((next_idx - 1) + frac) / (n - 1), 4) if n > 1 else 0.0,
            }
        if position["source"] != "live":
            note = ("Position estimated from the timetable between stops — "
                    "Darwin/ViaggiaTreno do not report a live location.")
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
            "name": s["name"], "code": s["code"], "lat": s["lat"], "lon": s["lon"],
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

    return {
        "source": details.get("source", "darwin" if country == "uk" else country),
        "country": country,
        "service_id": details.get("service_id", service_id),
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
        "status": status,
        "position": position,
        "next_stop": next_stop,
        "stations": public_stations,
        "polyline": polyline,
        "unmapped_stops": unmapped,
        "note": note,
    }


def _origin_board(country: str, station: dict, when: datetime | None = None) -> dict:
    """Departure board for one station on the tracked train's route.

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
    if country == "uk":
        return darwin.get_board(station.get("code") or "", rows=20,
                                kind="departure", when=when)
    provider = europe.get_provider(country)
    key = station.get("name") or "" if country == "be" else station.get("code") or ""
    if country == "be":
        key = key.split("/")[0].strip()
    return provider.get_board(key, kind="departure", rows=20, when=when)


def _route_label(country: str, service_id: str) -> str:
    """Short display label for a train, e.g. "IC542", "2978"."""
    if country == "be" and service_id.startswith("BE.NMBS."):
        return service_id[len("BE.NMBS."):]
    if country == "it":
        parts = service_id.split(":")
        if len(parts) == 4:
            return parts[2]
    return service_id


def _route_summary(route: dict, match: str = "same-route") -> dict:
    """Slimmed route for the other trains on the map: position and
    next stop, but no stations list and no polyline, to keep the
    /api/nearby payload small. ``match`` is "same-route" (same
    destination / ahead on the tracked train's route) or "nearby"
    (a train at a station along the route, not necessarily going
    the same way)."""
    return {
        "service_id": route["service_id"],
        "match": match,
        "label": _route_label(route["country"], route["service_id"]),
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


def build_nearby(country: str, service_id: str, at: int | None = None) -> dict:
    """The tracked train's full route plus up to ``MAX_OTHERS`` other
    trains, for the Track map. ``at`` is a unix-seconds anchor —
    the replay clock, or in live mode the tracked train's
    departure/arrival time when it is not currently running, so
    nearby trains are the ones around it rather than this
    morning's. It is passed through to every route build: each
    other train's position is interpolated at the same moment,
    and its own origin timestamp makes its route date-correct.
    Boards are only used where they can be anchored at ``at``
    (Italy and UK demo past/future; Belgium future only) —
    Germany and live Darwin have no anchored boards, so their
    other-trains list is empty with a note, rather than showing
    current trains as if they ran at the anchor time.

    Same-route trains first (up to ``MAX_SAME_ROUTE``): services
    departing from the tracked train's origin station (falling back
    to its next stop's station if that board fails) whose
    destination is the tracked train's destination, or one of the
    tracked train's calling points after that board station (stops
    already passed do not count — a train to one of those is going
    the other way).
    Then proximity trains (up to ``MAX_NEARBY_EXTRA`` extra):
    services departing from up to the next 2 stations along the
    tracked train's route, any destination — trains nearby on the
    corridor, not necessarily going the same way.
    Each other train carries a ``match`` field, "same-route" or
    "nearby". The tracked service itself and cancelled services are
    excluded. Each other train is routed with ``build_route``
    inside try/except and skipped on failure — one bad upstream
    (e.g. iRail has no journey data for Eurostar services) never
    breaks the whole response, and if the boards fail the tracked
    route is still returned with ``others`` empty.

    Time budget: the whole fan-out (boards plus routing each other
    train) is capped at ``NEARBY_BUDGET_SECONDS`` wall-clock. Once
    the budget is nearly spent, no new upstream work is started and
    the trains found so far are returned — same-route first, so a
    slow upstream degrades to a short list, never a hung response.
    The tracked route itself is always built first and is not
    subject to the budget (the client loads the route separately
    and only asks for nearby in the background)."""
    country = (country or "").strip().lower()
    started = time.monotonic()
    tz = TZ[country]
    when = datetime.fromtimestamp(at, tz) if at is not None else None
    # Which boards can be anchored at ``at`` (a replay moment, or —
    # in live mode — the tracked train's departure/arrival time
    # when it is not currently running, so nearby trains are the
    # ones around IT, not this morning's):
    #   * Italy: ViaggiaTreno takes a date — past and future.
    #   * UK demo: generated around ``when`` — past and future.
    #   * Belgium: iRail liveboard takes date/time and serves
    #     future boards (verified live), but a past moment returns
    #     empty — anchor to now/future only.
    #   * Germany and live Darwin: no anchored boards; skip the
    #     fan-out and say so, instead of matching against current
    #     trains as if they ran at the anchor time.
    if at is None or country == "it" \
            or (country == "uk" and not darwin.darwin_configured()):
        boards_ok = True
    elif country == "be":
        boards_ok = at >= int(time.time()) - 300
    else:
        boards_ok = False

    def _budget_left() -> float:
        return NEARBY_BUDGET_SECONDS - (time.monotonic() - started)

    def _has_budget(min_remaining: float = NEARBY_MIN_REMAINING) -> bool:
        return _budget_left() > min_remaining

    tracked = build_route(country, service_id, at=at)
    dest_norm = _norm_name(tracked["destination"])
    others: list[dict] = []
    # Canonical keys, not raw ids: the tracked train must never be
    # its own neighbour even when the board's id for it differs
    # from the id it was tracked by (Italy timestamp aliases — see
    # _service_key). Seed with both spellings.
    seen = {_service_key(country, tracked["service_id"]),
            _service_key(country, service_id)}
    board_note = None
    if not boards_ok:
        board_note = ("Other trains can't be shown for that time for "
                      + {"be": "Belgium", "de": "Germany", "uk": "live UK data"}[country]
                      + " — showing this train only.")

    stations = tracked["stations"]
    board_stations: list[dict] = []
    if stations:
        board_stations.append(stations[0])
    nxt = tracked.get("next_stop") or {}
    for s in stations[1:]:
        if s["name"] == nxt.get("name"):
            board_stations.append(s)
            break

    board = None
    board_station = None
    for station in board_stations:
        if not boards_ok or not _has_budget():
            break
        try:
            candidate = _origin_board(country, station, when=when)
        except Exception:  # noqa: BLE001 — try the next station
            continue
        if candidate and candidate.get("services"):
            board = candidate
            board_station = station
            break

    def _is_same_route(svc_dest_norm: str) -> bool:
        return svc_dest_norm == dest_norm or svc_dest_norm in later_names

    def _try_add(svc: dict, match: str) -> bool:
        """Route one candidate train and append its summary.
        Returns True if it was added. Failures are skipped, and
        nothing is started once the time budget is nearly spent —
        a single slow route build must not stall the response."""
        if len(others) >= MAX_OTHERS:
            return False
        key = _service_key(country, svc.get("service_id"))
        if not svc.get("service_id") or key in seen or svc.get("cancelled"):
            return False
        if not _has_budget(NEARBY_ROUTE_MIN_REMAINING):
            return False
        seen.add(key)
        try:
            other_route = build_route(country, svc["service_id"], at=at)
        except Exception:  # noqa: BLE001 — skip this train
            return False
        # The routed train may carry yet another spelling of an id
        # already shown (or of the tracked train): check again
        # before it reaches the list.
        routed_key = _service_key(country, other_route.get("service_id"))
        if routed_key != key and routed_key in seen:
            return False
        seen.add(routed_key)
        others.append(_route_summary(other_route, match=match))
        return True

    later_names: set[str] = set()
    board_idx = 0
    if board:
        # Only stops AHEAD of the board station count as "later calling
        # points": a destination the tracked train already passed (e.g.
        # Napoli Centrale on a northbound train boarded at Milano) is
        # the opposite direction, not a similar route.
        board_idx = next(
            (i for i, s in enumerate(stations)
             if s["name"] == board_station["name"]
             and s.get("code") == board_station.get("code")),
            0)
        later_names = {_norm_name(s["name"]) for s in stations[board_idx + 1:]}
        for svc in board.get("services") or []:
            if len(others) >= MAX_SAME_ROUTE:
                break
            if not _has_budget(NEARBY_ROUTE_MIN_REMAINING):
                break
            svc_dest = _norm_name(svc.get("destination") or "")
            if not svc_dest or not _is_same_route(svc_dest):
                continue
            _try_add(svc, "same-route")
        # Proximity: boards at up to the next 2 stations along the
        # route, any destination. A train found here that still
        # matches the same-route rule is labelled "same-route";
        # the rest are "nearby". Boards that fail are skipped —
        # the same-route others above are unaffected. The time
        # budget applies here too: once it is nearly spent, the
        # remaining proximity boards are skipped and what was found
        # so far is returned.
        nearby_added = 0
        for station in stations[board_idx + 1: board_idx + 3]:
            if nearby_added >= MAX_NEARBY_EXTRA or len(others) >= MAX_OTHERS:
                break
            if not _has_budget():
                break
            try:
                prox_board = _origin_board(country, station, when=when)
            except Exception:  # noqa: BLE001 — try the next station
                continue
            for svc in (prox_board or {}).get("services") or []:
                if nearby_added >= MAX_NEARBY_EXTRA or len(others) >= MAX_OTHERS:
                    break
                if not _has_budget(NEARBY_ROUTE_MIN_REMAINING):
                    break
                svc_dest = _norm_name(svc.get("destination") or "")
                if not svc_dest:
                    continue
                match = "same-route" if _is_same_route(svc_dest) else "nearby"
                if _try_add(svc, match) and match == "nearby":
                    nearby_added += 1

    result = {
        "tracked": tracked,
        "others": others,
        "generated_at": tracked["generated_at"],
    }
    if board_note:
        result["note"] = board_note
    return result
