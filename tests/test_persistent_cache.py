"""Persistent cache (Upstash) tests: restart round-trip with zero
upstream calls, TTL expiry, fail-open fallback, debounce, caps.

Fake Upstash = local HTTP server speaking the REST protocol
(POST ["GET"/"SET", ...] with Bearer auth), so the real
UpstashREST client is exercised end to end.
"""
import json
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

from src.cache import TTLCache
from src.persistent_cache import (CachePersister, UpstashREST,
                                  decode_snapshot, encode_snapshot)


class FakeUpstash:
    def __init__(self):
        self.data = {}
        self.calls = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                body = json.loads(self.rfile.read(
                    int(self.headers["Content-Length"])))
                outer.calls.append(body)
                if self.headers.get("Authorization") != "Bearer test-token":
                    self._reply(401, {"error": "unauthorized"})
                    return
                cmd = body[0]
                if cmd == "GET":
                    self._reply(200, {"result": outer.data.get(body[1])})
                elif cmd == "SET":
                    outer.data[body[1]] = body[2]
                    self._reply(200, {"result": "OK"})
                else:
                    self._reply(400, {"error": "bad command"})

            def _reply(self, code, payload):
                raw = json.dumps(payload).encode()
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        self.server = HTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever,
                                       daemon=True)
        self.thread.start()
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"

    def stop(self):
        self.server.shutdown()


def make_persister(fake):
    return CachePersister(store=UpstashREST(fake.url, "test-token"),
                          flush_interval=0.05)


class RestartRoundTripTest(unittest.TestCase):
    def setUp(self):
        self.fake = FakeUpstash()
        self.addCleanup(self.fake.stop)

    def test_restart_serves_board_zero_upstream(self):
        # Process 1: fetch a board (1 upstream call), flush.
        upstream_calls = []

        def fetch_board():
            upstream_calls.append(1)
            return {"station_name": "LECCE",
                    "services": [{"uid": "4424"}]}

        cache1 = TTLCache()
        p1 = make_persister(self.fake)
        p1.register("boards", cache1)
        board = cache1.get_or_fetch(
            ("it", "S11145", "departure"), 90, fetch_board,
            stale_ttl=900)
        self.assertEqual(board["services"][0]["uid"], "4424")
        self.assertEqual(p1.flush(), 1)
        self.assertIn("train-tracker:cache:v1:boards", self.fake.data)

        # Process 2 (restart): fresh cache, load, same request must
        # not touch upstream at all.
        cache2 = TTLCache()
        p2 = make_persister(self.fake)
        p2.register("boards", cache2)
        self.assertEqual(p2.load_all(), 1)

        def forbidden_fetch():
            raise AssertionError("upstream called after restart")

        restored = cache2.get_or_fetch(
            ("it", "S11145", "departure"), 90, forbidden_fetch,
            stale_ttl=900)
        self.assertEqual(restored["station_name"], "LECCE")
        self.assertEqual(len(upstream_calls), 1)

    def test_stale_entry_restored_and_bg_refreshes(self):
        # Stored 200s ago with soft 90 / hard 990: restored stale,
        # served instantly, background refresh replaces it.
        old = time.time() - 200
        packed = encode_snapshot(
            [(("it", "S11145"), old, 90.0, 990.0, {"v": "old"})],
            512 * 1024)
        self.fake.data["train-tracker:cache:v1:boards"] = packed
        cache = TTLCache()
        p = make_persister(self.fake)
        p.register("boards", cache)
        self.assertEqual(p.load_all(), 1)
        refreshed = threading.Event()

        def fetch():
            refreshed.set()
            return {"v": "new"}

        value = cache.get_or_fetch(("it", "S11145"), 90, fetch,
                                   stale_ttl=900)
        self.assertEqual(value, {"v": "old"})  # stale instantly
        self.assertTrue(refreshed.wait(2))
        for _ in range(50):
            if cache.get(("it", "S11145")) == {"v": "new"}:
                break
            time.sleep(0.02)
        self.assertEqual(cache.get(("it", "S11145")), {"v": "new"})

    def test_hard_expired_entries_dropped(self):
        old = time.time() - 2000
        packed = encode_snapshot(
            [("k", old, 90.0, 990.0, {"v": 1})], 512 * 1024)
        self.assertEqual(decode_snapshot(packed), [])

    def test_existing_entry_wins_over_snapshot(self):
        packed = encode_snapshot(
            [("k", time.time(), 90.0, 990.0, {"v": "snapshot"})],
            512 * 1024)
        self.fake.data["train-tracker:cache:v1:boards"] = packed
        cache = TTLCache()
        cache.put("k", 90, {"v": "live"})
        p = make_persister(self.fake)
        p.register("boards", cache)
        self.assertEqual(p.load_all(), 0)
        self.assertEqual(cache.get("k"), {"v": "live"})


class FallbackTest(unittest.TestCase):
    def test_unconfigured_is_memory_only(self):
        p = CachePersister(store=UpstashREST("", ""))
        cache = TTLCache()
        p.register("boards", cache)
        cache.put("k", 90, {"v": 1})
        self.assertFalse(p.configured())
        self.assertEqual(p.flush(), 0)
        self.assertEqual(p.load_all(), 0)
        self.assertEqual(cache.get("k"), {"v": 1})

    def test_upstash_down_never_raises(self):
        p = CachePersister(
            store=UpstashREST("http://127.0.0.1:1", "test-token"))
        cache = TTLCache()
        p.register("boards", cache)
        cache.put("k", 90, {"v": 1})
        self.assertEqual(p.flush(), 0)       # stays dirty, no raise
        self.assertEqual(p.load_all(), 0)
        self.assertGreaterEqual(p.stats["flush_errors"], 1)

    def test_corrupt_snapshot_ignored(self):
        self.assertEqual(decode_snapshot("not-base64!!"), [])
        self.assertEqual(decode_snapshot(None), [])


class DebounceAndCapTest(unittest.TestCase):
    def setUp(self):
        self.fake = FakeUpstash()
        self.addCleanup(self.fake.stop)

    def test_burst_costs_one_write(self):
        cache = TTLCache()
        p = make_persister(self.fake)
        p.register("boards", cache)
        for i in range(50):
            cache.put(f"k{i}", 90, {"v": i})
        self.assertEqual(p.flush(), 1)
        sets = [c for c in self.fake.calls if c[0] == "SET"]
        self.assertEqual(len(sets), 1)
        # Redis TTL present so dead snapshots self-clean.
        self.assertEqual(sets[0][3], "EX")

    def test_payload_cap_keeps_newest(self):
        import base64
        import os
        entries = [(f"k{i}", time.time(), 90.0, 990.0,
                    {"blob": base64.b64encode(os.urandom(1500)).decode()})
                   for i in range(100)]
        packed = encode_snapshot(entries, max_bytes=8192)
        self.assertIsNotNone(packed)
        self.assertLessEqual(len(packed), 8192)
        keys = [k for k, *_ in decode_snapshot(packed)]
        self.assertIn("k99", keys)
        self.assertNotIn("k0", keys)

    def test_non_json_values_skipped(self):
        entries = [("ok", time.time(), 90.0, 990.0, {"v": 1}),
                   ("bad", time.time(), 90.0, 990.0, object())]
        packed = encode_snapshot(entries, 512 * 1024)
        keys = [k for k, *_ in decode_snapshot(packed)]
        self.assertEqual(keys, ["ok"])


if __name__ == "__main__":
    unittest.main()
