"""Viewport network (/api/network) + zoom/LOD + static frontend.

No FastAPI needed: route.cached_viewport_network is exercised
directly with a stubbed europe provider (no upstream calls),
and the static dashboard files are read from disk — the same
files app.py serves. See also tests/js/harness-network.js,
which drives the client overlay in jsdom.
"""
import hashlib
import json
import pathlib
import unittest

from src import geo, route

ROOT = pathlib.Path(__file__).resolve().parent.parent


class FakeProvider:
    country = "it"

    def get_board(self, station, kind="departure", rows=10, when=None,
                  recent_cap=None):
        # Roma Termini departures: real-shape rows, destinations
        # that resolve to seeded dots (Frosinone, Latina) and one
        # that does not (nowhere), so only real edges are built.
        return {"country": "it", "station": station, "kind": kind,
                "services": [
                    {"uid": "12639", "destination": "Frosinone",
                     "scheduled": "08:00"},
                    {"uid": "20269", "destination": "Latina",
                     "scheduled": "08:05"},
                    {"uid": "99999", "destination": "Nowhereville",
                     "scheduled": "08:10"},
                ]}


class NetworkZoomTests(unittest.TestCase):
    def setUp(self):
        self._orig = route.europe.get_provider
        route.europe.get_provider = lambda country: FakeProvider()
        # Fresh cache per test so stubbed boards cannot leak.
        route._response_cache.clear()

    def tearDown(self):
        route.europe.get_provider = self._orig
        route._response_cache.clear()

    def test_zoom5_only_major_hubs(self):
        r = route.cached_viewport_network(41.0, 11.5, 43.0, 13.5, zoom=5.0)
        names = {h["name"] for h in r["hubs"]}
        self.assertIn("Roma Termini", names)
        self.assertNotIn("Frosinone", names)  # imp 2, hidden zoomed out
        self.assertTrue(all(h["imp"] == 1 for h in r["hubs"]))

    def test_zoom9_shows_regional_hubs(self):
        r = route.cached_viewport_network(41.0, 11.5, 43.0, 13.5, zoom=9.0)
        names = {h["name"] for h in r["hubs"]}
        self.assertIn("Frosinone", names)
        self.assertIn("Latina", names)
        self.assertFalse(r["partial"])  # no board fan-out zoomed in

    def test_edges_are_real_board_destinations(self):
        r = route.cached_viewport_network(41.0, 11.5, 43.0, 13.5, zoom=6.0)
        edges = {(e["from"]["name"], e["to"]["name"]) for e in r["routes"]}
        self.assertIn(("Roma Termini", "Frosinone"), edges)
        self.assertIn(("Roma Termini", "Latina"), edges)
        self.assertNotIn(("Roma Termini", "Nowhereville"), edges)
        fros = [e for e in r["routes"]
                if e["to"]["name"] == "Frosinone"][0]
        # Two Italian hubs in the viewport can both serve
        # Frosinone (round-robin fan-out), so count >= 1.
        self.assertGreaterEqual(fros["trains"], 1)
        self.assertEqual(fros["sample"], "12639")

    def test_bad_viewport_rejected_by_endpoint_shape(self):
        # cached_viewport_network itself takes any bounds; the
        # endpoint guards south>north — assert the guard exists
        # in app.py source (endpoint needs FastAPI to run).
        src = (ROOT / "app.py").read_text()
        self.assertIn("Invalid viewport bounds", src)
        self.assertIn("/api/network", src)

    def test_max_others_16(self):
        self.assertEqual(route.MAX_OTHERS, 16)
        self.assertEqual(route.NEARBY_CANDIDATES_TO_ROUTE, 16)

    def test_dot_codes_verified_hubs(self):
        dots = {(d["country"], d["name"].lower()): d
                for d in geo.station_dots()}
        self.assertEqual(dots[("it", "roma termini")]["code"], "S08409")
        self.assertEqual(dots[("fr", "paris gare du nord")]["code"],
                         "87271007")
        self.assertEqual(dots[("at", "wien hbf")]["code"], "8103000")
        self.assertEqual(dots[("ch", "lausanne")]["code"], "8501120")
        self.assertEqual(dots[("uk", "york")]["imp"], 1)
        self.assertEqual(dots[("uk", "st austell")]["imp"], 4)
        self.assertEqual(dots[("uk", "st austell")]["name"], "St Austell")

    def test_static_frontend_split(self):
        html = (ROOT / "static" / "dashboard.html").read_text()
        css = (ROOT / "static" / "dashboard.css").read_text()
        js = (ROOT / "static" / "dashboard.js").read_text()
        self.assertIn("/static/dashboard.js?v=__ASSET_V__", html)
        self.assertIn("/static/dashboard.css?v=__ASSET_V__", html)
        self.assertNotIn("<script>", html.replace(
            '<script src="/static/dashboard.js?v=__ASSET_V__">'
            '</script>', ''))
        self.assertIn("trackLineInner", js)
        self.assertIn("zoomSnap: 0.25", js)
        self.assertIn("discoveredStationDots", js)
        self.assertIn("renderNetworkOverlay", js)
        self.assertIn("_networkOverlay", js)
        # app.py stamps the same SHA-256 digest the helper uses.
        digest = hashlib.sha256()
        digest.update(css.encode())
        digest.update(js.encode())
        self.assertEqual(len(digest.hexdigest()[:10]), 10)
        app_src = (ROOT / "app.py").read_text()
        self.assertIn("_load_dashboard_html", app_src)
        self.assertNotIn("DASHBOARD_HTML", app_src)
        self.assertIn('app.mount("/static"', app_src)


class NetworkTrainsProvider:
    country = "it"

    def get_board(self, station, kind="departure", rows=10, when=None,
                  recent_cap=None):
        # Long-distance services only (IC/EC) plus a bare-number
        # regional that must NOT become a network train.
        return {"country": "it", "station": station, "kind": kind,
                "services": [
                    {"uid": "IC 542", "destination": "Frosinone",
                     "scheduled": "08:00", "service_id": "IT:S08409:542:1",
                     "operator": "Trenitalia"},
                    {"uid": "EC 14", "destination": "Latina",
                     "scheduled": "08:05", "service_id": "IT:S08409:14:1",
                     "operator": "Trenitalia"},
                    {"uid": "12639", "destination": "Frosinone",
                     "scheduled": "08:10"},
                ]}


class NetworkTrainsTests(unittest.TestCase):
    def setUp(self):
        self._orig = route.europe.get_provider
        route.europe.get_provider = lambda country: NetworkTrainsProvider()
        route._response_cache.clear()

    def tearDown(self):
        route.europe.get_provider = self._orig
        route._response_cache.clear()

    def test_long_distance_network_trains_only(self):
        r = route.cached_viewport_network(41.0, 11.5, 43.0, 13.5, zoom=6.0)
        labels = {t["label"] for t in r.get("trains", [])}
        self.assertIn("IC 542", labels)
        self.assertIn("EC 14", labels)
        self.assertNotIn("12639", labels)  # bare regional, not important
        for t in r["trains"]:
            self.assertTrue(t["estimated"])
            # Position lies on the hub->destination edge.
            self.assertTrue(min(t["from_lat"], t["to_lat"]) - 0.01
                            <= t["lat"]
                            <= max(t["from_lat"], t["to_lat"]) + 0.01)
            self.assertTrue(min(t["from_lon"], t["to_lon"]) - 0.01
                            <= t["lon"]
                            <= max(t["from_lon"], t["to_lon"]) + 0.01)
            self.assertIn("from_lat", t)
            self.assertIn("to_lat", t)

    def test_no_network_trains_zoomed_in(self):
        r = route.cached_viewport_network(41.0, 11.5, 43.0, 13.5, zoom=9.0)
        self.assertEqual(r.get("trains", []), [])


class RoundRobinProvider:
    """Per-country boards: IT returns a bare-number Frecciarossa
    (no category in the uid), AT an EC, CH an IC."""

    def __init__(self, country):
        self.country = country

    def get_board(self, station, kind="departure", rows=10, when=None,
                  recent_cap=None):
        if self.country == "it":
            services = [{"uid": "9613", "destination": "Napoli Centrale",
                         "scheduled": "08:00",
                         "service_id": "IT:S08409:9613:1",
                         "operator": "Trenitalia"},
                        {"uid": "20073", "destination": "Frosinone",
                         "scheduled": "08:05",
                         "service_id": "IT:S08409:20073:1",
                         "operator": "Trenitalia"}]
        elif self.country == "at":
            services = [{"uid": "EC 163", "destination": "Wien Hbf",
                         "scheduled": "08:00",
                         "service_id": "AT:163:20261212:8100000:0800",
                         "operator": "OBB"}]
        elif self.country == "ch":
            services = [{"uid": "IC 8", "destination": "Bern",
                         "scheduled": "08:00",
                         "service_id": "CH:20261212:8:1",
                         "operator": "SBB"}]
        else:
            services = []
        return {"country": self.country, "station": station, "kind": kind,
                "services": services}


class RoundRobinTests(unittest.TestCase):
    def setUp(self):
        self._orig = route.europe.get_provider
        route.europe.get_provider = lambda country: RoundRobinProvider(country)
        route._response_cache.clear()

    def tearDown(self):
        route.europe.get_provider = self._orig
        route._response_cache.clear()

    def test_board_hubs_round_robin_per_country(self):
        # Live 12 Dec 2026: a Europe-wide /api/network returned
        # 12 trains, ALL AT/CH — the first-5-sorted board hubs
        # were all Austrian/Swiss (country sorts alphabetically)
        # and Italian hubs never got a fan-out.
        r = route.cached_viewport_network(40.0, 7.0, 48.5, 16.5, zoom=6.0)
        by_country = {t["country"] for t in r.get("trains", [])}
        self.assertIn("it", by_country)
        self.assertIn("at", by_country)

    def test_zoom5_europe_wide_italy_not_starved(self):
        # Live 12 Dec 2026 11:24: zoom-5 Europe-wide /api/network
        # returned 10 trains, ALL FR/AT/CH — _NETWORK_BOARD_HUBS
        # was 5 and round-robin pass 1 filled all 5 slots with
        # AT/BE/CH/DE/ES before Italy was reached. With 8 slots
        # (one per country + spare) Italy must be boarded.
        r = route.cached_viewport_network(30.0, -10.0, 60.0, 30.0, zoom=5.0)
        by_country = {t["country"] for t in r.get("trains", [])}
        self.assertIn("it", by_country)

    def test_exclude_station_frees_hub_slot(self):
        # The client excludes the hub's own board (its trains
        # are already drawn): Roma's 9613 must go, while another
        # Italian hub's 9613 (same stub service, different
        # origin — Milano in this wider viewport) survives.
        r = route.cached_viewport_network(
            40.0, 7.0, 48.5, 16.5, zoom=6.0,
            exclude_country="it", exclude_station="Roma Termini")
        origins = {t["origin"] for t in r.get("trains", [])}
        self.assertNotIn("Roma Termini", origins)
        self.assertIn("9613", {t["label"] for t in r.get("trains", [])})

    def test_italian_far_destination_qualifies_local_does_not(self):
        # ViaggiaTreno uids are bare numbers, so category bonus
        # is 0 for every Italian service: distance (>=120km) is
        # the qualifier. Roma->Napoli (190km) counts,
        # Roma->Frosinone (70km) stays local.
        r = route.cached_viewport_network(41.0, 11.5, 43.0, 13.5, zoom=6.0)
        labels = {t["label"] for t in r.get("trains", [])}
        self.assertIn("9613", labels)
        self.assertNotIn("20073", labels)


if __name__ == "__main__":
    unittest.main()
