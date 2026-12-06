"""9584 nearby regression: slow boards + slow/failing
candidate route builds must still return corridor trains
both directions inside the hard budget via board-row fill,
flagged partial (live: 53.7s/others=1 before the fix;
10.2s/others=12 after). Adapted from the /tmp stub fixture."""
import os
import sys
import time
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from src import route  # noqa: E402

NAMES = [('Reggio Calabria', 'S11781', 38.1, 15.65),
         ('Paola', 'S11111', 39.36, 16.04),
         ('Salerno', 'S09219', 40.68, 14.77),
         ('Napoli Centrale', 'S09218', 40.85, 14.27),
         ('Roma Termini', 'S08409', 41.90, 12.50),
         ('Firenze SMN', 'S06421', 43.78, 11.25),
         ('Bologna Centrale', 'S00402', 44.51, 11.34),
         ('Milano Centrale', 'S01700', 45.49, 9.20),
         ('Torino Porta Nuova', 'S00219', 45.06, 7.68)]


class TestNearbySlowUpstream(unittest.TestCase):
    def setUp(self):
        self._orig_cached = route.cached_route
        self._orig_board = route._station_board

    def tearDown(self):
        route.cached_route = self._orig_cached
        route._station_board = self._orig_board
        route._response_cache.clear()

    def test_board_fill_within_budget(self):
        now = int(time.time())
        stations = []
        for i, (name, code, lat, lon) in enumerate(NAMES):
            t = now + (i - 4) * 3600
            stations.append({
                'name': name, 'code': code, 'country': 'it',
                'lat': lat, 'lon': lon, 'mapped': True,
                'scheduled': '12:00', 'expected': '12:00',
                'scheduled_ts': t, 'expected_ts': t,
                'platform': '1', 'cancelled': False,
                'passed': i < 4, 'is_next': i == 5})
        tracked = {
            'country': 'it', 'service_id': 'IT:S11781:9584:1',
            'uid': '9584', 'operator': 'Trenitalia',
            'origin': NAMES[0][0], 'destination': NAMES[-1][0],
            'scheduled': '08:00', 'expected': '08:00',
            'delay_minutes': 21, 'cancelled': False,
            'status': 'running', 'generated_at': 'x',
            'as_of_ts': now, 'stations': stations,
            'position': {'lat': 41.9, 'lon': 12.5,
                         'source': 'estimated',
                         'between': ['Roma Termini',
                                     'Firenze SMN'],
                         'at_station': None, 'progress': 0.5},
            'next_stop': {'name': 'Firenze SMN',
                          'scheduled': '13:00',
                          'expected': '13:00'}}

        def svc(num, dest, dest_crs, origin, origin_crs):
            return {'service_id': f'IT:{origin_crs}:{num}:1',
                    'uid': str(num), 'operator': 'Trenitalia',
                    'scheduled': '12:05', 'expected': '12:05',
                    'platform': '2', 'status': 'On time',
                    'delay_minutes': 0, 'cancelled': False,
                    'destination': dest,
                    'destination_crs': dest_crs,
                    'origin': origin, 'origin_crs': origin_crs}

        def board(country, station, kind='departure',
                  when=None):
            time.sleep(2.0)  # slow ViaggiaTreno board
            idx = next(i for i, s in enumerate(stations)
                       if s['code'] == station['code'])
            services = []
            for j in range(4):
                num = 9000 + idx * 10 + j
                if kind == 'departure':
                    services.append(svc(
                        num, NAMES[-1][0], NAMES[-1][1],
                        station['name'], station['code']))
                    services.append(svc(
                        num + 500, NAMES[0][0], NAMES[0][1],
                        station['name'], station['code']))
                else:
                    services.append(svc(
                        num, station['name'], station['code'],
                        NAMES[0][0], NAMES[0][1]))
            return {'country': 'it', 'services': services}

        def slow_route(country, service_id, at=None):
            if '9584' in service_id:
                return tracked
            time.sleep(8.0)
            raise RuntimeError('slow upstream')

        route.cached_route = slow_route
        route._station_board = board
        route._response_cache.clear()
        t0 = time.monotonic()
        result = route.build_nearby('it', 'IT:S11781:9584:1')
        elapsed = time.monotonic() - t0
        others = result.get('others') or []
        self.assertLess(elapsed, 10.5)
        self.assertGreaterEqual(len(others), 6)
        self.assertIs(result.get('partial'), True)
        self.assertEqual({o['direction'] for o in others},
                         {'same', 'reverse'})


if __name__ == "__main__":
    unittest.main()
