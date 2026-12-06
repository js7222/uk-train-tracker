"""Cache regressions: SWR, coalescing, thin/empty never cached,
failures never evict usable stale (8419/9584, 6 Dec 2026)."""
import os
import sys
import threading
import time
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from src.cache import TTLCache  # noqa: E402


class TestTTLCache(unittest.TestCase):
    def test_fresh_hit_no_refetch(self):
        cache = TTLCache()
        calls = []
        fetch = lambda: calls.append(1) or "v1"  # noqa: E731
        self.assertEqual(cache.get_or_fetch("k", 60, fetch), "v1")
        self.assertEqual(cache.get_or_fetch("k", 60, fetch), "v1")
        self.assertEqual(len(calls), 1)

    def test_stale_served_immediately_and_refreshed_behind(self):
        cache = TTLCache()
        cache.put("k", 0.05, "old", stale_ttl=60)
        time.sleep(0.08)
        started = time.monotonic()
        value = cache.get_or_fetch(
            "k", 60, lambda: time.sleep(0.3) or "new",
            stale_ttl=60)
        self.assertEqual(value, "old")
        self.assertLess(time.monotonic() - started, 0.2)
        time.sleep(0.45)
        self.assertEqual(cache.get("k"), "new")

    def test_thin_result_never_cached(self):
        # should_cache veto: degraded nearby (others<4) is
        # returned once, next call retries upstream.
        cache = TTLCache()
        results = iter([{"others": [1]}, {"others": [1, 2, 3, 4]}])
        fetch = lambda: next(results)  # noqa: E731
        should = lambda v: len(v["others"]) >= 4  # noqa: E731
        first = cache.get_or_fetch("nb", 90, fetch,
                                   should_cache=should)
        self.assertEqual(len(first["others"]), 1)
        second = cache.get_or_fetch("nb", 90, fetch,
                                    should_cache=should)
        self.assertEqual(len(second["others"]), 4)
        third = cache.get_or_fetch("nb", 90, fetch,
                                   should_cache=should)
        self.assertEqual(len(third["others"]), 4)

    def test_degraded_refresh_keeps_fuller_stale(self):
        cache = TTLCache()
        cache.put("nb", 0.05, {"others": [1, 2, 3, 4, 5]},
                  stale_ttl=60)
        time.sleep(0.08)
        value = cache.get_or_fetch(
            "nb", 90, lambda: {"others": [1]}, stale_ttl=60,
            should_cache=lambda v: len(v["others"]) >= 4)
        self.assertEqual(len(value["others"]), 5)
        time.sleep(0.2)
        # Background degraded refresh must not replace fuller.
        again = cache.get_or_fetch(
            "nb", 90, lambda: {"others": [1]}, stale_ttl=60,
            should_cache=lambda v: len(v["others"]) >= 4)
        self.assertEqual(len(again["others"]), 5)

    def test_failure_never_cached_and_stale_survives(self):
        cache = TTLCache()

        def boom():
            raise RuntimeError("upstream down")

        with self.assertRaises(RuntimeError):
            cache.get_or_fetch("k", 60, boom)
        self.assertEqual(cache.get_or_fetch("k", 60, lambda: "ok"),
                         "ok")
        cache.put("s", 0.05, "stale", stale_ttl=60)
        time.sleep(0.08)
        self.assertEqual(
            cache.get_or_fetch("s", 60, boom, stale_ttl=60),
            "stale")
        time.sleep(0.15)
        self.assertEqual(
            cache.get_or_fetch("s", 60, boom, stale_ttl=60),
            "stale")

    def test_concurrent_miss_coalesces(self):
        cache = TTLCache()
        calls = []

        def fetch():
            calls.append(1)
            time.sleep(0.25)
            return "v"

        out = []
        threads = [threading.Thread(
            target=lambda: out.append(
                cache.get_or_fetch("k", 60, fetch)))
            for _ in range(6)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(out, ["v"] * 6)
        self.assertEqual(len(calls), 1)

    def test_anchor_keys_distinct(self):
        cache = TTLCache()
        cache.put(("route", "it", "X", None), 60, "live")
        cache.put(("route", "it", "X", 123), 60, "replay")
        self.assertEqual(cache.get(("route", "it", "X", None)),
                         "live")
        self.assertEqual(cache.get(("route", "it", "X", 123)),
                         "replay")


if __name__ == "__main__":
    unittest.main()
