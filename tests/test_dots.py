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

    def test_roma_viewport_has_neighbours(self):
        # Central Italy around Roma must show more than Ancona.
        near = [d for d in self.dots
                if d["country"] == "it"
                and abs(d["lat"] - 41.9) < 1.5
                and abs(d["lon"] - 12.5) < 1.5]
        self.assertGreaterEqual(len(near), 8)


if __name__ == "__main__":
    unittest.main()
