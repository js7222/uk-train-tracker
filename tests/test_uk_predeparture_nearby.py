"""Live UK pre-departure nearby regression (12 Dec 2026).

11597350 London Victoria -> Portsmouth Harbour, checked
14:58-14:59 before its 15:05 departure: the map showed ZERO
other-train triangles and the panel said "Other trains can't
be shown for that time for live UK data — showing this train
only." Root cause: the client anchors nearby at the tracked
train's departure time, and build_nearby refused live Darwin
boards for any non-None anchor. Live Darwin boards are
live-only — they cannot be anchored in the future, but they CAN
show the trains running NOW, so a future anchor must fall back
to now for boards (and for the candidate hints / active checks
that use the anchor), while a past anchor still cannot be
served and keeps the note.
"""
import os
import sys
import time
import unittest
from datetime import datetime
from zoneinfo import ZoneInfo

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from src import darwin, route  # noqa: E402

TZ = ZoneInfo("Europe/London")
STOPS = [
    ("London Victoria", "VIC", 51.495, -0.144),
    ("East Croydon", "ECR", 51.375, -0.093),
    ("Gatwick Airport", "GTW", 51.157, -0.161),
    ("Three Bridges", "TBD", 51.117, -0.164),
    ("Horsham", "HRH", 51.0656, -0.3204),
    ("Portsmouth Harbour", "PMH", 50.797, -1.108),
]
TRACKED_ID = "11597350VICTRIC_"
SAME_ID = "11597347VICTRIC_"
REVERSE_ID = "11597352PMHVICE_"


def hhmm(ts):
    return datetime.fromtimestamp(ts, TZ).strftime("%H:%M")


def stations_with(offsets):
    now = int(time.time())
    out = []
    for i, (name, code, lat, lon) in enumerate(STOPS):
        t = now + offsets[i]
        out.append({
            "name": name, "code": code, "country": "uk",
            "lat": lat, "lon": lon, "mapped": True,
            "scheduled": hhmm(t), "expected": hhmm(t),
            "scheduled_ts": t, "expected_ts": t,
            "platform": "1", "cancelled": False,
            "passed": t <= now, "is_next": False})
    return out


def route_dict(service_id, offsets, status="running", progress=0.0):
    stations = stations_with(offsets)
    return {
        "country": "uk", "service_id": service_id,
        "uid": service_id, "operator": "Southern",
        "origin": stations[0]["name"],
        "destination": stations[-1]["name"],
        "scheduled": stations[0]["scheduled"],
        "expected": stations[0]["expected"],
        "delay_minutes": 0, "cancelled": False,
        "status": status, "generated_at": "x",
        "as_of_ts": int(time.time()), "stations": stations,
        "position": {"lat": stations[0]["lat"],
                     "lon": stations[0]["lon"],
                     "source": "estimated", "between": None,
                     "at_station": stations[0]["name"],
                     "progress": progress},
        "next_stop": stations[1] if len(stations) > 1 else None}


class TestUkPredepartureNearby(unittest.TestCase):
    def setUp(self):
        self.now = int(time.time())
        self._orig_configured = darwin.darwin_configured
        self._orig_cached = route.cached_route
        self._orig_board = route._station_board
        darwin.darwin_configured = lambda: True
        route.darwin.darwin_configured = lambda: True

        # Tracked: departs in 6 minutes, all stops in the future.
        self.tracked = route_dict(
            TRACKED_ID, [360, 720, 1020, 1320, 1800, 2400],
            status="not yet departed", progress=0.0)
        # Same-route other: left Victoria 10 min ago, running now
        # between East Croydon and Gatwick.
        self.same = route_dict(
            SAME_ID, [-600, -300, 60, 420, 900, 1500], progress=0.2)
        # Reverse other: left Portsmouth 15 min ago, running now.
        rev_stops = list(reversed(STOPS))
        rev = route_dict(REVERSE_ID, [-900, -600, -300, 60, 420, 900],
                         progress=0.4)
        rev["stations"] = [
            dict(s, name=n, code=c, lat=la, lon=lo)
            for s, (n, c, la, lo) in zip(rev["stations"], rev_stops)]
        rev["origin"] = "Portsmouth Harbour"
        rev["destination"] = "London Victoria"
        self.reverse = rev

        def cached(country, service_id, at=None):
            if service_id == TRACKED_ID:
                return self.tracked
            if service_id == SAME_ID:
                return self.same
            if service_id == REVERSE_ID:
                return self.reverse
            raise RuntimeError("unknown service " + service_id)

        def svc(sid, dest, dest_crs, origin, origin_crs, sched_ts):
            return {
                "service_id": sid, "uid": sid, "operator": "Southern",
                "scheduled": hhmm(sched_ts),
                "expected": hhmm(sched_ts), "platform": "2",
                "status": "On time", "delay_minutes": 0,
                "cancelled": False, "destination": dest,
                "destination_crs": dest_crs, "origin": origin,
                "origin_crs": origin_crs, "country": "uk"}

        def board(country, station, kind="departure", when=None):
            now = int(time.time())
            services = []
            if kind == "departure":
                services.append(svc(
                    SAME_ID, "Portsmouth Harbour", "PMH",
                    "London Victoria", "VIC", now - 600))
                services.append(svc(
                    TRACKED_ID, "Portsmouth Harbour", "PMH",
                    "London Victoria", "VIC", now + 360))
            else:
                services.append(svc(
                    REVERSE_ID, "London Victoria", "VIC",
                    "Portsmouth Harbour", "PMH", now - 900))
            return {"country": "uk", "services": services}

        route.cached_route = cached
        route._station_board = board
        route._response_cache.clear()

    def tearDown(self):
        darwin.darwin_configured = self._orig_configured
        route.darwin.darwin_configured = self._orig_configured
        route.cached_route = self._orig_cached
        route._station_board = self._orig_board
        route._response_cache.clear()

    def test_future_anchor_returns_now_others(self):
        dep_ts = self.now + 360
        result = route.build_nearby("uk", TRACKED_ID, at=dep_ts)
        others = result.get("others") or []
        self.assertIsNone(result.get("note"),
                          "pre-departure live UK must not carry "
                          "the can't-be-shown note: "
                          + str(result.get("note")))
        self.assertGreaterEqual(
            len(others), 1,
            "a not-yet-departed live UK train must still show "
            "the trains running now on its route")
        ids = {o["service_id"] for o in others}
        self.assertIn(SAME_ID, ids,
                      "same-route train running now must be shown")
        self.assertEqual(
            {o["direction"] for o in others} & {"same", "reverse"},
            {"same", "reverse"} if REVERSE_ID in ids else {"same"},
            "both directions represented when both are running")

    def test_past_anchor_still_cannot_be_shown(self):
        # A finished train / replay in the past: live Darwin
        # boards cannot show the past, so the note must stay.
        result = route.build_nearby("uk", TRACKED_ID,
                                    at=self.now - 3600)
        self.assertEqual(result.get("others") or [], [])
        self.assertIn("can't be shown for that time",
                      result.get("note") or "")


if __name__ == "__main__":
    unittest.main()
