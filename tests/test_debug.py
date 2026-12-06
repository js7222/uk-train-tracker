"""Debug log/endpoint: shape, ring cap, no secret leakage."""
import json
import unittest

from src import debug_log


class DebugLogTests(unittest.TestCase):
    def setUp(self):
        debug_log.clear()

    def test_ring_cap_200(self):
        for i in range(350):
            debug_log.log_event("test", f"event {i}")
        snap = debug_log.snapshot()
        self.assertLessEqual(len(debug_log._events), 200)
        self.assertEqual(snap["recent_log"][-1]["message"], "event 349")

    def test_no_secret_leakage(self):
        debug_log.log_event("x", "call token=abc123secret key: hunter2",
                            token="abc123secret", password="hunter2")
        debug_log.upstream_call("example.com", "/path", 12,
                                error="Authorization: Bearer xyzsecret")
        blob = json.dumps(debug_log.snapshot())
        for secret in ("abc123secret", "hunter2", "xyzsecret"):
            self.assertNotIn(secret, blob)

    def test_snapshot_shape(self):
        debug_log.upstream_call("www.viaggiatreno.it", "/partenze", 42,
                                status=200)
        debug_log.upstream_call("www.viaggiatreno.it", "/arrivi", 99,
                                status=429, error="HTTPError: 429")
        snap = debug_log.snapshot(cache_stats={"boards": {"entries": 1}},
                                  persistence={"configured": False})
        self.assertTrue(snap["ok"])
        self.assertGreaterEqual(snap["uptime_seconds"], 0)
        up = snap["upstream"]["www.viaggiatreno.it"]
        self.assertEqual((up["calls"], up["errors"]), (2, 1))
        self.assertIn("429", up["last_error"])
        self.assertEqual(snap["cache"]["boards"]["entries"], 1)
        self.assertFalse(snap["persistence"]["configured"])


class DebugEndpointTests(unittest.TestCase):
    def test_endpoint_shape(self):
        try:
            from fastapi.testclient import TestClient
        except Exception:
            self.skipTest("fastapi testclient unavailable")
        import app as app_module
        client = TestClient(app_module.app)
        r = client.get("/api/debug")
        self.assertEqual(r.status_code, 200)
        body = r.json()
        for key in ("ok", "uptime_seconds", "upstream", "cache",
                    "persistence", "recent_log", "event_counts"):
            self.assertIn(key, body)
        self.assertIn("boards", body["cache"])
        blob = json.dumps(body).lower()
        for word in ("darwin_api_key", "upstash_redis_rest_token",
                     "authorization"):
            self.assertNotIn(word, blob)


if __name__ == "__main__":
    unittest.main()
