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
import time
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


def build_route(country: str, service_id: str) -> dict:
    country = (country or "").strip().lower()
    if country not in COUNTRIES:
        raise ValueError(f"Unknown country: {country!r} (use uk, it, be or de)")
    tz = TZ[country]
    now = datetime.now(tz)
    now_ts = int(time.time())

    if country == "uk":
        details = darwin.get_service_details(service_id)
    else:
        details = europe.get_provider(country).get_service_details(service_id)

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
            "expected": point.get("expected") or "",
            "platform": point.get("platform") or "",
            "cancelled": bool(point.get("cancelled")),
            "passed": departed,
            "is_next": False,
            "_scheduled_ts": scheduled,
            "_expected_ts": expected,
            "_delay": _delay_for(point, scheduled, expected),
            "_departed": departed,
            "_arrived": arrived,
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

    public_stations = [{
        "name": s["name"], "code": s["code"], "lat": s["lat"], "lon": s["lon"],
        "scheduled": s["scheduled"], "expected": s["expected"],
        "platform": s["platform"], "cancelled": s["cancelled"],
        "passed": s["passed"], "is_next": s["is_next"],
    } for s in stations]

    return {
        "source": details.get("source", "darwin" if country == "uk" else country),
        "country": country,
        "service_id": details.get("service_id", service_id),
        "operator": details.get("operator", ""),
        "origin": details.get("origin", stations[0]["name"]),
        "destination": details.get("destination", stations[-1]["name"]),
        "scheduled": details.get("scheduled", stations[0]["scheduled"]),
        "expected": details.get("expected", stations[0]["expected"]),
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
