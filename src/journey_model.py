"""Normalised journey-planner model shared by every provider.

A journey is:
  {from: {name, id, country}, to: {name, id, country},
   depart, arrive (ISO 8601 with offset), depart_ts, arrive_ts,
   duration_min, changes, legs: [...], source, note, demo}
A leg is:
  {uid, operator, from: {name, id, country}, to: {...},
   dep, arr (ISO), dep_ts, arr_ts, dep_platform, arr_platform
   (str | None), platform_note (str | None), delay_minutes
   int|None, cancelled bool, service_id str|None,
   service_country str|None, occupancy optional}

Platform honesty: dep_platform is None when the source does not
publish one; platform_note then says why in plain words
("platform announced later", "platform not published",
"platform shown at station"). Never invent a platform.
"""
from __future__ import annotations

from datetime import datetime

# A train scheduled a minute or two before the requested
# "departing after" moment may still be boarding / running late;
# anything older is a past departure and must never be offered
# as an upcoming journey (Venezia -> Treviso showed 11:01/11:31
# at 11:39 from the board's recent slice).
DEPARTURE_GRACE_SECONDS = 120


def station(name, station_id, country) -> dict:
    return {"name": str(name or station_id or ""),
            "id": str(station_id or ""),
            "country": str(country or "")}


def _iso(dt: datetime | None) -> str | None:
    return dt.isoformat(timespec="seconds") if dt is not None else None


def leg(*, uid, operator, from_station, to_station, dep: datetime,
        arr: datetime, dep_platform=None, arr_platform=None,
        platform_note=None, delay_minutes=None, cancelled=False,
        service_id=None, service_country=None, occupancy=None) -> dict:
    out = {
        "uid": str(uid or ""),
        "operator": str(operator or ""),
        "from": from_station,
        "to": to_station,
        "dep": _iso(dep),
        "arr": _iso(arr),
        "dep_ts": int(dep.timestamp()) if dep else None,
        "arr_ts": int(arr.timestamp()) if arr else None,
        "dep_platform": (str(dep_platform)
                         if dep_platform not in (None, "", "?")
                         else None),
        "arr_platform": (str(arr_platform)
                         if arr_platform not in (None, "", "?")
                         else None),
        "platform_note": platform_note,
        "delay_minutes": delay_minutes,
        "cancelled": bool(cancelled),
        "service_id": service_id or None,
        "service_country": service_country or None,
    }
    if occupancy is not None:
        out["occupancy"] = occupancy
    return out


def journey(*, legs: list[dict], source: str, note: str | None = None,
            demo: bool = False) -> dict | None:
    """Assemble one journey from its legs (None when empty)."""
    legs = [item for item in legs if item]
    if not legs:
        return None
    first, last = legs[0], legs[-1]
    depart_ts, arrive_ts = first.get("dep_ts"), last.get("arr_ts")
    duration = None
    if depart_ts is not None and arrive_ts is not None:
        duration = max(0, round((arrive_ts - depart_ts) / 60))
    return {
        "from": first["from"],
        "to": last["to"],
        "depart": first["dep"],
        "arrive": last["arr"],
        "depart_ts": depart_ts,
        "arrive_ts": arrive_ts,
        "duration_min": duration,
        "changes": len(legs) - 1,
        "legs": legs,
        "source": source,
        "note": note,
        "demo": bool(demo),
    }


def filter_departures(journeys: list[dict], anchor_ts: int,
                      grace_seconds: int = DEPARTURE_GRACE_SECONDS
                      ) -> list[dict]:
    """Drop journeys departing before ``anchor_ts - grace``.

    Applied centrally in src/journey.py for every provider and
    inside providers before their 8-journey cap, so a past train
    returned by an upstream (board recent slice, minute-bucketed
    connections query) can neither leak into results nor crowd
    out a future one. A journey with no departure timestamp
    cannot be shown to be upcoming, so it is dropped too.
    """
    earliest = int(anchor_ts) - int(grace_seconds)
    return [j for j in journeys
            if j and isinstance(j.get("depart_ts"), (int, float))
            and j["depart_ts"] >= earliest]


def sort_journeys(journeys: list[dict]) -> list[dict]:
    """Direct trains first, then by arrival (then departure)."""
    return sorted(
        [j for j in journeys if j],
        key=lambda j: (0 if j.get("changes") == 0 else 1,
                       j.get("arrive_ts") or 0,
                       j.get("depart_ts") or 0,
                       j.get("changes") or 0))
