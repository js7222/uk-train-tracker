"""Board resilience server side (Lecce intermittent failures,
6 Dec 2026): upstream JSON retry on timeout/5xx, and a
board-level stale-while-revalidate cache in app.py so a cold
upstream failure serves the last good board instead of 502."""
import io
import importlib.util
import json
import os
import sys
import unittest
import urllib.error
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from src import europe  # noqa: E402


class _Resp:
    status = 200

    def __init__(self, payload):
        self._body = json.dumps(payload).encode()

    def read(self):
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


class TestGetJsonRetry(unittest.TestCase):
    def test_retry_on_timeout_then_success(self):
        calls = []

        def fake_urlopen(req, timeout=None):
            calls.append(timeout)
            if len(calls) == 1:
                raise urllib.error.URLError(TimeoutError("timed out"))
            return _Resp([{"ok": 1}])

        with mock.patch.object(europe.urllib.request, "urlopen",
                               fake_urlopen):
            out = europe._get_json("http://x/board", "ViaggiaTreno",
                                   timeout=9, retries=1)
        self.assertEqual(out, [{"ok": 1}])
        self.assertEqual(len(calls), 2)

    def test_retry_on_502_then_success(self):
        calls = []

        def fake_urlopen(req, timeout=None):
            calls.append(1)
            if len(calls) == 1:
                raise urllib.error.HTTPError(
                    "http://x/board", 502, "Bad Gateway", {},
                    io.BytesIO(b"upstream busy"))
            return _Resp([])

        with mock.patch.object(europe.urllib.request, "urlopen",
                               fake_urlopen):
            out = europe._get_json("http://x/board", "ViaggiaTreno",
                                   timeout=9, retries=1)
        self.assertEqual(out, [])
        self.assertEqual(len(calls), 2)

    def test_no_retry_on_404(self):
        calls = []

        def fake_urlopen(req, timeout=None):
            calls.append(1)
            raise urllib.error.HTTPError(
                "http://x/board", 404, "Not Found", {},
                io.BytesIO(b"nope"))

        with mock.patch.object(europe.urllib.request, "urlopen",
                               fake_urlopen):
            with self.assertRaises(RuntimeError):
                europe._get_json("http://x/board", "ViaggiaTreno",
                                 timeout=9, retries=1)
        self.assertEqual(len(calls), 1)


@unittest.skipUnless(importlib.util.find_spec("fastapi"),
                     "fastapi not installed (CI python is stdlib-only; "
                     "run with the app venv to exercise app.py)")
class TestBoardLevelCache(unittest.TestCase):
    """app._europe_board: 60s SWR + coalescing at board level;
    upstream failure after hard expiry still serves last good
    board within the stale window instead of 502."""

    def setUp(self):
        import app as app_module
        self.app = app_module
        self.app._board_cache.clear()
        # Never write real history snapshots from a unit test.
        patcher = mock.patch.object(self.app.history, "record_board")
        patcher.start()
        self.addCleanup(patcher.stop)
        self.board = {"station_name": "LECCE", "country": "it",
                      "kind": "departure",
                      "services": [{"uid": "8809"}]}

    def test_board_cached_and_coalesced(self):
        provider = mock.Mock(country="it")
        provider.get_board.return_value = self.board
        with mock.patch.object(europe, "get_provider",
                               return_value=provider):
            first = self.app._europe_board("it", "S11145",
                                           "departure", 30)
            second = self.app._europe_board("it", "S11145",
                                            "departure", 30)
        self.assertEqual(first["services"][0]["uid"], "8809")
        self.assertEqual(second["services"][0]["uid"], "8809")
        self.assertEqual(provider.get_board.call_count, 1)

    def test_stale_board_served_when_upstream_fails(self):
        provider = mock.Mock(country="it")
        provider.get_board.return_value = self.board
        with mock.patch.object(europe, "get_provider",
                               return_value=provider):
            self.app._europe_board("it", "S11145", "departure", 30)
            # Age past soft TTL but inside stale window: served
            # immediately even though upstream now fails.
            for entry in self.app._board_cache._entries.values():
                entry.soft_expires -= 3600
            provider.get_board.side_effect = RuntimeError(
                "ViaggiaTreno HTTP 502")
            out = self.app._europe_board("it", "S11145",
                                         "departure", 30)
        self.assertEqual(out["services"][0]["uid"], "8809")

    def test_cold_failure_is_502_with_detail(self):
        provider = mock.Mock(country="it")
        provider.get_board.side_effect = RuntimeError(
            "ViaggiaTreno HTTP 502: busy")
        with mock.patch.object(europe, "get_provider",
                               return_value=provider):
            out = self.app._europe_board("it", "S11145",
                                         "departure", 30)
        self.assertEqual(out.status_code, 502)
        body = json.loads(out.body)
        self.assertIn("502", body["error"])


if __name__ == "__main__":
    unittest.main()
