"""Search/canonical-key regressions: train-ID parsing, Italy
direct lookup (no station board), canonical service identity
(board midnight ts vs deep-link departure ts = same train)."""
import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from src import austria, europe  # noqa: E402


class TestCanonicalKey(unittest.TestCase):
    def test_italy_midnight_and_departure_ts_same_key(self):
        # 6 Dec 2026 Europe/Rome: midnight ms + 11:35 ms.
        midnight = 1796511600000
        departure = midnight + (11 * 60 + 35) * 60000
        a = europe.canonical_service_key(
            "it", f"IT:S02593:84:{midnight}")
        b = europe.canonical_service_key(
            "it", f"IT:S02593:84:{departure}")
        self.assertEqual(a, b)
        self.assertTrue(a.endswith(":2026-12-06"), a)

    def test_other_countries_exact(self):
        sid = "AT:84:20261206:8300094:1135"
        self.assertEqual(
            europe.canonical_service_key("at", sid), sid)

    def test_garbage_passthrough(self):
        self.assertEqual(
            europe.canonical_service_key("it", "nonsense"),
            "nonsense")
        self.assertEqual(europe.canonical_service_key("it", None),
                         "")


class TestTrainIdParsing(unittest.TestCase):
    def test_bare_number_from_category_uid(self):
        self.assertEqual(europe._bare_train_number("RJ 84"), "84")
        self.assertEqual(
            europe._bare_train_number("NJ 40236"), "40236")
        self.assertEqual(europe._bare_train_number("9736"), "9736")

    def test_bare_number_from_service_id(self):
        self.assertEqual(europe._bare_train_number(
            "", "IT:S02593:84:1796511600000"), "84")
        self.assertEqual(europe._bare_train_number(
            "", "AT:84:20261206:8300094:1135"), "84")

    def test_category(self):
        self.assertEqual(europe._train_category("RJ 84"), "RJ")
        self.assertEqual(europe._train_category("9736"), "")

    def test_search_rank_exact_prefix_word_substring(self):
        self.assertEqual(
            europe._search_rank("Ancona", "ancona"), 0)
        self.assertEqual(
            europe._search_rank("Ancona Marittima", "ancona"), 1)
        self.assertEqual(
            europe._search_rank("San Dona di Piave", "dona"), 2)
        self.assertEqual(
            europe._search_rank("Milano Centrale", "centr"), 2)
        self.assertEqual(
            europe._search_rank("Milano Centrale", "lano"), 3)


class TestItalyDirectTrainSearch(unittest.TestCase):
    def setUp(self):
        europe._upstream_cache.clear()
        self.italy = europe.PROVIDERS["it"]

    def test_rj84_no_midnight_departure_uid_not_echoed(self):
        payload = [{"codOrigine": "S02593",
                    "dataPartenza": 1796511600000,
                    "origine": "", "destinazione": ""}]
        with mock.patch.object(europe, "_get_json",
                               return_value=payload) as get:
            out = self.italy.search_train("RJ 84")
        self.assertEqual(len(out), 1)
        # uid/category from source only: ViaggiaTreno gives a
        # bare number, never echo the query's "RJ" prefix.
        self.assertEqual(out[0]["uid"], "84")
        self.assertEqual(out[0]["scheduled"], "")  # never 00:00
        self.assertEqual(out[0]["origin"], "Venezia S. Lucia")
        # Direct lookup only: cercaNumeroTreno (+ andamento route
        # enrichment for blanks), never a station board endpoint.
        urls = [c[0][0] for c in get.call_args_list]
        self.assertIn("cercaNumeroTreno/84", urls[0])
        self.assertFalse(any("partenze" in u or "arrivi" in u
                             for u in urls), urls)

    def test_non_numeric_returns_empty_without_upstream(self):
        with mock.patch.object(europe, "_get_json") as get:
            self.assertEqual(
                self.italy.search_train("Milano"), [])
        get.assert_not_called()

    def test_1588_blank_enriched_from_route(self):
        # Live 6 Dec 2026: cercaNumeroTreno 1588 returned only
        # IT:S11781:1588 with blank origin/destination/time;
        # Austria's IC 1588 Reggio->Milano 08:39 is same train.
        payload = [{"codOrigine": "S11781",
                    "dataPartenza": 1796511600000,
                    "origine": "", "destinazione": ""}]
        details = {"origin": "Reggio di Calabria Centrale",
                   "destination": "Milano Centrale",
                   "scheduled": "08:39", "cancelled": False,
                   "calling_points": [{"delay_minutes": 3}]}
        with mock.patch.object(europe, "_get_json",
                               return_value=payload), \
                mock.patch.object(
                    self.italy, "get_service_details",
                    return_value=details):
            out = self.italy.search_train("1588")
        self.assertEqual(len(out), 1)
        self.assertEqual(out[0]["country"], "it")
        self.assertEqual(out[0]["origin"],
                         "Reggio di Calabria Centrale")
        self.assertEqual(out[0]["destination"], "Milano Centrale")
        self.assertEqual(out[0]["scheduled"], "08:39")
        self.assertEqual(out[0]["delay_minutes"], 3)

    def test_1588_origin_name_seeded_without_details(self):
        payload = [{"codOrigine": "S11781",
                    "dataPartenza": 1796511600000}]
        with mock.patch.object(europe, "_get_json",
                               return_value=payload), \
                mock.patch.object(
                    self.italy, "get_service_details",
                    side_effect=RuntimeError("down")):
            out = self.italy.search_train("1588")
        self.assertEqual(out[0]["origin"],
                         "Reggio di Calabria Centrale")

    def test_regional_84_not_mislabelled_rj(self):
        # Live 6 Dec 2026: "RJ 84" IT lookup resolves regional
        # 84 Laveno -> Milano Cadorna; it must stay bare "84".
        payload = [{"codOrigine": "S01301",
                    "dataPartenza": 1796511600000,
                    "origine": "LAVENO",
                    "destinazione": "MILANO CADORNA"}]
        with mock.patch.object(europe, "_get_json",
                               return_value=payload):
            out = self.italy.search_train("RJ 84")
        self.assertEqual(len(out), 1)
        self.assertEqual(out[0]["uid"], "84")
        self.assertNotIn("RJ", out[0]["uid"])

    def test_dedupe_same_service(self):
        payload = [{"codOrigine": "S02593",
                    "dataPartenza": 1796511600000}] * 2
        with mock.patch.object(europe, "_get_json",
                               return_value=payload):
            out = self.italy.search_train("84")
        self.assertEqual(len(out), 1)


class TestAustriaTrainSearchGrouping(unittest.TestCase):
    def test_1588_foreign_flood_filtered_italian_grouped_it(self):
        # Live JourneyMatch "1588" shape (6 Dec 2026): IC 1588
        # Reggio->Milano plus Romanian/Swedish/Czech/Swiss rows.
        def jny(prod_x, origin, dest, dep):
            return {"prodX": prod_x,
                    "jid": f"2|#VN#1#1S#{origin}#1T#{dep}"
                           f"#LS#{dest}#LT#1200#",
                    "trainStartDate": "20261206"}
        res = {
            "common": {
                "locL": [
                    {"extId": "8300337",
                     "name": "Reggio di Calabria Centrale"},
                    {"extId": "8300046", "name": "Milano Centrale"},
                    {"extId": "5300008", "name": "Constanta"},
                    {"extId": "5500001", "name": "Bucuresti Nord"},
                    {"extId": "8509189", "name": "Thusis"},
                    {"extId": "8503000", "name": "Chur"},
                    {"extId": "8103000", "name": "Wien Hbf"},
                    {"extId": "8100002", "name": "Salzburg Hbf"},
                ],
                "prodL": [
                    {"prodCtx": {"catOutS": "IC", "num": "1588"}},
                    {"prodCtx": {"catOutS": "IR", "num": "1588"}},
                    {"prodCtx": {"catOutS": "S", "num": "1588"}},
                    {"prodCtx": {"catOutS": "RJ", "num": "1588"}},
                ],
            },
            "jnyL": [
                jny(0, "8300337", "8300046", "0839"),
                jny(1, "5300008", "5500001", "1630"),
                jny(2, "8509189", "8503000", "2039"),
                jny(3, "8103000", "8100002", "1010"),
            ],
        }
        provider = austria.AustriaProvider()
        austria._cache.clear()
        with mock.patch.object(provider, "_mgate",
                               return_value=res):
            out = provider.search_train("1588")
        by_country = {r["country"]: r for r in out}
        self.assertEqual(sorted(by_country), ["at", "ch", "it"])
        self.assertEqual(by_country["it"]["uid"], "IC 1588")
        self.assertEqual(by_country["it"]["origin"],
                         "Reggio di Calabria Centrale")
        self.assertEqual(by_country["it"]["destination"],
                         "Milano Centrale")
        self.assertEqual(by_country["it"]["scheduled"], "08:39")
        self.assertFalse(any("Constanta" in (r["origin"] or "")
                             for r in out))


if __name__ == "__main__":
    unittest.main()
