"""UK nearby spread + Darwin TIPLOC + canonical RID key (12 Dec 2026).

James (Victoria -> Portsmouth Harbour, 14:22): "are there no
services running between Croydon and Horley? We should see more
services evenly spread out which are currently running on a
selected train's route." Three server-side causes were found
live against real Darwin boards:

(a) the Darwin serviceID suffix is the board station's TIPLOC,
    not its name — "11597348VICTRIC_" is Victoria, but the old
    parser only matched full normalised names, so Victoria /
    Three Bridges / Portsmouth services failed with "cannot tell
    which station board it belongs to";
(b) the same train seen on two boards has two serviceIDs
    (11597347VICTRIC_ vs 11597347HORSHAM_) and counted twice in
    nearby — the canonical key is now the RID;
(c) the route-wide sample guard excluded East Croydon (2 stops
    from Victoria) so the London-end sample landed on thin
    Purley, and the per-board corridor reserve ran after the
    pool was already full — so no Brighton-line train ever
    reached the candidate pool.

No network: boards and routes are synthetic, built around now.
"""
import os
import sys
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from src import darwin  # noqa: E402
from src import europe  # noqa: E402
from src import route  # noqa: E402

NOW = int(time.time())
STOPS = [
    ("London Victoria", "VIC", 51.495, -0.144),
    ("Clapham Junction", "CLJ", 51.465, -0.170),
    ("East Croydon", "ECR", 51.375, -0.093),
    ("Purley", "PUR", 51.336, -0.106),
    ("Horley", "HOR", 51.1689, -0.1612),
    ("Gatwick Airport", "GTW", 51.157, -0.161),
    ("Three Bridges", "TBD", 51.117, -0.164),
    ("Crawley", "CRW", 51.112, -0.187),
    ("Horsham", "HRH", 51.0656, -0.3204),
    ("Christs Hospital", "CHH", 51.0508, -0.3639),
    ("Billingshurst", "BIG", 51.0152, -0.4503),
    ("Pulborough", "PUL", 50.9576, -0.5165),
    ("Amberley", "AMY", 50.8964, -0.5420),
    ("Arundel", "ARU", 50.8480, -0.5463),
    ("Ford", "FOD", 50.8294, -0.5783),
    ("Barnham", "BAH", 50.8307, -0.6402),
    ("Chichester", "CCH", 50.837, -0.801),
    ("Havant", "HAV", 50.854, -0.988),
    ("Fratton", "FRT", 50.796, -1.076),
    ("Portsmouth & Southsea", "PMS", 50.798, -1.089),
    ("Portsmouth Harbour", "PMH", 50.797, -1.108),
]
NAMES = {c: n for n, c, _, _ in STOPS}
LATLON = {c: (la, lo) for _, c, la, lo in STOPS}
# Corridor-only stations (Brighton line, not on the tracked route).
NAMES.update({"LBG": "London Bridge", "HHE": "Haywards Heath",
              "BTN": "Brighton"})
LATLON.update({"LBG": (51.505, -0.121), "HHE": (51.006, -0.099),
               "BTN": (50.829, -0.141)})
HHMM = lambda ts: time.strftime("%H:%M", time.localtime(ts))


def make_route(service_id, origin, dest, stops, offsets, reverse=False):
    """Synthetic route: stops in travel order, offsets seconds from NOW."""
    stations = []
    for code, off in zip(stops, offsets):
        la, lo = LATLON[code]
        t = NOW + off
        stations.append({
            "name": NAMES[code], "code": code, "country": "uk",
            "lat": la, "lon": lo, "mapped": True,
            "scheduled": HHMM(t), "expected": HHMM(t),
            "scheduled_ts": t, "expected_ts": t,
            "platform": "1", "cancelled": False,
            "passed": t <= NOW, "is_next": False})
    leg = -1
    frac = 0.0
    for k in range(1, len(stations)):
        if stations[k - 1]["expected_ts"] <= NOW \
                and stations[k]["expected_ts"] >= NOW:
            leg = k - 1
            frac = (NOW - stations[k - 1]["expected_ts"]) / (
                stations[k]["expected_ts"]
                - stations[k - 1]["expected_ts"])
            break
    not_dep = leg == -1 and stations[0]["expected_ts"] > NOW
    a = stations[0] if not_dep else stations[max(0, leg)]
    b = stations[0] if not_dep else stations[min(len(stations) - 1,
                                                  leg + 1)]
    pos = {"lat": a["lat"] + (b["lat"] - a["lat"]) * frac,
           "lon": a["lon"] + (b["lon"] - a["lon"]) * frac,
           "source": "estimated",
           "between": None if not_dep else [a["name"], b["name"]],
           "at_station": a["name"] if not_dep else None,
           "progress": 0.0 if not_dep else (leg + frac) / (len(stations) - 1)}
    return {"country": "uk", "service_id": service_id,
            "uid": service_id, "operator": "Southern",
            "origin": origin, "destination": dest,
            "scheduled": HHMM(stations[0]["expected_ts"]),
            "expected": HHMM(stations[0]["expected_ts"]),
            "delay_minutes": 0, "cancelled": False,
            "status": "not yet departed" if not_dep else "running",
            "generated_at": "x", "as_of_ts": NOW,
            "stations": stations, "position": pos,
            "polyline": [[s["lat"], s["lon"]] for s in stations],
            "next_stop": stations[leg + 1] if leg >= 0 else stations[0]}


CODES = [c for _, c, _, _ in STOPS]
TRACKED_ID = "11597348VICTRIC_"


def board_row(service_id, origin, dest, origin_crs, dest_crs,
              sched_off, uid=""):
    t = NOW + sched_off
    return {"service_id": service_id, "uid": uid or service_id,
            "operator": "Southern", "scheduled": HHMM(t),
            "expected": HHMM(t), "platform": "1",
            "status": "running", "delay_minutes": 0,
            "cancelled": False, "origin": origin,
            "destination": dest, "origin_crs": origin_crs,
            "destination_crs": dest_crs}


class TestDarwinTiploc(unittest.TestCase):
    def test_victoria_three_bridges_portsmouth(self):
        self.assertEqual(
            darwin._station_crs_from_service_id("11597348VICTRIC_"),
            "VIC")
        self.assertEqual(
            darwin._station_crs_from_service_id("11587632THBDGS__"),
            "TBD")
        self.assertEqual(
            darwin._station_crs_from_service_id("11597342PHBR____"),
            "PMH")
        self.assertEqual(
            darwin._station_crs_from_service_id("11597578ECROYDN_"),
            "ECR")
        self.assertEqual(
            darwin._station_crs_from_service_id("11597670BRGHTN__"),
            "BTN")

    def test_unknown_suffix_is_none(self):
        self.assertIsNone(
            darwin._station_crs_from_service_id("11599999ZZZZZZZ_"))
        self.assertIsNone(
            darwin._station_crs_from_service_id("not-a-service-id"))


class TestCanonicalServiceKey(unittest.TestCase):
    def test_uk_same_rid_two_boards_one_key(self):
        self.assertEqual(
            europe.canonical_service_key("uk", "11597347VICTRIC_"),
            europe.canonical_service_key("uk", "11597347HORSHAM_"))
        self.assertEqual(
            europe.canonical_service_key("uk", "11597347VICTRIC_"),
            "UK:11597347")

    def test_uk_different_rids_differ(self):
        self.assertNotEqual(
            europe.canonical_service_key("uk", "11597347VICTRIC_"),
            europe.canonical_service_key("uk", "11597348VICTRIC_"))

    def test_uk_demo_ids_unchanged(self):
        self.assertEqual(
            europe.canonical_service_key("uk", "DEMO-HRH-1430-0"),
            "DEMO-HRH-1430-0")


class TestUkNearbySpread(unittest.TestCase):
    def setUp(self):
        # Tracked train between East Croydon and Purley, as in
        # James's screenshot (between Clapham Junction and East
        # Croydon at 14:22, a few minutes later here).
        self.tracked = make_route(
            TRACKED_ID, "London Victoria", "Portsmouth Harbour",
            CODES,
            [-720, -540, -300, 300, 540, 780, 1020, 1260, 1560,
             1920, 2220, 2520, 2820, 3120, 3420, 3720, 4020,
             4380, 4680, 4860, 5040])
        # Same-route others spread along the whole route, in
        # timetable order: Purley-Horley (the gap James asked
        # about), Horsham, Barnham-Chichester, and two reverse.
        self.routes = {
            TRACKED_ID: self.tracked,
            "11597347HORLEY__": make_route(
                "11597347HORLEY__", "London Victoria",
                "Portsmouth Harbour", CODES,
                [-960, -780, -540, -300, 300, 540, 780, 1020, 1320,
                 1680, 1980, 2280, 2580, 2880, 3180, 3480, 3780,
                 4140, 4440, 4620, 4800]),
            "11597345HORSHAM_": make_route(
                "11597345HORSHAM_", "London Victoria",
                "Portsmouth Harbour", CODES,
                [-2460, -2280, -2040, -1800, -1560, -1320, -1080,
                 -840, -300, 300, 660, 960, 1260, 1560, 1860,
                 2160, 2460, 2820, 3120, 3300, 3480]),
            "11597344HAVANT__": make_route(
                "11597344HAVANT__", "London Victoria",
                "Portsmouth Harbour", CODES,
                [-4200, -4020, -3780, -3540, -3300, -3060, -2820,
                 -2580, -2040, -1680, -1320, -1020, -720, -540,
                 -420, -300, 300, 660, 960, 1140, 1320]),
            "11597352FRATTON_": make_route(
                "11597352FRATTON_", "Portsmouth Harbour",
                "London Victoria", list(reversed(CODES)),
                [-1920, -1740, -1500, -300, 300, 660, 960, 1260,
                 1560, 1860, 2160, 2520, 2880, 3240, 3480, 3720,
                 3960, 4200, 4440, 4680, 4860]),
            "11595515FRATTON_": make_route(
                "11595515FRATTON_", "Portsmouth Harbour",
                "London Victoria", list(reversed(CODES)),
                [-300, 300, 540, 780, 1080, 1380, 1680, 1980,
                 2280, 2580, 2880, 3180, 3480, 3780, 4080, 4380,
                 4620, 4860, 5100, 5340, 5520]),
            # Brighton-line corridor train, ECR -> GTW now.
            "11587633ECROYDN_": make_route(
                "11587633ECROYDN_", "Bedford", "Brighton",
                ["LBG", "ECR", "GTW", "TBD", "CRW", "HHE", "BTN"],
                [-2460, -300, 300, 600, 840, 1380, 2580]),
        }
        # Boards at the stations build_nearby fetches for this
        # tracked position (dep HOR/GTW + arrival HOR + samples
        # ECR/HRH/CCH/FRT). The same RID appears on two boards
        # with different serviceIDs (ECR and HOR suffixes).
        vic_pmh = ("London Victoria", "Portsmouth Harbour", "VIC",
                   "PMH")
        pmh_vic = ("Portsmouth Harbour", "London Victoria", "PMH",
                   "VIC")
        self.boards = {
            "ECR": [board_row("11597347ECROYDN_", *vic_pmh, -300),
                    board_row("11587633ECROYDN_", "Bedford",
                              "Brighton", "BDM", "BTN", -300),
                    board_row("11597345ECROYDN_", *vic_pmh, -2040)],
            "HOR": [board_row("11597347HORLEY__", *vic_pmh, 300),
                    board_row("11597352HORLEY__", *pmh_vic, 1260),
                    board_row("11597345HORLEY__", *vic_pmh, -1560)],
            "GTW": [board_row("11597347GTWK____", *vic_pmh, 540),
                    board_row("11587633GTWK____", "Bedford",
                              "Brighton", "BDM", "BTN", 300)],
            "HRH": [board_row("11597345HORSHAM_", *vic_pmh, -300),
                    board_row("11597344HORSHAM_", *vic_pmh, -2040)],
            "CCH": [board_row("11597344CCH_____", *vic_pmh, 300),
                    board_row("11597352CCH_____", *pmh_vic, 300)],
            "FRT": [board_row("11597352FRATTON_", *pmh_vic, -300),
                    board_row("11595515FRATTON_", *pmh_vic, -300)],
        }
        self._orig_cached = route.cached_route
        self._orig_board = route._station_board
        self._orig_configured = route.darwin.darwin_configured
        route.darwin.darwin_configured = lambda: False

        def fake_cached(country, service_id, at=None, **kw):
            # Boards give the same RID with different suffixes
            # (ECROYDN_ vs HORLEY__): resolve by RID, as the
            # canonical key does.
            import re
            m = re.match(r"^(\d+)", service_id or "")
            for rid, r in self.routes.items():
                if m and rid.startswith(m.group(1)):
                    return r
            return self.routes[service_id]

        def fake_board(country, station, kind="departure", when=None):
            code = station.get("code")
            return {"country": "uk", "station": code,
                    "station_name": NAMES.get(code, code),
                    "services": list(self.boards.get(code, []))}

        route.cached_route = fake_cached
        route._station_board = fake_board

    def tearDown(self):
        route.cached_route = self._orig_cached
        route._station_board = self._orig_board
        route.darwin.darwin_configured = self._orig_configured
        route._response_cache.clear()

    def test_no_duplicate_rids(self):
        res = route.build_nearby("uk", TRACKED_ID)
        keys = [europe.canonical_service_key(
            "uk", o["service_id"]) for o in res["others"]]
        self.assertEqual(len(keys), len(set(keys)), keys)
        self.assertNotIn("UK:11597347", [
            k for k in keys if keys.count(k) > 1])

    def test_same_route_spread(self):
        res = route.build_nearby("uk", TRACKED_ID)
        self.assertGreaterEqual(len(res["others"]), 4, res.get("note"))
        # Each other sits on the tracked route polyline, spread
        # across at least 3 of its 4 quarters (not clustered at
        # the hub). Progress comes from the other's own route.
        poly = [[s["lat"], s["lon"]]
                for s in self.tracked["stations"]]
        quarters = set()
        on_route = 0
        for o in res["others"]:
            p = o.get("position") or {}
            if p.get("lat") is None:
                continue
            best, best_leg = 1e9, -1
            for i in range(1, len(poly)):
                ax, ay = poly[i - 1][1], poly[i - 1][0]
                bx, by = poly[i][1], poly[i][0]
                px, py = p["lon"], p["lat"]
                dx, dy = bx - ax, by - ay
                ln2 = dx * dx + dy * dy
                t = 0 if not ln2 else max(0, min(
                    1, ((px - ax) * dx + (py - ay) * dy) / ln2))
                d = ((px - (ax + t * dx)) ** 2
                     + (py - (ay + t * dy)) ** 2) ** 0.5
                if d < best:
                    best, best_leg = d, i - 1
            # ~1.5 km in degrees at this latitude.
            if best * 111 < 1.5:
                on_route += 1
                quarters.add(min(3, best_leg * 4 // (len(poly) - 1)))
        self.assertGreaterEqual(on_route, 4,
                                [o["service_id"]
                                 for o in res["others"]])
        self.assertGreaterEqual(len(quarters), 3, quarters)

    def test_brighton_corridor_train_included(self):
        res = route.build_nearby("uk", TRACKED_ID)
        ids = [o["service_id"] for o in res["others"]]
        self.assertIn("11587633ECROYDN_", ids, ids)


if __name__ == "__main__":
    unittest.main()
