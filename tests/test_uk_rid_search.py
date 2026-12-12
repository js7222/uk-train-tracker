"""UK train-number (Darwin RID) search regressions (12 Dec 2026).

James typed 11587640 in the search box and got "No stations
matching '11587640'", even though the train was on screen below
(Bedford -> Brighton, Thameslink, Three Bridges board 17:28).
Two causes: the client only treated up to 6 digits as a train
number, and the server had no UK train lookup at all
(/api/train-search excluded uk, and live_service_details could
not resolve a bare RID without its board-suffix TIPLOC).
Uses the real Three Bridges board row for 11587640 (captured
17:28, tests/fixtures/darwin-tbd-deps-1729.json) rebuilt as the
raw Darwin service it came from. No network: urlopen is stubbed.
"""
import json
import os
import sys
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from src import darwin  # noqa: E402
from src.cache import TTLCache  # noqa: E402

# Raw Darwin service for 11587640THBDGS__ as it appears on the
# Three Bridges board: Thameslink Bedford -> Brighton, std 17:42
# at Three Bridges, platform 5, on time.
RAW_11587640 = {
    "serviceID": "11587640THBDGS__",
    "std": "17:42", "etd": "On time",
    "operator": "Thameslink", "platform": "5",
    "isCancelled": False,
    "origin": [{"locationName": "Bedford", "crs": "BDM"}],
    "destination": [{"locationName": "Brighton", "crs": "BTN"}],
    "previousCallingPoints": [{"callingPoint": [
        {"locationName": "Bedford", "crs": "BDM",
         "st": "16:59", "et": "On time"},
        {"locationName": "Luton", "crs": "LUT",
         "st": "17:18", "et": "On time"},
        {"locationName": "St Albans City", "crs": "SAC",
         "st": "17:31", "et": "On time"},
    ]}],
    "subsequentCallingPoints": [{"callingPoint": [
        {"locationName": "Brighton", "crs": "BTN",
         "st": "18:10", "et": "On time"},
    ]}],
}
RAW_BOARD_TBD = {
    "crs": "TBD", "locationName": "Three Bridges",
    "generatedAt": "2026-12-12T17:28:29+00:00",
    "trainServices": [RAW_11587640],
}


class _FakeResp:
    def __init__(self, payload):
        self._body = json.dumps(payload).encode()

    def read(self):
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class RidSearchTestCase(unittest.TestCase):
    def setUp(self):
        self._old_key = os.environ.get("DARWIN_API_KEY")
        os.environ["DARWIN_API_KEY"] = "test-key-never-real"
        self._old_cache = darwin._darwin_cache
        darwin._darwin_cache = TTLCache()
        darwin._ARRDEP_SERVICES.clear()
        darwin._LAST_KNOWN_DETAILS.clear()
        self.calls = []

        def fake_urlopen(req, timeout=None):
            self.calls.append(req.full_url
                              if hasattr(req, "full_url") else str(req))
            return _FakeResp(RAW_BOARD_TBD)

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

    def _seed_board_cache(self):
        darwin._arrdep_cache_service(RAW_11587640, "TBD",
                                     "Three Bridges")

    def test_search_rid_from_recent_board(self):
        # James's exact case: 11587640 on the Three Bridges board.
        self._seed_board_cache()
        out = darwin.search_train("11587640")
        self.assertEqual(len(out), 1, out)
        row = out[0]
        self.assertEqual(row["service_id"], "11587640THBDGS__")
        self.assertEqual(row["uid"], "11587640")
        self.assertEqual(row["country"], "uk")
        self.assertEqual(row["origin"], "Bedford")
        self.assertEqual(row["destination"], "Brighton")
        self.assertEqual(row["scheduled"], "17:42")
        self.assertEqual(row["operator"], "Thameslink")
        self.assertFalse(row["cancelled"])

    def test_search_rid_from_last_known_stash(self):
        # Train long off its board: the 4h stash still resolves it.
        darwin._stash_last_known(RAW_11587640, "TBD",
                                 "Three Bridges")
        out = darwin.search_train("11587640")
        self.assertEqual(len(out), 1, out)
        self.assertEqual(out[0]["service_id"], "11587640THBDGS__")

    def test_search_rid_unseen_without_hint_returns_empty(self):
        # Darwin has no service-by-RID endpoint: an RID never
        # seen on a board cannot be invented.
        self.assertEqual(darwin.search_train("11587640"), [])
        self.assertEqual(self.calls, [])

    def test_search_rid_with_board_hint_fetches_that_board(self):
        # Cold server, user on the Three Bridges board: the hint
        # board is fetched and the RID resolves from it.
        out = darwin.search_train("11587640", station="TBD")
        self.assertEqual(len(out), 1, out)
        self.assertEqual(out[0]["destination"], "Brighton")
        self.assertTrue(any("TBD" in c for c in self.calls),
                        self.calls)

    def test_search_non_rid_returns_empty(self):
        self._seed_board_cache()
        self.assertEqual(darwin.search_train("123"), [])
        self.assertEqual(darwin.search_train("RJ 84"), [])
        self.assertEqual(darwin.search_train("1A23"), [])
        self.assertEqual(darwin.search_train(""), [])

    def test_live_details_bare_rid_resolves(self):
        self._seed_board_cache()
        details = darwin.live_service_details("11587640")
        self.assertEqual(details["service_id"], "11587640THBDGS__")
        self.assertEqual(details["origin"], "Bedford")
        self.assertEqual(details["destination"], "Brighton")

    def test_live_details_unknown_rid_plain_error(self):
        with self.assertRaises(RuntimeError) as ctx:
            darwin.live_service_details("99999999")
        self.assertIn("99999999", str(ctx.exception))
        self.assertIn("station board", str(ctx.exception))

    def test_live_details_full_service_id_unchanged(self):
        # Full IDs keep the old path (board station from TIPLOC).
        self._seed_board_cache()
        details = darwin.live_service_details("11587640THBDGS__")
        self.assertEqual(details["origin"], "Bedford")


if __name__ == "__main__":
    unittest.main()
