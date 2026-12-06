"""Search/canonical-key regressions: train-ID parsing, Italy
direct lookup (no station board), canonical service identity
(board midnight ts vs deep-link departure ts = same train)."""
import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from src import europe  # noqa: E402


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

    def test_rj84_no_midnight_departure_category_kept(self):
        payload = [{"codOrigine": "S02593",
                    "dataPartenza": 1796511600000,
                    "origine": "", "destinazione": ""}]
        with mock.patch.object(europe, "_get_json",
                               return_value=payload) as get:
            out = self.italy.search_train("RJ 84")
        self.assertEqual(len(out), 1)
        self.assertEqual(out[0]["uid"], "RJ 84")
        self.assertEqual(out[0]["scheduled"], "")  # never 00:00
        self.assertEqual(out[0]["origin"], "Venezia S. Lucia")
        # Direct lookup only: cercaNumeroTreno, no board endpoint.
        url = get.call_args[0][0]
        self.assertIn("cercaNumeroTreno/84", url)
        self.assertNotIn("partenze", url)

    def test_non_numeric_returns_empty_without_upstream(self):
        with mock.patch.object(europe, "_get_json") as get:
            self.assertEqual(
                self.italy.search_train("Milano"), [])
        get.assert_not_called()

    def test_dedupe_same_service(self):
        payload = [{"codOrigine": "S02593",
                    "dataPartenza": 1796511600000}] * 2
        with mock.patch.object(europe, "_get_json",
                               return_value=payload):
            out = self.italy.search_train("84")
        self.assertEqual(len(out), 1)


if __name__ == "__main__":
    unittest.main()
