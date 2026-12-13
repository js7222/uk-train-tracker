"""Darwin ArrDep product regressions (12 Dec 2026).

James subscribed to RDM "Live Arrival and Departure Boards"
(arr-and-dep1_1), not the standalone Live Departure Board
(dep1_2). Only GetArrDepBoardWithDetails works on it; every
other endpoint (GetDepartureBoard, GetArrivalBoard,
GetServiceDetails, ...) returns HTTP 500. The mixed board is
split into departures/arrivals, and service details are derived
from the board payload. Uses the real captured payload in
tests/fixtures/darwin-arrdep-hrh.json (Horsham, 12 Dec 2026
13:13 GMT). No network: urlopen is stubbed.
"""
import copy
import json
import os
import sys
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from src import darwin  # noqa: E402
from src.cache import TTLCache  # noqa: E402

FIXTURE = os.path.join(
    os.path.dirname(__file__), "fixtures", "darwin-arrdep-hrh.json")


class _FakeResp:
    def __init__(self, payload):
        self._body = json.dumps(payload).encode()

    def read(self):
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class ArrDepTestCase(unittest.TestCase):
    def setUp(self):
        with open(FIXTURE) as fh:
            self.fixture = json.load(fh)
        self._old_key = os.environ.get("DARWIN_API_KEY")
        os.environ["DARWIN_API_KEY"] = "test-key-never-real"
        self._old_cache = darwin._darwin_cache
        darwin._darwin_cache = TTLCache()
        darwin._ARRDEP_SERVICES.clear()
        self.calls = []

        def fake_urlopen(req, timeout=None):
            self.calls.append(req)
            return _FakeResp(self.fixture)

        self._patcher = mock.patch.object(
            darwin.urllib.request, "urlopen", fake_urlopen)
        self._patcher.start()

    def tearDown(self):
        self._patcher.stop()
        darwin._darwin_cache = self._old_cache
        darwin._ARRDEP_SERVICES.clear()
        if self._old_key is None:
            os.environ.pop("DARWIN_API_KEY", None)
        else:
            os.environ["DARWIN_API_KEY"] = self._old_key

    def test_departures_split_keeps_std_services_only(self):
        board = darwin.live_board("HRH", kind="departure")
        self.assertEqual(board["source"], "darwin")
        self.assertEqual(board["station"], "HRH")
        self.assertEqual(board["station_name"], "Horsham")
        self.assertEqual(len(board["services"]), 4)
        for svc in board["services"]:
            self.assertTrue(svc["scheduled"], svc)
            self.assertTrue(svc.get("destination"), svc)
        first = board["services"][0]
        self.assertEqual(first["scheduled"], "13:14")
        self.assertEqual(first["destination"], "London Victoria")
        self.assertEqual(first["platform"], "1")
        self.assertEqual(first["status"], "On time")
        self.assertEqual(first["operator"], "Southern")
        self.assertEqual(first["service_id"], "11597854HORSHAM_")

    def test_arrivals_split_keeps_sta_services_only(self):
        board = darwin.live_board("HRH", kind="arrival")
        self.assertEqual(len(board["services"]), 3)
        for svc in board["services"]:
            self.assertTrue(svc["scheduled"], svc)
            self.assertTrue(svc.get("origin"), svc)
        # Through service appears on both boards.
        ids = {s["service_id"] for s in board["services"]}
        self.assertIn("11595512HORSHAM_", ids)
        cancelled = next(
            s for s in board["services"]
            if s["service_id"] == "11612528HORSHAM_")
        self.assertEqual(cancelled["scheduled"], "13:12")
        self.assertEqual(cancelled["origin"], "Peterborough")
        self.assertTrue(cancelled["cancelled"])
        self.assertEqual(cancelled["status"], "Cancelled")
        self.assertIn("shortage of train crew",
                      cancelled["cancel_reason"])

    def test_cancelled_departure_and_rsid(self):
        board = darwin.live_board("HRH", kind="departure")
        cancelled = next(
            s for s in board["services"]
            if s["service_id"] == "11612513HORSHAM_")
        self.assertEqual(cancelled["scheduled"], "13:25")
        self.assertEqual(cancelled["destination"], "Peterborough")
        self.assertEqual(cancelled["expected"], "Cancelled")
        self.assertTrue(cancelled["cancelled"])
        self.assertIn("shortage of train crew",
                      cancelled["cancel_reason"])
        arrivals = darwin.live_board("HRH", kind="arrival")
        rsid = next(
            s for s in arrivals["services"]
            if s["service_id"] == "11612528HORSHAM_")
        self.assertEqual(rsid["rsid"], "TL440000")
        self.assertEqual(rsid["uid"], "TL440000")

    def test_filter_passthrough(self):
        darwin.live_board("HRH", to="VIC", kind="departure")
        url = self.calls[-1].full_url
        self.assertIn("GetArrDepBoardWithDetails/HRH", url)
        self.assertIn("filterCrs=VIC", url)
        self.assertIn("filterType=to", url)
        darwin.live_board("HRH", to="VIC", kind="arrival")
        url = self.calls[-1].full_url
        self.assertIn("filterType=from", url)

    def test_browser_user_agent_on_every_request(self):
        darwin.live_board("HRH", kind="departure")
        self.assertTrue(self.calls)
        for req in self.calls:
            ua = req.get_header("User-agent")
            self.assertEqual(ua, darwin.DARWIN_USER_AGENT)
            self.assertFalse(ua.startswith("Python-urllib"), ua)
            self.assertTrue(req.get_header("X-apikey"), req.headers)

    def test_no_legacy_endpoints_called(self):
        darwin.live_board("HRH", kind="departure")
        darwin.live_board("HRH", kind="arrival")
        darwin.live_service_details("11597854HORSHAM_")
        for req in self.calls:
            url = req.full_url
            for banned in ("GetServiceDetails", "GetDepartureBoard",
                           "GetArrivalBoard", "GetDepBoardWithDetails",
                           "GetArrBoardWithDetails", "dep1_2"):
                self.assertNotIn(banned, url, url)
            self.assertIn("arr-and-dep1_1", url, url)

    def test_details_from_board_cache(self):
        darwin.live_board("HRH", kind="departure")
        calls_before = len(self.calls)
        details = darwin.live_service_details("11597854HORSHAM_")
        # Served from the board just viewed: no extra HTTP call.
        self.assertEqual(len(self.calls), calls_before)
        self.assertEqual(details["source"], "darwin")
        self.assertEqual(details["service_id"], "11597854HORSHAM_")
        self.assertEqual(details["origin"], "Horsham")
        self.assertEqual(details["destination"], "London Victoria")
        self.assertEqual(details["scheduled"], "13:14")
        points = details["calling_points"]
        self.assertEqual(points[0]["name"], "Horsham")
        self.assertEqual(points[0]["crs"], "HRH")
        self.assertEqual(points[0]["scheduled"], "13:14")
        self.assertEqual(points[1]["name"], "Warnham")
        self.assertEqual(points[-1]["name"], "London Victoria")
        self.assertEqual(points[-1]["scheduled"], "14:45")
        self.assertEqual(len(points), 19)
        for point in points:
            self.assertIn("scheduled_ts", point)
            self.assertIn("delay_minutes", point)

    def test_details_through_service_in_travel_order(self):
        # 11595473 Bognor Regis -> London Victoria via Horsham:
        # 8 previous + Horsham itself + 10 subsequent.
        darwin.live_board("HRH", kind="departure")
        details = darwin.live_service_details("11595473HORSHAM_")
        points = details["calling_points"]
        self.assertEqual(points[0]["name"], "Bognor Regis")
        self.assertEqual(points[-1]["name"], "London Victoria")
        self.assertEqual(len(points), 19)
        names = [p["name"] for p in points]
        self.assertEqual(names[8], "Horsham")
        self.assertEqual(names[9], "Littlehaven")
        self.assertEqual(details["scheduled"], "13:20")
        # 11595512 Portsmouth -> Victoria has previous points
        # only in this payload: 9 previous + Horsham, ending
        # at the board station.
        details2 = darwin.live_service_details("11595512HORSHAM_")
        points2 = details2["calling_points"]
        self.assertEqual(len(points2), 10)
        self.assertEqual(points2[0]["name"], "Portsmouth Harbour")
        self.assertEqual(points2[-1]["name"], "Horsham")

    def test_details_fetches_board_when_not_cached(self):
        darwin.live_board("HRH", kind="departure")
        darwin._ARRDEP_SERVICES.clear()
        calls_before = len(self.calls)
        details = darwin.live_service_details("11597854HORSHAM_")
        self.assertGreater(len(self.calls), calls_before)
        self.assertIn("GetArrDepBoardWithDetails/HRH",
                      self.calls[-1].full_url)
        self.assertEqual(details["destination"], "London Victoria")

    def test_details_unknown_service_raises(self):
        with self.assertRaises(RuntimeError):
            darwin.live_service_details("99999999NOWHERE_")

    def test_service_id_station_parsing(self):
        self.assertEqual(
            darwin._station_crs_from_service_id("11597854HORSHAM_"),
            "HRH")
        self.assertEqual(
            darwin._station_crs_from_service_id("1LONDONVICTORIA"),
            "VIC")
        self.assertIsNone(
            darwin._station_crs_from_service_id("DEMO-HRH-2100-1"))
        self.assertIsNone(
            darwin._station_crs_from_service_id("nonsense"))

    def test_sutton_and_epsom_tiplocs_resolve(self):
        # 12 Dec 2026: /api/route for 11597504SUTTON__ (Epsom ->
        # London Bridge, departing Sutton 22:56) failed with
        # "cannot tell which station board" once the 120s board
        # cache expired — SUTTON and EPSM were missing from the
        # TIPLOC table, although both boards work (SUO and EPS
        # return their boards live).
        self.assertEqual(
            darwin._station_crs_from_service_id("11597504SUTTON__"),
            "SUO")
        self.assertEqual(
            darwin._station_crs_from_service_id("11597496EPSM____"),
            "EPS")

    def test_get_board_and_get_service_details_wrappers(self):
        board = darwin.get_board("HRH", kind="departure")
        self.assertEqual(board["source"], "darwin")
        self.assertEqual(len(board["services"]), 4)
        details = darwin.get_service_details("11597854HORSHAM_")
        self.assertEqual(details["service_id"], "11597854HORSHAM_")


class PortionsTestCase(unittest.TestCase):
    """Joining/dividing trains (12 Dec 2026, Three Bridges).

    Darwin returns one calling-point group per portion. The old
    code flattened every group, so a Bognor + Portsmouth train
    joining at Horsham drew Bognor->Horsham, jumped back to
    Portsmouth, drew Portsmouth->Horsham, then Horsham->
    Victoria: a fan of chords radiating from Horsham. Only
    the portion the board row shows may be used. Fixture is
    the real Three Bridges ArrDep payload (two services).
    """
    FIXTURE2 = os.path.join(
        os.path.dirname(__file__), "fixtures",
        "darwin-arrdep-portions.json")

    def setUp(self):
        with open(self.FIXTURE2) as fh:
            self.fixture = json.load(fh)
        self._old_key = os.environ.get("DARWIN_API_KEY")
        os.environ["DARWIN_API_KEY"] = "test-key-never-real"
        self._old_cache = darwin._darwin_cache
        darwin._darwin_cache = TTLCache()
        darwin._ARRDEP_SERVICES.clear()
        self.calls = []

        def fake_urlopen(req, timeout=None):
            self.calls.append(req)
            return _FakeResp(self.fixture)

        self._patcher = mock.patch.object(
            darwin.urllib.request, "urlopen", fake_urlopen)
        self._patcher.start()

    def tearDown(self):
        self._patcher.stop()
        darwin._darwin_cache = self._old_cache
        darwin._ARRDEP_SERVICES.clear()
        if self._old_key is None:
            os.environ.pop("DARWIN_API_KEY", None)
        else:
            os.environ["DARWIN_API_KEY"] = self._old_key

    def _points(self, service_id):
        darwin.live_board("TBD", kind="arrival")
        details = darwin.live_service_details(service_id)
        return details["calling_points"]

    def test_joining_train_uses_origin_portion_only(self):
        # 11595475: Bognor + Portsmouth portions join at Horsham.
        # Board row origin is Bognor Regis: 10 previous (Bognor
        # .. Crawley) + Three Bridges + 6 subsequent (Gatwick ..
        # Victoria) = 17, in travel order, no Portsmouth stop.
        points = self._points("11595475THBDGS__")
        names = [p["name"] for p in points]
        self.assertEqual(len(points), 17)
        self.assertEqual(names[0], "Bognor Regis")
        self.assertEqual(names[-1], "London Victoria")
        self.assertNotIn("Portsmouth Harbour", names)
        self.assertNotIn("Chichester", names)
        self.assertEqual(names.count("Horsham"), 1)
        self.assertEqual(names.count("Three Bridges"), 1)
        # Travel order: Bognor portion, then the board station,
        # then the joint run north.
        self.assertLess(names.index("Horsham"),
                        names.index("Three Bridges"))
        self.assertLess(names.index("Three Bridges"),
                        names.index("Gatwick Airport"))

    def test_dividing_train_uses_destination_portion_only(self):
        # 11597344: one train divides at Horsham into Portsmouth
        # and Bognor portions. Board row destination is
        # Portsmouth Harbour: 6 previous (Victoria .. Gatwick)
        # + Three Bridges + 15 subsequent (Crawley .. Portsmouth)
        # = 22, no Bognor-portion stop.
        points = self._points("11597344THBDGS__")
        names = [p["name"] for p in points]
        self.assertEqual(len(points), 22)
        self.assertEqual(names[0], "London Victoria")
        self.assertEqual(names[-1], "Portsmouth Harbour")
        self.assertNotIn("Bognor Regis", names)
        self.assertNotIn("Christs Hospital", names)
        self.assertNotIn("Arundel", names)
        self.assertEqual(names.count("Horsham"), 1)
        self.assertLess(names.index("Horsham"),
                        names.index("Barnham"))

    def test_no_portion_jump_in_coordinates(self):
        # The fan was a geometry bug: consecutive calling points
        # jumped Portsmouth -> Horsham -> Portsmouth. With one
        # portion, no consecutive pair may span the whole
        # Portsmouth-Horsham gap twice in opposite directions:
        # Horsham appears once, and the stop before it on the
        # joining train is Christs Hospital (Bognor portion),
        # not Chichester/Barnham from the Portsmouth portion.
        points = self._points("11595475THBDGS__")
        names = [p["name"] for p in points]
        self.assertEqual(names[names.index("Horsham") - 1],
                         "Christs Hospital")


class RouteLabelTestCase(unittest.TestCase):
    # Raw Darwin serviceIDs must never be shown as a label
    # (James, Three Bridges 12 Dec 2026): the RID digits are
    # the closest thing to a train number.
    def test_uk_darwin_label_is_rid_digits(self):
        from src.route import _route_label
        self.assertEqual(_route_label("uk", "11612583THBDGS__"),
                         "11612583")
        self.assertEqual(_route_label("uk", "11595475THBDGS__"),
                         "11595475")

    def test_uk_non_darwin_label_unchanged(self):
        from src.route import _route_label
        self.assertEqual(_route_label("uk", "DEMO-HRH-2100-1"),
                         "DEMO-HRH-2100-1")

    def test_other_countries_unchanged(self):
        from src.route import _route_label
        self.assertEqual(_route_label("it", "IT:S02593:84:1"), "84")
        self.assertEqual(_route_label("fr", "FR:9242:20261206"),
                         "9242")


class LastKnownDetailsTestCase(unittest.TestCase):
    """A running train drops off its origin board minutes after
    departure (12 Dec 2026: 11600218 Victoria -> Littlehampton
    showed "Updated 15:41:45 · waiting for an update" at 15:55,
    and /api/route then 502ed "service '11600218VICTRIC_' is
    not on the VIC board" — every route rebuild failed, so the
    data froze at the last successful build). A train's calling
    points do not change once it is running, so the last board
    row that listed it is reused, flagged details_stale, and
    the rebuild succeeds instead of failing for the rest of
    the journey. Uses the real Horsham fixture; the payload
    returned by the stub is mutable so the service can be made
    to drop off the board between calls.
    """

    SERVICE = "11597854HORSHAM_"

    def setUp(self):
        with open(FIXTURE) as fh:
            self.payload = json.load(fh)
        self._old_key = os.environ.get("DARWIN_API_KEY")
        os.environ["DARWIN_API_KEY"] = "test-key-never-real"
        self._old_cache = darwin._darwin_cache
        darwin._darwin_cache = TTLCache()
        darwin._ARRDEP_SERVICES.clear()
        darwin._LAST_KNOWN_DETAILS.clear()
        self.calls = []

        def fake_urlopen(req, timeout=None):
            self.calls.append(req)
            return _FakeResp(self.payload)

        self._patcher = mock.patch.object(
            darwin.urllib.request, "urlopen", fake_urlopen)
        self._patcher.start()

    def tearDown(self):
        self._patcher.stop()
        darwin._darwin_cache = self._old_cache
        darwin._ARRDEP_SERVICES.clear()
        darwin._LAST_KNOWN_DETAILS.clear()
        if self._old_key is None:
            os.environ.pop("DARWIN_API_KEY", None)
        else:
            os.environ["DARWIN_API_KEY"] = self._old_key

    def _drop_from_board(self):
        """Simulate the service leaving the board: no cached
        row, and the next board fetch no longer lists it."""
        darwin._ARRDEP_SERVICES.clear()
        darwin._darwin_cache = TTLCache()
        self.payload["trainServices"] = [
            s for s in self.payload.get("trainServices") or []
            if (s.get("serviceID") or s.get("serviceId")) != self.SERVICE]

    def test_falls_back_to_last_known_when_off_board(self):
        live = darwin.live_service_details(self.SERVICE)
        self.assertNotIn("details_stale", live)
        self.assertEqual(len(live["calling_points"]), 19)
        self._drop_from_board()
        stale = darwin.live_service_details(self.SERVICE)
        self.assertTrue(stale.get("details_stale"))
        self.assertTrue(stale.get("details_as_of"))
        self.assertEqual(stale["destination"], "London Victoria")
        self.assertEqual(stale["origin"], "Horsham")
        self.assertEqual(len(stale["calling_points"]), 19)
        self.assertEqual(stale["calling_points"][0]["name"], "Horsham")
        self.assertEqual(
            stale["calling_points"][-1]["name"], "London Victoria")
        # The fallback keeps working on repeat polls.
        again = darwin.live_service_details(self.SERVICE)
        self.assertTrue(again.get("details_stale"))

    def test_never_seen_service_still_raises(self):
        self._drop_from_board()
        with self.assertRaises(RuntimeError):
            darwin.live_service_details(self.SERVICE)

    def test_expired_last_known_raises(self):
        darwin.live_service_details(self.SERVICE)
        entry = darwin._LAST_KNOWN_DETAILS[self.SERVICE]
        entry["at"] = (time.monotonic()
                       - darwin._LAST_KNOWN_DETAILS_TTL - 1)
        self._drop_from_board()
        with self.assertRaises(RuntimeError):
            darwin.live_service_details(self.SERVICE)

    def test_unknown_crs_falls_back_to_last_known(self):
        # 12 Dec 2026: live_service_details raised "cannot tell
        # which station board" for a service whose TIPLOC was
        # not in the table (Sutton) BEFORE consulting the
        # last-known stash — so /api/route for 11597504SUTTON__
        # failed once the 120s board cache expired, although
        # the train had been seen minutes before. A stashed row
        # must be used instead of raising, for any unknown CRS.
        row = copy.deepcopy(
            [s for s in self.payload.get("trainServices") or []
             if (s.get("serviceID") or s.get("serviceId"))
             == self.SERVICE][0])
        row["serviceID"] = "11597504ZZZZZZZ_"
        row["origin"] = [{"locationName": "Epsom", "crs": "EPS",
                          "assocIsCancelled": False}]
        row["destination"] = [{"locationName": "London Bridge",
                               "crs": "LBG",
                               "assocIsCancelled": False}]
        darwin._stash_last_known(row, "ZZZ", "Nowhere")
        darwin._ARRDEP_SERVICES.clear()
        darwin._darwin_cache = TTLCache()
        details = darwin.live_service_details("11597504ZZZZZZZ_")
        self.assertTrue(details.get("details_stale"))
        self.assertEqual(details["origin"], "Epsom")
        self.assertEqual(details["destination"], "London Bridge")
        self.assertEqual(len(details["calling_points"]), 19)

    def test_route_build_succeeds_from_last_known(self):
        # Full path: build_route must succeed (and flag the
        # payload) once the service has left the board, so the
        # page keeps refreshing instead of freezing / 502ing.
        from src import route
        first = route.build_route("uk", self.SERVICE)
        self.assertFalse(first.get("details_stale"))
        self.assertEqual(first["destination"], "London Victoria")
        self._drop_from_board()
        second = route.build_route("uk", self.SERVICE)
        self.assertTrue(second.get("details_stale"))
        self.assertTrue(second.get("details_as_of"))
        self.assertEqual(second["destination"], "London Victoria")
        self.assertIn("Live updates unavailable", second.get("note", ""))
        self.assertEqual(len(second["stations"]),
                         len(first["stations"]))
        # Freshly built: generated_at is now, not the last
        # board row's time.
        from datetime import datetime as _dt
        gen = _dt.fromisoformat(second["generated_at"])
        self.assertLess(abs((gen - _dt.now().astimezone()).total_seconds()),
                        120)


if __name__ == "__main__":
    unittest.main()
