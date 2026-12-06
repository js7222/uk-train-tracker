"""Railjet segregation regression (James 12:41 6 Dec 2026):
RJ/NJ/EC merge into the SAME chronological Italian board as
Trenitalia (ViaggiaTreno truncates RJ at Brennero, omits NJ),
deduped, and appear interleaved in nearby. Adapted from the
/tmp stub fixture; providers restored after each test."""
import os
import sys
import unittest
from datetime import datetime
from zoneinfo import ZoneInfo

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from src import europe, route  # noqa: E402

TZ = ZoneInfo("Europe/Rome")


def ts(h, m):
    return int(datetime(2026, 12, 6, h, m, tzinfo=TZ).timestamp())


def item(num, h, m, dest, code, plat="5"):
    return {"numeroTreno": num, "orarioPartenza": ts(h, m) * 1000,
            "destinazione": dest, "codDestinazione": code,
            "origine": "VENEZIA S.LUCIA", "codOrigine": "S02593",
            "ritardo": 3, "provvedimento": 0,
            "dataPartenzaTreno": ts(0, 0) * 1000,
            "binarioEffettivoPartenzaDescrizione": plat}


class FakeAT:
    country = "at"

    def resolve_ext_id(self, name):
        return ("8300094", "Venezia Santa Lucia")

    def get_board(self, ext, kind="departure", rows=10, when=None,
                  recent_cap=None):
        assert ext == "8300094", ext

        def svc(uid, num, h, m, dest, code):
            return {"service_id":
                    f"AT:{num}:20261206:8300094:{h:02d}{m:02d}",
                    "uid": uid, "operator": "ÖBB-Personenverkehr AG",
                    "scheduled": f"{h:02d}:{m:02d}",
                    "scheduled_date": "2026-12-06",
                    "scheduled_ts": ts(h, m),
                    "expected": f"{h:02d}:{m:02d}", "platform": "",
                    "status": "Scheduled", "delay_minutes": None,
                    "cancelled": False, "destination": dest,
                    "destination_crs": code}
        return {"services": [
            svc("RJ 84", 84, 11, 35, "München Hbf", "8000261"),
            svc("NJ 40236", 40236, 21, 5, "Wien Hbf", "8103000"),
            svc("EC 86", 86, 13, 5, "München Hbf", "8000261"),
            # Domestic Scotty row: must be filtered out.
            svc("R 1234", 1234, 11, 40, "Udine", "8303915"),
        ]}


class TestRailjetMerge(unittest.TestCase):
    def setUp(self):
        self.italy = europe.PROVIDERS["it"]
        self._orig_at = europe.PROVIDERS["at"]
        self._orig_slice = self.italy._fetch_slice
        self._orig_cached = route.cached_route
        self._orig_board = route._station_board
        europe._upstream_cache.clear()
        self.italy._fetch_slice = lambda station, kind, dt: [
            item(9736, 11, 20, "MILANO CENTRALE", "S01700"),
            item(84, 11, 35, "BRENNERO", "S00699", plat="7"),
            item(9421, 12, 10, "NAPOLI CENTRALE", "S09218"),
            item(3439, 10, 50, "TRIESTE CENTRALE", "S03317"),
        ]
        europe.PROVIDERS["at"] = FakeAT()
        anchor = datetime(2026, 12, 6, 11, 0, tzinfo=TZ)
        self.board = self.italy.get_board(
            "S02593", kind="departure", rows=10, when=anchor)

    def tearDown(self):
        europe.PROVIDERS["at"] = self._orig_at
        self.italy._fetch_slice = self._orig_slice
        route.cached_route = self._orig_cached
        route._station_board = self._orig_board
        europe._upstream_cache.clear()

    def test_board_merged_chronological(self):
        svcs = self.board["services"]
        self.assertEqual(
            [s["uid"] for s in svcs],
            ["3439", "9736", "RJ 84", "9421", "EC 86",
             "NJ 40236"])
        rj = svcs[2]
        self.assertEqual(rj["destination"], "München Hbf")
        self.assertEqual(rj["operator"], "ÖBB")
        self.assertEqual(rj["country"], "at")
        self.assertTrue(rj["cross_border"])
        # Trenitalia platform/delay fill Scotty gaps.
        self.assertEqual(rj["platform"], "7")
        self.assertEqual(rj["delay_minutes"], 3)
        self.assertEqual(
            sum(1 for s in svcs
                if str(s["uid"]).split()[-1] == "84"), 1)

    def test_nearby_interleaved_not_segregated(self):
        def station(name, code, h, m, lat, lon, country="it"):
            return {"name": name, "code": code,
                    "country": country, "lat": lat, "lon": lon,
                    "mapped": True,
                    "scheduled": f"{h:02d}:{m:02d}",
                    "expected": f"{h:02d}:{m:02d}",
                    "scheduled_ts": ts(h, m),
                    "expected_ts": ts(h, m), "platform": "",
                    "cancelled": False, "passed": False,
                    "is_next": False}

        def mkroute(sid, uid, country, op, origin, dest,
                    stations):
            return {"service_id": sid, "uid": uid,
                    "country": country, "operator": op,
                    "origin": origin, "destination": dest,
                    "scheduled": stations[0]["scheduled"],
                    "expected": stations[0]["expected"],
                    "delay_minutes": 0, "cancelled": False,
                    "status": "running",
                    "generated_at": "2026-12-06T11:00:00",
                    "position": {"lat": stations[0]["lat"],
                                 "lon": stations[0]["lon"],
                                 "source": "estimated",
                                 "between": None,
                                 "at_station":
                                     stations[0]["name"],
                                 "progress": 0.1},
                    "next_stop": None, "stations": stations}

        vz = station("Venezia S.lucia", "S02593", 11, 20,
                     45.44, 12.32)
        me = station("Venezia Mestre", "S02589", 11, 32,
                     45.48, 12.23)
        pa = station("Padova", "S00621", 11, 55, 45.42, 11.88)
        ve = station("Verona Porta Nuova", "S00616", 12, 45,
                     45.43, 10.98)
        mi = station("Milano Centrale", "S01700", 14, 0,
                     45.49, 9.20)
        tracked = mkroute("IT:S02593:9736:1796511600000", "9736",
                          "it", "Trenitalia", "Venezia S.lucia",
                          "Milano Centrale", [vz, me, pa, ve, mi])
        rj_route = mkroute(
            "AT:84:20261206:8300094:1135", "RJ 84", "at", "ÖBB",
            "Venezia Santa Lucia", "München Hbf",
            [station("Venezia Santa Lucia", "8300094", 11, 35,
                     45.44, 12.32, "at"),
             station("Venezia Mestre", "8300093", 11, 47,
                     45.48, 12.23, "at"),
             station("Padova", "8300621", 12, 10,
                     45.42, 11.88, "at"),
             station("Verona Porta Nuova", "8300616", 13, 0,
                     45.43, 10.98, "at"),
             station("München Hbf", "8000261", 18, 38,
                     48.14, 11.56, "de")])
        nap_route = mkroute(
            "IT:S02593:9421:1796511600000", "9421", "it",
            "Trenitalia", "Venezia S.lucia", "Napoli Centrale",
            [vz, me, pa,
             station("Bologna Centrale", "S00402", 13, 40,
                     44.51, 11.34),
             station("Napoli Centrale", "S09218", 17, 0,
                     40.85, 14.27)])
        routes = {r["service_id"]: r
                  for r in (tracked, rj_route, nap_route)}
        route.cached_route = \
            lambda country, sid, at=None: routes[sid]
        route._station_board = \
            lambda country, st, kind="departure", when=None: \
            self.board
        res = route.build_nearby(
            "it", tracked["service_id"], at=ts(11, 25))
        labels = [o["label"] for o in res["others"]]
        self.assertIn("RJ 84", labels)
        self.assertIn("9421", labels)
        self.assertLess(labels.index("RJ 84"),
                        labels.index("9421"))


if __name__ == "__main__":
    unittest.main()
