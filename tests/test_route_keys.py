"""Cross-border stitching keys: number/date extraction per
country id shape, calling-point merge with border aliases
(RJ 84 Brennero dedupe), same-train consistency guard."""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from src import route  # noqa: E402


def pt(name, ts, **kw):
    return {"name": name, "scheduled_ts": ts, **kw}


class TestServiceNumberDate(unittest.TestCase):
    def test_italy(self):
        self.assertEqual(
            route._service_number_date(
                "it", "IT:S02593:84:1796511600000", {}),
            ("84", "20261206"))

    def test_austria(self):
        self.assertEqual(
            route._service_number_date(
                "at", "AT:84:20261206:8300094:1135", {}),
            ("84", "20261206"))

    def test_france_switzerland(self):
        self.assertEqual(
            route._service_number_date(
                "fr", "FR:9242:20261206", {}),
            ("9242", "20261206"))
        self.assertEqual(
            route._service_number_date(
                "ch", "CH:20261206:14:12345", {}),
            ("14", "20261206"))


class TestMergeCallingPoints(unittest.TestCase):
    def test_border_alias_deduped_primary_wins(self):
        primary = [pt("Venezia S.lucia", 1000, platform="7"),
                   pt("BRENNERO", 5000, platform="2")]
        extra = [pt("Venezia Santa Lucia", 1000, lat=45.44),
                 pt("Brennero/Brenner", 5060, lat=47.0),
                 pt("München Hbf", 9000, lat=48.14)]
        merged = route._merge_calling_points(primary, extra)
        names = [p["name"] for p in merged]
        self.assertEqual(len(merged), 3, names)
        brenner = merged[1]
        self.assertEqual(brenner["platform"], "2")  # primary
        self.assertEqual(brenner["lat"], 47.0)  # gap filled

    def test_sorted_by_time_untimed_dropped(self):
        merged = route._merge_calling_points(
            [pt("B", 2000), pt("A", 1000), {"name": "C"}],
            [])
        self.assertEqual([p["name"] for p in merged],
                         ["A", "B"])


class TestConsistent(unittest.TestCase):
    def test_shared_stop_close_time(self):
        self.assertTrue(route._consistent(
            [pt("Verona Porta Nuova", 10000)],
            [pt("Verona Porta Nuova", 11000)]))

    def test_reverse_working_rejected(self):
        self.assertFalse(route._consistent(
            [pt("Verona Porta Nuova", 10000)],
            [pt("Verona Porta Nuova", 10000 + 6 * 3600)]))
        self.assertFalse(route._consistent(
            [pt("Verona Porta Nuova", 10000)],
            [pt("Padova", 10000)]))


class TestCategoryBonus(unittest.TestCase):
    def test_railjet_ranks_long_distance(self):
        self.assertGreater(route._category_bonus("RJ 84"),
                           route._category_bonus("IC 123"))
        self.assertGreater(route._category_bonus("NJ 40236"), 0)
        self.assertEqual(route._category_bonus("9736"), 0)


if __name__ == "__main__":
    unittest.main()
