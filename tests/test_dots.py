"""Station-dots dataset regressions: dense sourced dots,
importance tiers by zoom, Ancona/Pescara present and clickable
(code or resolvable name), no invented/duplicate places."""
import importlib.util
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from src import geo  # noqa: E402


class TestStationDots(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dots = geo.station_dots()

    def test_dense_dataset(self):
        # 955 sourced stations at e8800af; guard against a
        # regression to the sparse 279-dot set (only Ancona
        # showed over Roma, James 12:01 6 Dec 2026).
        self.assertGreaterEqual(len(self.dots), 800)

    def test_ancona_and_pescara_present(self):
        names = {(d["country"], d["name"]) for d in self.dots}
        self.assertIn(("it", "Ancona"), names)
        self.assertTrue(any(c == "it" and "Pescara" in n
                            for c, n in names))

    def test_importance_range_and_sorting(self):
        self.assertTrue(all(1 <= d["imp"] <= 5
                            for d in self.dots))
        imps = [d["imp"] for d in self.dots]
        self.assertEqual(imps, sorted(imps))
        majors = [d for d in self.dots if d["imp"] == 1]
        self.assertGreater(len(majors), 10)

    def test_coords_sane_europe(self):
        for d in self.dots:
            self.assertTrue(35 <= d["lat"] <= 62, d)
            self.assertTrue(-12 <= d["lon"] <= 32, d)

    def test_no_duplicate_places(self):
        places = [(d["country"], round(d["lat"], 3),
                   round(d["lon"], 3)) for d in self.dots]
        self.assertEqual(len(places), len(set(places)))

    def test_uk_southern_thameslink_locals_seeded(self):
        # 12 Dec 2026: Bognor/Portsmouth portions via Horsham
        # and Thameslink north via St Pancras left a dozen stops
        # unmapped ("8 stops not shown on the map") — the route
        # chorded past them and the position snapped to the
        # nearest mapped stop. All 32 locals now resolve
        # locally (Nominatim railway-station results), by CRS
        # and by name, with sane coords on their lines.
        cases = {
            "ARU": (50.84, -0.55), "AMY": (50.90, -0.54),
            "PUL": (50.96, -0.52), "BIG": (51.02, -0.45),
            "CHH": (51.05, -0.36), "HLS": (50.83, -1.06),
            "EMS": (50.85, -0.94), "SOB": (50.85, -0.91),
            "FSB": (50.84, -0.82), "BOH": (50.84, -0.85),
            "NUT": (50.85, -0.88), "WBL": (50.85, -0.97),
            "BAB": (51.06, -0.14), "WVF": (50.96, -0.12),
            "BUG": (50.95, -0.13), "HSK": (50.92, -0.15),
            "PRP": (50.85, -0.16), "FLT": (52.00, -0.49),
            "HLN": (51.96, -0.50), "LEA": (51.91, -0.46),
            "HPD": (51.82, -0.35), "SAC": (51.75, -0.33),
            "WHP": (51.55, -0.19), "ZFD": (51.52, -0.10),
            "CTK": (51.52, -0.10), "FPK": (51.56, -0.11),
            "HIT": (51.95, -0.27), "LET": (51.98, -0.23),
            "BDK": (51.99, -0.19), "AWM": (52.03, -0.11),
            "RYS": (52.05, -0.03), "CMS": (52.17, 0.13),
            "ECR": (51.38, -0.09), "GTW": (51.16, -0.16),
            "LTN": (51.87, -0.40),
        }
        for code, (lat, lon) in cases.items():
            hit = geo.geocode_station("", "uk", code=code,
                                      network=False)
            self.assertIsNotNone(hit, code)
            self.assertAlmostEqual(hit[0], lat, places=1)
            self.assertAlmostEqual(hit[1], lon, places=1)

    def test_ecml_stations_seeded(self):
        # 12 Dec 2026: the 16:25 Horsham -> Peterborough line
        # bent through Watford Junction and St Albans because
        # the dots had NO East Coast Main Line station between
        # Finsbury Park and Stevenage, so no on-line candidate
        # could win the corridor. Welwyn Garden City, Hatfield,
        # Potters Bar and Knebworth now resolve locally by CRS
        # and by name, with sane coords on the ECML.
        cases = {
            "WGC": (51.80, -0.20), "HAT": (51.76, -0.22),
            "PBR": (51.70, -0.19), "KBW": (51.87, -0.19),
        }
        for code, (lat, lon) in cases.items():
            hit = geo.geocode_station("", "uk", code=code,
                                      network=False)
            self.assertIsNotNone(hit, code)
            self.assertAlmostEqual(hit[0], lat, places=1)
            self.assertAlmostEqual(hit[1], lon, places=1)
        names = {d["name"] for d in geo.station_dots()}
        for name in ("Welwyn Garden City", "Hatfield",
                     "Potters Bar", "Knebworth"):
            self.assertIn(name, names)

    def test_mml_stations_seeded(self):
        # 12 Dec 2026: the Corby -> St Pancras line bent through
        # Watford Junction because the dots had NO Midland Main
        # Line station between St Albans City and St Pancras, so
        # no on-line candidate could win the corridor. Elstree &
        # Borehamwood (Wikipedia 51.6531, -0.2802), Hendon and
        # Cricklewood (Nominatim railway results, 12 Dec 2026)
        # now resolve locally by CRS and by name, with sane
        # coords on the MML. West Hampstead Thameslink was
        # already seeded.
        cases = {
            "ELS": (51.65, -0.28), "HEN": (51.58, -0.24),
            "CRI": (51.56, -0.21),
        }
        for code, (lat, lon) in cases.items():
            hit = geo.geocode_station("", "uk", code=code,
                                      network=False)
            self.assertIsNotNone(hit, code)
            self.assertAlmostEqual(hit[0], lat, places=1)
            self.assertAlmostEqual(hit[1], lon, places=1)
        names = {d["name"] for d in geo.station_dots()}
        # Display names drop "&" (Elstree Borehamwood).
        for name in ("Elstree Borehamwood", "Hendon",
                     "Cricklewood"):
            self.assertIn(name, names)

    def test_marston_vale_stations_seeded(self):
        # 12 Dec 2026: NOTHING on the Marston Vale line was
        # seeded, so a Bedford -> Bletchley train's route had
        # only Bedford mapped — routeDrawnPoints returned null,
        # no line was drawn, and its triangle floated off-line
        # south-west of Bedford (James's screenshot, 18:43).
        # Nominatim railway results, 12 Dec 2026.
        cases = {
            "BLY": (52.00, -0.74), "FEN": (52.00, -0.72),
            "BWB": (52.00, -0.70), "WBS": (52.02, -0.65),
            "APG": (52.02, -0.63), "RID": (52.03, -0.59),
            "LID": (52.04, -0.56), "MBK": (52.05, -0.53),
            "SWB": (52.07, -0.52), "KMH": (52.09, -0.50),
            "BSJ": (52.13, -0.47),
        }
        for code, (lat, lon) in cases.items():
            hit = geo.geocode_station("", "uk", code=code,
                                      network=False)
            self.assertIsNotNone(hit, code)
            self.assertAlmostEqual(hit[0], lat, places=1)
            self.assertAlmostEqual(hit[1], lon, places=1)
        names = {d["name"] for d in geo.station_dots()}
        for name in ("Bletchley", "Fenny Stratford",
                     "Bow Brickhill", "Woburn Sands",
                     "Aspley Guise", "Ridgmont", "Lidlington",
                     "Millbrook", "Stewartby", "Kempston Hardwick",
                     "Bedford St Johns"):
            self.assertIn(name, names)

    def test_sutton_london_bridge_corridor_seeded(self):
        # 12 Dec 2026: the Sutton (London) station view drew the
        # Sutton -> London Bridge line as a straight chord across
        # Sydenham, because the dots had NO station between
        # Norwood Junction and London Bridge, and Sutton, West
        # Croydon, Wallington, Waddon and Carshalton Beeches
        # were unmapped too, so the whole branch was interpolated
        # straight (James's screenshot, 20:31). Nominatim railway
        # results, 12 Dec 2026.
        cases = {
            "SUO": (51.36, -0.19), "WCY": (51.38, -0.10),
            "NWD": (51.40, -0.07), "ANZ": (51.41, -0.07),
            "PNW": (51.42, -0.06), "PNE": (51.42, -0.05),
            "SYD": (51.43, -0.05), "FOH": (51.44, -0.05),
            "HPA": (51.45, -0.05), "BCY": (51.46, -0.04),
            "NXG": (51.48, -0.04), "WIM": (51.42, -0.21),
            "CSB": (51.36, -0.17), "WLT": (51.36, -0.15),
            "WDO": (51.37, -0.12),
        }
        for code, (lat, lon) in cases.items():
            hit = geo.geocode_station("", "uk", code=code,
                                      network=False)
            self.assertIsNotNone(hit, code)
            self.assertAlmostEqual(hit[0], lat, places=1)
            self.assertAlmostEqual(hit[1], lon, places=1)
        names = {d["name"] for d in geo.station_dots()}
        for name in ("Sutton London", "West Croydon",
                     "Norwood Junction", "Anerley", "Penge West",
                     "Penge East", "Sydenham", "Forest Hill",
                     "Honor Oak Park", "Brockley",
                     "New Cross Gate", "Wimbledon",
                     "Carshalton Beeches", "Wallington", "Waddon"):
            self.assertIn(name, names)

    def test_gallipoli_and_ferry_ports_seeded(self):
        # Gallipoli was unmapped (Lecce stub floated
        # disconnected); Villa San Giovanni / Messina Marittima
        # are the Messina traghetto ports. Sourced coords,
        # Wikipedia station pages 6 Dec 2026.
        by_name = {d["name"]: d for d in self.dots
                   if d["country"] == "it"}
        for name, lat, lon in [
                ("Gallipoli", 40.0575, 17.98806),
                ("Villa San Giovanni", 38.2166, 15.6344),
                ("Messina Marittima", 38.18778, 15.56361)]:
            self.assertIn(name, by_name)
            self.assertAlmostEqual(by_name[name]["lat"], lat,
                                   places=3)
            self.assertAlmostEqual(by_name[name]["lon"], lon,
                                   places=3)
        self.assertEqual(
            geo.geocode_station("Gallipoli", "it"),
            (40.0575, 17.98806))

    def test_sicily_calabria_coastal_dots_seeded(self):
        # Without these, Reggio spines chorded Messina->Palermo
        # across the Tyrrhenian and Reggio->Catania across the
        # Ionian (live Reggio map, 6 Dec 2026). Nominatim
        # railway coords, importance 3 so corridor routing
        # picks them.
        by_name = {d["name"]: d for d in self.dots
                   if d["country"] == "it"}
        for name in ["Milazzo", "Cefalu", "Termini Imerese",
                     "Taormina Giardini", "Acireale", "Augusta",
                     "Gioia Tauro", "Rosarno",
                     "Vibo Valentia Pizzo", "Amantea"]:
            self.assertIn(name, by_name)
            self.assertEqual(by_name[name]["imp"], 3, name)

    def test_ionian_coast_stops_seeded(self):
        # Reggio dashed fan (live 16:00, 6 Dec 2026): every
        # stop on Reggio<->Catanzaro Lido and Melito<->Villa
        # arrived unmapped, so south/east edges vanished or
        # chorded inland/across the sea. Nominatim railway
        # coords seeded; ViaggiaTreno spellings must resolve
        # local-only (no network in route builds).
        for name, lat, lon in [
                ("Melito DI PORTO SALVO", 37.916705, 15.7814603),
                ("BOVA Marina", 37.930254, 15.9239253),
                ("LOCRI", 38.2331919, 16.264793),
                ("Soverato", 38.6842741, 16.549437),
                ("Reggio DI Calabria S.gregorio",
                 38.0587304, 15.6509279),
                ("PALMI", 38.3649618, 15.8444046),
                ("Tropea", 38.6722638, 15.894614)]:
            self.assertEqual(
                geo.geocode_station(name, "it", network=False),
                (lat, lon), name)

    def test_messina_strait_dots_carry_codes(self):
        # Reggio/Villa/Messina map hang (6 Dec 2026): dots had
        # no code and board names are abbreviated, so hub
        # coords never resolved and the placeholder looped.
        by_code = {d["code"]: d for d in self.dots if d["code"]}
        for code, lat, lon in [
                ("S11781", 38.10381, 15.63594),
                ("S11774", 38.2166, 15.6344),
                ("S12301", 38.18489, 15.56136)]:
            self.assertIn(code, by_code)
            self.assertAlmostEqual(by_code[code]["lat"], lat,
                                   places=3)
            self.assertAlmostEqual(by_code[code]["lon"], lon,
                                   places=3)
            self.assertEqual(
                geo.geocode_station("", "it", code=code,
                                    network=False),
                (lat, lon))

    def test_brenner_corridor_seeds_resolve_locally(self):
        # RJ 84 Venezia->Muenchen (James screenshot 17:31
        # 6 Dec 2026): Brenner stops must resolve from seeds
        # (bilingual spellings), no Nominatim needed.
        for name, country in [
                ("Vicenza", "it"), ("Rovereto", "it"),
                ("Trento", "it"), ("Bolzano", "it"),
                ("Bressanone", "it"), ("Brennero", "it"),
                ("Innsbruck Hbf", "at"), ("Kufstein", "at"),
                ("Rosenheim", "de"), ("Muenchen Ost", "de")]:
            self.assertIsNotNone(
                geo.geocode_station(name, country,
                                    network=False), name)

    def test_roma_east_and_ancona_corridor_dots(self):
        # James 17:37 6 Dec 2026: no stations east of Roma,
        # Ancona/Pescara disconnected. East dots (Roma->Pescara
        # via Tivoli/Avezzano/Sulmona) must exist at usable
        # importance; Ancona itself runs NORTH via Orte/Terni/
        # Foligno, never east — the dots below are the east
        # Pescara line, not an Ancona route.
        by_name = {d["name"].lower(): d for d in self.dots
                   if d["country"] == "it"}
        for name in ["tivoli", "guidonia montecelio",
                     "tor sapienza", "avezzano", "sulmona",
                     "chieti", "pescara centrale", "latina",
                     "aprilia"]:
            self.assertIn(name, by_name, name)
            self.assertLessEqual(by_name[name]["imp"], 4, name)
        east = [d for d in self.dots if d["country"] == "it"
                and 41.7 < d["lat"] < 42.2
                and 12.55 < d["lon"] < 13.0]
        self.assertGreaterEqual(len(east), 6)

    def test_geocode_local_only_never_networks(self):
        # Route builds geocode local-first with a network
        # budget (IC 1962 timeout): network=False must return
        # None for an unknown place, instantly, no Nominatim.
        self.assertIsNone(geo.geocode_station(
            "Nowhere Cle", "it", network=False))

    def test_roma_viewport_has_neighbours(self):
        # Central Italy around Roma must show more than Ancona.
        near = [d for d in self.dots
                if d["country"] == "it"
                and abs(d["lat"] - 41.9) < 1.5
                and abs(d["lon"] - 12.5) < 1.5]
        self.assertGreaterEqual(len(near), 8)


@unittest.skipUnless(importlib.util.find_spec("fastapi"),
                     "fastapi not installed (CI python is stdlib-only; "
                     "run with the app venv to exercise app.py)")
class TestStationDotsEndpoint(unittest.TestCase):
    """GET /api/station-dots carries a ``version`` hash of the
    payload, so the client can revalidate its session cache:
    a tab that cached pre-seed dots (Sutton detour via Denmark
    Hill, 12 Dec 2026) heals itself when the server ships new
    seeds, instead of drawing the old corridor for the session.
    The HTTP cache is short (300s, was 86400) so a reload
    revalidates promptly after a deploy."""

    def test_version_present_stable_and_matching(self):
        import hashlib
        import json
        import app as app_module
        first = app_module.station_dots_endpoint()
        second = app_module.station_dots_endpoint()
        first_body = json.loads(first.body)
        second_body = json.loads(second.body)
        self.assertGreater(len(first_body["stations"]), 800)
        version = first_body.get("version")
        self.assertIsInstance(version, str)
        self.assertRegex(version, r"^[0-9a-f]{12}$")
        self.assertEqual(version, second_body.get("version"))
        expected = hashlib.sha256(
            json.dumps(first_body["stations"],
                       sort_keys=True).encode()).hexdigest()[:12]
        self.assertEqual(version, expected)
        self.assertIn("max-age=300",
                      first.headers.get("Cache-Control", ""))
        self.assertNotIn("max-age=86400",
                         first.headers.get("Cache-Control", ""))


if __name__ == "__main__":
    unittest.main()
