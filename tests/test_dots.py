"""Station-dots dataset regressions: dense sourced dots,
importance tiers by zoom, Ancona/Pescara present and clickable
(code or resolvable name), no invented/duplicate places."""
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


if __name__ == "__main__":
    unittest.main()
