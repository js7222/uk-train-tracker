// UK pre-departure nearby regression (12 Dec 2026, 11597350
// London Victoria -> Portsmouth Harbour, checked 14:58 before
// its 15:05 departure): the map showed ZERO other-train
// triangles and the panel said "Other trains can't be shown
// for that time for live UK data — showing this train only."
//
// Server half: build_nearby now anchors live-Darwin boards at
// NOW for a future anchor (see test_uk_predeparture_nearby.py).
// Client half, tested here: with a not-yet-departed tracked
// train the page still requests /api/nearby (anchored at the
// departure), renders the others it gets, places them at NOW
// (not at the departure time — othersClockMs clamps a future
// anchor to now for live UK Darwin), and shows no
// "can't be shown" note.
//
// The clock test is designed so now vs departure differ: each
// other train is mid-leg at now, but at the departure time
// (+360 s) it would be parked AT a station (inside the
// client's +/-120 s at-station window). A marker at the
// station proves the old (wrong) clock; mid-leg proves now.
const {loadPage, check, summary, sleep} = require('./helper');
const nowS = Math.floor(Date.now() / 1000);
const hhmm = ts => { const d = new Date(ts * 1000);
  return String(d.getHours()).padStart(2, '0') + ':'
    + String(d.getMinutes()).padStart(2, '0'); };
const S = (name, code, lat, lon) => ({name, code, lat, lon});
const ST = {
  VIC: S('London Victoria', 'VIC', 51.495, -0.144),
  ECR: S('East Croydon', 'ECR', 51.375, -0.093),
  GTW: S('Gatwick Airport', 'GTW', 51.157, -0.161),
  TBD: S('Three Bridges', 'TBD', 51.117, -0.164),
  HRH: S('Horsham', 'HRH', 51.0656, -0.3204),
  PMH: S('Portsmouth Harbour', 'PMH', 50.797, -1.108),
};
const TRACK_STOPS = ['VIC', 'ECR', 'GTW', 'TBD', 'HRH', 'PMH'];
function route(id, origin, dest, stops, offsets, delay, operator) {
  const stations = stops.map((code, k) => {
    const s = ST[code];
    const sched = nowS + offsets[k];
    const exp = sched + (delay || 0);
    return {...s, scheduled: hhmm(sched), expected: hhmm(exp),
      scheduled_ts: sched, expected_ts: exp,
      delay_minutes: delay || 0,
      passed: exp <= nowS, is_next: false, platform: '1',
      mapped: true};
  });
  let leg = -1, frac = 0;
  for (let k = 1; k < stations.length; k++) {
    if (stations[k - 1].expected_ts <= nowS
        && stations[k].expected_ts >= nowS) {
      leg = k - 1;
      frac = (nowS - stations[k - 1].expected_ts)
        / (stations[k].expected_ts - stations[k - 1].expected_ts);
      break;
    }
  }
  const notDeparted = leg === -1 && stations[0].expected_ts > nowS;
  const a = notDeparted ? stations[0] : stations[Math.max(0, leg)];
  const b = notDeparted ? stations[0]
    : stations[Math.min(stations.length - 1, leg + 1)];
  const pos = {
    lat: a.lat + (b.lat - a.lat) * frac,
    lon: a.lon + (b.lon - a.lon) * frac,
    source: 'estimated',
    between: notDeparted ? null : [a.name, b.name],
    at_station: notDeparted ? a.name : null};
  stations.forEach((s, k) => { s.is_next = (leg >= 0 && k === leg + 1); });
  return {service_id: id, uid: id, country: 'uk',
    origin, destination: dest, operator: operator || 'Southern',
    status: notDeparted ? 'not yet departed' : 'running',
    delay_minutes: delay || 0, stations,
    polyline: stations.map(s => [s.lat, s.lon]),
    position: pos, next_stop: leg >= 0 ? stations[leg + 1] : stations[0],
    _leg: leg, _frac: frac, _notDeparted: notDeparted};
}
// Tracked 11597350: departs Victoria in 6 minutes (15:05
// when checked at 14:59) — every stop is in the future.
const TRACKED = route('11597350VICTRIC_', 'London Victoria',
  'Portsmouth Harbour', TRACK_STOPS,
  [360, 720, 1020, 1320, 1800, 2400], 0);
// Same-route other: mid-leg East Croydon -> Gatwick at now
// (next stop 180 s away, outside the +/-120 s at-station
// window); at the departure time it would be parked AT
// Three Bridges (420 - 360 = 60 s, inside the window).
const SAME = route('11597347VICTRIC_', 'London Victoria',
  'Portsmouth Harbour', TRACK_STOPS,
  [-900, -600, 180, 420, 900, 1500], 0);
// Reverse other: mid-leg Gatwick -> East Croydon at now; at
// the departure time it would be parked AT East Croydon.
const REVERSE = route('11597352PMHVICE_', 'Portsmouth Harbour',
  'London Victoria', [...TRACK_STOPS].reverse(),
  [-2100, -1500, -900, -300, 300, 900], 0);
const OTHERS = [SAME, REVERSE];
const DOTS = Object.values(ST).map(s => ({name: s.name, country: 'uk',
  lat: s.lat, lon: s.lon, code: s.code, tier: 2, imp: 3}));
function otherPayload(r) {
  return {service_id: r.service_id, uid: r.service_id, country: 'uk',
    origin: r.origin, destination: r.destination,
    operator: r.operator, status: r.status,
    delay_minutes: r.delay_minutes, position: r.position,
    stations: r.stations, polyline: r.polyline,
    next_stop: r.next_stop};
}
const requested = [];
function fetchStub(url) {
  const u = String(url);
  requested.push(u);
  const json = v => Promise.resolve({ok: true, status: 200,
    json: async () => JSON.parse(JSON.stringify(v)),
    text: async () => JSON.stringify(v)});
  if (u.includes('/api/network')) {
    return json({hubs: [], routes: [], zoom: 6, partial: false,
      trains: []});
  }
  if (u.includes('/api/route')) {
    const m = u.match(/serviceId=([^&]*)/);
    const id = m ? decodeURIComponent(m[1]) : '';
    const all = [TRACKED].concat(OTHERS);
    const hit = all.find(r => r.service_id === id);
    return json(hit || TRACKED);
  }
  if (u.includes('/api/nearby')) {
    return json({tracked: TRACKED,
      others: OTHERS.map(otherPayload),
      total_others: OTHERS.length, partial: false, note: null});
  }
  if (u.includes('/api/station-dots')) return json({stations: DOTS});
  if (u.includes('/api/status')) return json({source: 'darwin'});
  return json({});
}
function trainMarkers(d) {
  return [...d.querySelectorAll('[data-marker="train"]')];
}
function mapTrainMarkers(w) {
  const map = w.ensureTrackMap();
  const out = [];
  const seen = new Set();
  const walk = layer => {
    if (layer && layer.getLatLng && layer.options && layer.options.icon
        && !seen.has(layer)) {
      seen.add(layer);
      const el = layer.getElement && layer.getElement();
      if (el && (el.matches('[data-marker="train"]')
          || el.querySelector('[data-marker="train"]'))) {
        const m = el.matches('[data-marker="train"]') ? el
          : el.querySelector('[data-marker="train"]');
        out.push({latLng: layer.getLatLng(),
          tracked: m.classList.contains('train-marker-tracked')
            || m.classList.contains('line-train-tracked'),
          cluster: !!el.querySelector('[data-cluster]')});
      }
    }
    if (layer && layer.eachLayer) layer.eachLayer(walk);
  };
  map.eachLayer(walk);
  return out;
}
async function waitFor(fn, t) {
  const t0 = Date.now();
  while (Date.now() - t0 < (t || 15000)) {
    try { if (fn()) return true; } catch (e) { /* retry */ }
    await sleep(50);
  }
  return false;
}
function distKm(p, q) {
  const kx = Math.cos(p[0] * Math.PI / 180) * 111.32;
  return Math.hypot((p[1] - q[1]) * kx, (p[0] - q[0]) * 111.32);
}
function segDistKm(p, a, b) {
  const kx = Math.cos(p[0] * Math.PI / 180) * 111.32;
  const px = p[1] * kx, py = p[0] * 111.32;
  const ax = a[1] * kx, ay = a[0] * 111.32;
  const bx = b[1] * kx, by = b[0] * 111.32;
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
function nearestLegKm(p, pts) {
  let best = {dist: Infinity, leg: -1};
  for (let i = 1; i < pts.length; i++) {
    const d = segDistKm(p, pts[i - 1], pts[i]);
    if (d < best.dist) best = {dist: d, leg: i - 1};
  }
  return best;
}

(async () => {
  const dom = loadPage({fetch: fetchStub, width: 800,
    hash: '#pane=track&mode=train&country=uk'
      + '&serviceId=11597350VICTRIC_&view=map'});
  const w = dom.window, d = w.document;
  await waitFor(() => trainMarkers(d).length >= 3, 20000);
  check('tracked train plus 2 others drawn as triangles',
    trainMarkers(d).length >= 3,
    'drawn=' + trainMarkers(d).length);

  // The client still anchors the request at the departure
  // time — the server now serves that as of now.
  const nearbyUrl = requested.find(u => u.includes('/api/nearby'));
  check('nearby requested for the not-yet-departed train',
    !!nearbyUrl, 'urls=' + requested.filter(u =>
      u.includes('/api/nearby')).join(','));
  check('nearby request carries the departure anchor',
    !!nearbyUrl && nearbyUrl.includes('at='),
    'url=' + (nearbyUrl || ''));

  // The panel lists the others and never shows the old note.
  const panel = (d.getElementById('nearbyList').textContent || '');
  check('nearby panel lists the running others',
    /11597347/.test(panel) || /Portsmouth Harbour/.test(panel),
    'panel=' + panel.slice(0, 120));
  check('no "can\'t be shown for that time" note',
    !/can't be shown for that time/i.test(panel),
    'panel=' + panel.slice(0, 200));
  check('panel does not say "No other trains"',
    !/No other trains/i.test(panel), 'panel=' + panel.slice(0, 120));

  // Markers are placed at NOW, not at the departure time:
  // judged at zoom 11, where the spread ring is ~1 km.
  const map = w.ensureTrackMap();
  map.setZoom(11);
  await waitFor(() => trainMarkers(d).length >= 3, 15000);
  await sleep(800);
  const markers = mapTrainMarkers(w).filter(m => !m.tracked);
  check('2 other-train triangles drawn (tracked excluded)',
    markers.length === 2, 'drawn=' + markers.length);
  const polyline = TRACKED.polyline;
  const cases = [
    {r: SAME, parkedAt: [ST.TBD.lat, ST.TBD.lon],
     parkedName: 'Three Bridges'},
    {r: REVERSE, parkedAt: [ST.ECR.lat, ST.ECR.lon],
     parkedName: 'East Croydon'},
  ];
  for (const c of cases) {
    const expected = [c.r.position.lat, c.r.position.lon];
    let best = null, bestD = Infinity;
    markers.forEach(m => {
      const p = [m.latLng.lat, m.latLng.lng];
      const dd = distKm(p, expected);
      if (dd < bestD) { bestD = dd; best = p; }
    });
    check(c.r.service_id + ' drawn near its now position',
      bestD <= 3, 'nearest=' + bestD.toFixed(2) + ' km');
    if (best) {
      const near = nearestLegKm(best, polyline);
      check(c.r.service_id + ' sits on the route polyline',
        near.dist <= 1.5, 'dist=' + near.dist.toFixed(2) + ' km');
      check(c.r.service_id + ' is NOT parked at '
        + c.parkedName + ' (old departure-time clock)',
        distKm(best, c.parkedAt) > 2,
        'dist to station=' + distKm(best, c.parkedAt).toFixed(2)
        + ' km');
    }
  }
// The map markers are placed via displayPosition, which
// recomputes at Date.now() in live mode — so the map was
// already right once the server returned now-anchored others.
// The LINE view and branch occupancy use othersClockMs()
// directly, so that is where the client clock matters: for
// this not-yet-departed live-Darwin train it must be NOW,
// not the departure anchor. (On the old code it returns the
// departure time, +360 s, and these two checks fail.)
const clockMs = w.othersClockMs();
const nowMs = Date.now();
check('others clock is now, not the departure time (live UK Darwin)',
  Math.abs(clockMs - nowMs) <= 5000,
  'clock=' + clockMs + ' now=' + nowMs);
check('others clock is not the departure anchor',
  Math.abs(clockMs - (nowS + 360) * 1000) > 60000,
  'clock=' + clockMs + ' anchor=' + (nowS + 360) * 1000);

  summary('harness-uk-predeparture-nearby');
  dom.window.close();
})();
