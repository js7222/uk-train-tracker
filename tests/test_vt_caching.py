"""ViaggiaTreno caching audit (James, 6 Dec 2026: cache Trenitalia
data to avoid constantly spamming them).

Stub-counts upstream calls for a typical session — station view
(departures+arrivals) refreshed every 30s for 5 minutes, the same
train's route details each refresh, repeated station/train search —
and asserts refresh-phase upstream traffic drops >=70% versus the
pre-audit behaviour (minute-bucketed board slices = cold fetch every
minute, 60s details, 60s train search).

Also: negative caching, 403/429 circuit-breaker pause serving
stale, and the <=4 concurrent ViaggiaTreno burst cap.
"""
import io
import json
import os
import sys
import threading
import time
import unittest
import urllib.error
from datetime import datetime, timedelta
from unittest import mock
from zoneinfo import ZoneInfo

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from src import cache as cache_mod  # noqa: E402
from src import europe  # noqa: E402

ROME = ZoneInfo("Europe/Rome")


class _FakeClock:
    def __init__(self):
        self.now = 1_000_000.0

    def monotonic(self):
        return self.now

    def advance(self, seconds):
        self.now += seconds


def _slice_payload(station, kind, anchor):
    """One train 20 min after the anchor, one 10 min before."""
    def item(offset_min, number):
        sched = anchor + timedelta(minutes=offset_min)
        ms = int(sched.timestamp() * 1000)
        return {
            "numeroTreno": number,
            "codOrigine": station, "origine": "Roma Termini",
            "codDestinazione": "S01700",
            "destinazione": "Milano Centrale",
            "orarioPartenza": ms, "orarioArrivo": ms,
            "dataPartenzaTreno": int(
                anchor.replace(hour=0, minute=0, second=0,
                               microsecond=0).timestamp() * 1000),
            "ritardo": 0, "provvedimento": 0,
        }
    return [item(-10, 9001), item(20, 9002)]


class TestSessionUpstreamCounts(unittest.TestCase):
    def setUp(self):
        europe._upstream_cache.clear()
        if hasattr(europe, "_vt_reset_pause"):
            europe._vt_reset_pause()
        self.clock = _FakeClock()
        self.calls = []
        self.lock = threading.Lock()
        anchor0 = datetime(2026, 12, 6, 14, 0, tzinfo=ROME)
        self.anchor0 = anchor0

        def fake_get_json(url, label, headers=None, timeout=None,
                          retries=0):
            with self.lock:
                self.calls.append(url)
            if "cercaStazione" in url:
                return [{"id": "S08409", "nomeBreve": "ROMA Termini"}]
            if "cercaNumeroTreno" in url:
                return [{"codOrigine": "S08409",
                         "dataPartenza": int(anchor0.replace(
                             hour=0, minute=0, second=0,
                             microsecond=0).timestamp() * 1000),
                         "origine": "Roma Termini",
                         "destinazione": "Milano Centrale"}]
            if "andamentoTreno" in url:
                ms = int(anchor0.timestamp() * 1000)
                return {"fermate": [
                    {"stazione": "Roma Termini", "id": "S08409",
                     "programmata": ms, "ritardo": 0},
                    {"stazione": "Milano Centrale", "id": "S01700",
                     "programmata": ms + 3 * 3600 * 1000,
                     "ritardo": 0}]}
            kind = "arrival" if "/arrivi/" in url else "departure"
            return _slice_payload("S08409", kind, anchor0)

        self.fake = fake_get_json
        self.provider = europe.ItalyProvider()
        # Scotty merge is Austria, not ViaggiaTreno: isolate counts.
        self.provider._merge_cross_border = (
            lambda station, name, kind, services, anchor, rows, cap,
            to: services)

    def _settle(self):
        # Let coalesced background refreshes land (they count as
        # upstream calls too — that is the point of counting).
        for _ in range(50):
            with europe._upstream_cache._lock:
                if not europe._upstream_cache._inflight:
                    return
            time.sleep(0.02)

    def test_refresh_session_upstream_reduction(self):
        sid = "IT:S08409:9002:%d" % int(
            self.anchor0.replace(hour=0, minute=0, second=0,
                                 microsecond=0).timestamp() * 1000)
        with mock.patch.object(europe, "_get_json", self.fake), \
                mock.patch.object(cache_mod, "time", self.clock):
            # Initial load.
            for kind in ("departure", "arrival"):
                self.provider.get_board("S08409", kind=kind, rows=30,
                                        when=self.anchor0)
            self.provider.get_service_details(sid)
            self.provider.search_stations("Roma")
            self.provider.search_train("9002")
            self._settle()
            initial = len(self.calls)
            # 10 refreshes, 30s apart (5 minutes of page refresh).
            for step in range(1, 11):
                self.clock.advance(30)
                anchor = self.anchor0 + timedelta(seconds=30 * step)
                for kind in ("departure", "arrival"):
                    self.provider.get_board("S08409", kind=kind,
                                            rows=30, when=anchor)
                self.provider.get_service_details(sid)
                self.provider.search_stations("Roma")
                self.provider.search_train("9002")
                self._settle()
        refresh_calls = len(self.calls) - initial
        by_kind = {}
        for url in self.calls[initial:]:
            for tag in ("partenze", "arrivi", "andamentoTreno",
                        "cercaStazione", "cercaNumeroTreno"):
                if tag in url:
                    by_kind[tag] = by_kind.get(tag, 0) + 1
        print(f"\nVT session: initial={initial} "
              f"refresh(10x30s)={refresh_calls} {by_kind}")
        # Pre-audit refresh phase: board slices re-fetched every
        # minute (2 slices x 2 kinds x 5 min = 20), details every
        # 60s (5), train search every 60s (5) = ~30 upstream
        # calls. Target >=70% reduction -> <=9.
        self.assertLessEqual(refresh_calls, 9,
                             f"refresh upstream calls {by_kind}")


class TestNegativeCaching(unittest.TestCase):
    def setUp(self):
        europe._upstream_cache.clear()
        if hasattr(europe, "_vt_reset_pause"):
            europe._vt_reset_pause()

    def test_empty_station_search_negative_cached_short(self):
        calls = []

        def fake(url, label, headers=None, timeout=None, retries=0):
            calls.append(url)
            return []

        provider = europe.ItalyProvider()
        with mock.patch.object(europe, "_get_json", fake):
            self.assertEqual(provider.search_stations("Zzzqq"), [])
            self.assertEqual(provider.search_stations("Zzzqq"), [])
        # One upstream call, negative-cached (not re-asked).
        self.assertEqual(len(calls), 1)

    def test_unknown_train_error_negative_cached(self):
        calls = []

        def fake(url, label, headers=None, timeout=None, retries=0):
            calls.append(url)
            raise RuntimeError(
                "ViaggiaTreno returned no data (HTTP 204)")

        provider = europe.ItalyProvider()
        sid = "IT:S08409:99999:1796511600000"
        with mock.patch.object(europe, "_get_json", fake):
            for _ in range(3):
                with self.assertRaises(RuntimeError):
                    provider.get_service_details(sid)
        self.assertEqual(len(calls), 1)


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


class TestRateLimitBackoff(unittest.TestCase):
    def setUp(self):
        europe._upstream_cache.clear()
        if hasattr(europe, "_vt_reset_pause"):
            europe._vt_reset_pause()

    def tearDown(self):
        if hasattr(europe, "_vt_reset_pause"):
            europe._vt_reset_pause()

    def test_429_pauses_upstream_and_serves_stale(self):
        calls = []

        def fake_urlopen(req, timeout=None):
            calls.append(req.full_url)
            if len(calls) == 1:
                return _Resp([{"ok": 1}])
            raise urllib.error.HTTPError(
                req.full_url, 429, "Too Many Requests", {},
                io.BytesIO(b"slow down"))

        url = europe.ItalyProvider.base + "/partenze/S08409/x"
        with mock.patch.object(europe.urllib.request, "urlopen",
                               fake_urlopen):
            first = europe._upstream_cache.get_or_fetch(
                ("k429",), 0.05,
                lambda: europe._get_json(url, "ViaggiaTreno",
                                         headers={"User-Agent":
                                                  europe.UA_IT}),
                stale_ttl=0.05)
            self.assertEqual(first, [{"ok": 1}])
            time.sleep(0.15)  # hard-expired: next fetch is sync
            # 429 -> pause; stale value served, not an error.
            second = europe._upstream_cache.get_or_fetch(
                ("k429",), 60,
                lambda: europe._get_json(url, "ViaggiaTreno",
                                         headers={"User-Agent":
                                                  europe.UA_IT}),
                stale_ttl=900)
            self.assertEqual(second, [{"ok": 1}])
            self.assertEqual(len(calls), 2)
            # Paused: further VT calls fail fast WITHOUT upstream.
            with self.assertRaises(RuntimeError):
                europe._get_json(url, "ViaggiaTreno",
                                 headers={"User-Agent": europe.UA_IT})
            self.assertEqual(len(calls), 2)

    def test_vt_concurrency_capped_at_four(self):
        active = {"now": 0, "peak": 0}
        lock = threading.Lock()

        def fake_urlopen(req, timeout=None):
            with lock:
                active["now"] += 1
                active["peak"] = max(active["peak"], active["now"])
            time.sleep(0.1)
            with lock:
                active["now"] -= 1
            return _Resp([])

        url = europe.ItalyProvider.base + "/partenze/S08409/x"
        with mock.patch.object(europe.urllib.request, "urlopen",
                               fake_urlopen):
            threads = [threading.Thread(
                target=lambda: europe._get_json(
                    url, "ViaggiaTreno",
                    headers={"User-Agent": europe.UA_IT}))
                for _ in range(10)]
            for t in threads:
                t.start()
            for t in threads:
                t.join()
        self.assertLessEqual(active["peak"], 4)


if __name__ == "__main__":
    unittest.main()
