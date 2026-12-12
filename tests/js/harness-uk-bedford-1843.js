// Bedford area, Corby->St Pancras train, James's screenshot
// 18:43 GMT 12 Dec 2026: several other orange triangles
// around Bedford sat OFF the tracked line — one just
// south-west of Bedford near Kempston, one further south-west
// near Ampthill pointing sideways, and a pair very close
// together just south of the Bedford station ring — while the
// counter read "Showing 10 of 17 trains".
//
// (a) Marston Vale line: the Bedford->Bletchley trains run
//     south-west from Bedford down the Marston Vale line. NO
//     Marston Vale station was seeded at all (not even
//     Bletchley), so a Bedford->Bletchley route had only
//     Bedford mapped, routeDrawnPoints returned null, and no
//     line was drawn — the triangles floated at their
//     interpolated positions with no snap and no separation.
//     With the halts seeded, the Bedford->Bletchley corridor
//     must bend through Stewartby and Woburn Sands and stay
//     clear of Flitwick (Midland Main Line, south of Bedford).
// (b) Routeless separation: even with the seeds, a train with
//     fewer than two mapped stops has no drawable route, and
//     separateFromPlacedMarkers used to return it unchanged —
//     so two such trains could stack 0.0px apart (the Luton
//     pair, 12 Dec 2026: one of the pair had no drawn route).
//     The fallback samples a ring around the spot, so a
//     routeless train still separates by >=18px from every
//     placed marker.
// Fixtures: live dots captured 12 Dec 2026 (no Marston Vale
// stations) + the 17:29 Three Bridges boards/routes/dots for
// the render scenario.
const fs = require('fs');
const path = require('path');
const {loadPage, check, summary, sleep} = require('./helper');
const FX = path.join(__dirname, '..', 'fixtures');
const load = f => JSON.parse(fs.readFileSync(path.join(FX, f), 'utf8'));
const DOTS = load('station-dots-live-2026-12-12.json');
const DEPS = load('darwin-tbd-deps-1729.json');
const ARRS = load('darwin-tbd-arrs-1729.json');
const ROUTES = load('darwin-tbd-routes-1729.json').routes;
const DOTS1729 = load('station-dots-1729.json');
const FIXED_MS = Date.parse('2026-12-12T17:29:30Z');
// Marston Vale halts missing from the live dots (Nominatim
// railway results, 12 Dec 2026 — same source as the other
// seeds in src/geo.py; Bletchley refined to the station
// building).
const MARSTON_VALE = [
  {name: 'Bletchley', country: 'uk', lat: 51.9951878,
   lon: -0.7366431, code: 'BLY', tier: 2, imp: 3},
  {name: 'Fenny Stratford', country: 'uk', lat: 51.9999805,
   lon: -0.7179834, code: 'FEN', tier: 2, imp: 3},
  {name: 'Bow Brickhill', country: 'uk', lat: 52.0047427,
   lon: -0.6960452, code: 'BWB', tier: 2, imp: 3},
  {name: 'Woburn Sands', country: 'uk', lat: 52.0178529,
   lon: -0.6529498, code: 'WBS', tier: 2, imp: 3},
  {name: 'Aspley Guise', country: 'uk', lat: 52.0212048,
   lon: -0.6326933, code: 'APG', tier: 2, imp: 3},
  {name: 'Ridgmont', country: 'uk', lat: 52.0264944,
   lon: -0.5941575, code: 'RID', tier: 2, imp: 3},
  {name: 'Lidlington', country: 'uk', lat: 52.0415839,
   lon: -0.5589965, code: 'LID', tier: 2, imp: 3},
  {name: 'Millbrook', country: 'uk', lat: 52.0542365,
   lon: -0.5323576, code: 'MBK', tier: 2, imp: 3},
  {name: 'Stewartby', country: 'uk', lat: 52.0690354,
   lon: -0.5207575, code: 'SWB', tier: 2, imp: 3},
  {name: 'Kempston Hardwick', country: 'uk', lat: 52.0919553,
   lon: -0.5039944, code: 'KMH', tier: 2, imp: 3},
  {name: 'Bedford St Johns', country: 'uk', lat: 52.1293672,
   lon: -0.4676347, code: 'BSJ', tier: 2, imp: 3},
];
const DOTS_MV = {stations: DOTS.stations.concat(MARSTON_VALE)};
const BEDFORD = [52.135, -0.468];
const BLETCHLEY = [51.9951878, -0.7366431];
const STEWARTBY = [52.0690354, -0.5207575];
const WOBURN_SANDS = [52.0178529, -0.6529498];
const FLITWICK = [52.0038, -0.4949]; // Midland Main Line
function km(a, b) {
  const R = 6371, dLa = (b[0] - a[0]) * Math.PI / 180,
    dLo = (b[1] - a[1]) * Math.PI / 180,
    la1 = a[0] * Math.PI / 180, la2 = b[0] * Math.PI / 180;
  const h = Math.sin(dLa / 2) ** 2
    + Math.cos(la1) * Math.cos(la2) * Math.sin(dLo / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function polyDistKm(p, pts) {
  const kx = Math.cos(p[0] * Math.PI / 180) * 111.32;
  const px = p[1] * kx, py = p[0] * 111.32;
  let best = Infinity;
  for (let i = 1; i < pts.length; i++) {
    const ax = pts[i - 1][1] * kx, ay = pts[i - 1][0] * 111.32,
      bx = pts[i][1] * kx, by = pts[i][0] * 111.32;
    const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
    let t = len2 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    best = Math.min(best,
      Math.hypot(px - (ax + t * dx), py - (ay + t * dy)));
  }
  return best;
}
function fetchDots(dotsPayload) {
  return url => {
    const u = String(url);
    const json = v => Promise.resolve({ok: true, status: 200,
      json: async () => JSON.parse(JSON.stringify(v)),
      text: async () => JSON.stringify(v)});
    if (u.includes('/api/network')) {
      return json({hubs: [], routes: [], zoom: 6, partial: false,
        trains: []});
    }
    if (u.includes('/api/departures') || u.includes('/api/arrivals')) {
      return json({station: 'TBD', station_name: 'Three Bridges',
        country: 'uk', services: []});
    }
    if (u.includes('/api/station-dots')) return json(dotsPayload);
    if (u.includes('/api/status')) return json({source: 'darwin'});
    if (u.includes('/api/watchlist')) return json({trains: []});
    return json({});
  };
}
async function waitForDots(w, timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < (timeoutMs || 20000)) {
    try {
      if (w.corridorHubPoints([51.495, -0.144], [50.828, -0.141])
          .length > 0) return true;
    } catch (e) { /* page still loading */ }
    await sleep(100);
  }
  return false;
}
function mockClock(w) {
  const RealDate = w.Date;
  function MockDate(...args) {
    return args.length ? new RealDate(...args) : new RealDate(FIXED_MS);
  }
  MockDate.now = () => FIXED_MS;
  MockDate.parse = RealDate.parse;
  MockDate.UTC = RealDate.UTC;
  MockDate.prototype = RealDate.prototype;
  w.Date = MockDate;
}
function trainMarkers(w) {
  const map = w.ensureTrackMap();
  const out = [];
  const seen = new Set();
  const walk = layer => {
    if (layer && layer.getLatLng && layer.options
        && layer.options.icon && !seen.has(layer)) {
      seen.add(layer);
      const el = layer.getElement && layer.getElement();
      if (el && (el.matches('[data-marker="train"]')
          || el.querySelector('[data-marker="train"]'))) {
        const ds = el.dataset || {};
        const pt = map.latLngToContainerPoint(layer.getLatLng());
        out.push({serviceId: ds.serviceId || '',
          cluster: !!el.querySelector('[data-cluster]'),
          x: pt.x, y: pt.y, latLng: layer.getLatLng()});
      }
    }
    if (layer && layer.eachLayer) layer.eachLayer(walk);
  };
  map.eachLayer(walk);
  return out;
}
(async () => {
  // --- Live dots (no Marston Vale stations): the corridor
  // runs straight and misses the halts.
  const dom = loadPage({fetch: fetchDots(DOTS), width: 390,
    hash: '#pane=track&mode=station&country=uk&station=TBD'
      + '&stationName=Three+Bridges&view=map'});
  const w = dom.window;
  check('dots loaded (control leg expands)',
    await waitForDots(w), 'corridorHubPoints stayed empty');
  const bare = w.expandCorridor([BEDFORD, BLETCHLEY]).pts;
  // Control: with the live dots (no Marston Vale stations) the
  // leg runs straight and misses the halts — the gap the seeds
  // close. This is a fixture property, not a code check: it
  // passes on old and new code alike.
  check('Marston Vale live dots: leg misses Stewartby (the gap)',
    polyDistKm(STEWARTBY, bare) > 2,
    'min distance ' + polyDistKm(STEWARTBY, bare).toFixed(2) + ' km');
  dom.window.close();

  // --- With the Marston Vale halts seeded.
  const dom2 = loadPage({fetch: fetchDots(DOTS_MV), width: 390,
    hash: '#pane=track&mode=station&country=uk&station=TBD'
      + '&stationName=Three+Bridges&view=map'});
  const w2 = dom2.window;
  check('dots+Marston Vale loaded (control leg expands)',
    await waitForDots(w2), 'corridorHubPoints stayed empty');
  const leg = w2.expandCorridor([BEDFORD, BLETCHLEY]).pts;
  check('Marston Vale seeded: leg passes near Stewartby',
    polyDistKm(STEWARTBY, leg) < 2,
    'min distance ' + polyDistKm(STEWARTBY, leg).toFixed(2) + ' km');
  check('Marston Vale seeded: leg passes near Woburn Sands',
    polyDistKm(WOBURN_SANDS, leg) < 2,
    'min distance ' + polyDistKm(WOBURN_SANDS, leg).toFixed(2)
      + ' km');
  check('Marston Vale seeded: leg stays clear of Flitwick (MML)',
    polyDistKm(FLITWICK, leg) > 2,
    'min distance ' + polyDistKm(FLITWICK, leg).toFixed(2) + ' km');
  const chordCut = leg.some((p, i) => i > 0
    && km(leg[i - 1], p) > 12
    && polyDistKm(STEWARTBY, [leg[i - 1], p]) > 2
    && polyDistKm(WOBURN_SANDS, [leg[i - 1], p]) > 2);
  check('Marston Vale seeded: no long chord skipping the halts',
    !chordCut, 'chord in drawn pts: ' + JSON.stringify(leg));
  dom2.window.close();

  // --- Routeless separation: a real render, then move one
  // placed train as if it had no drawable route.
  const fetchTbd = url => {
    const u = String(url);
    const json = v => Promise.resolve({ok: true, status: 200,
      json: async () => JSON.parse(JSON.stringify(v)),
      text: async () => JSON.stringify(v)});
    if (u.includes('/api/network')) {
      return json({hubs: [], routes: [], zoom: 6, partial: false,
        trains: []});
    }
    if (u.includes('/api/departures')) return json(DEPS);
    if (u.includes('/api/arrivals')) return json(ARRS);
    if (u.includes('/api/station-routes')) {
      const ids = decodeURIComponent(u.split('ids=')[1].split('&')[0])
        .split(',');
      const out = {};
      ids.forEach(id => { if (ROUTES[id]) out[id] = ROUTES[id]; });
      return json({routes: out});
    }
    if (u.includes('/api/station-dots')) return json(DOTS1729);
    if (u.includes('/api/status')) return json({source: 'darwin'});
    if (u.includes('/api/watchlist')) return json({trains: []});
    return json({});
  };
  const dom3 = loadPage({fetch: fetchTbd, width: 390,
    hash: '#pane=track&mode=station&country=uk&station=TBD'
      + '&stationName=Three+Bridges&view=map'});
  const w3 = dom3.window;
  mockClock(w3);
  const t0 = Date.now();
  while (Date.now() - t0 < 30000) {
    try { if (trainMarkers(w3).length >= 4) break; } catch (e) {}
    await sleep(200);
  }
  await sleep(6000);
  const markers = trainMarkers(w3).filter(m => !m.cluster);
  check('routeless: trains render', markers.length >= 4,
    'only ' + markers.length + ' markers');
  if (markers.length >= 4) {
    const map = w3.ensureTrackMap();
    // The marker farthest from the hub: clear of the hub label
    // box, so the ring search is not blocked by it.
    const hubPt = map.latLngToContainerPoint([51.117, -0.164]);
    let far = markers[0], farD = -1;
    markers.forEach(m => {
      const d = Math.hypot(m.x - hubPt.x, m.y - hubPt.y);
      if (d > farD) { farD = d; far = m; }
    });
    const moved = w3.separateFromPlacedMarkers(
      [far.latLng.lat, far.latLng.lng], null);
    const mpt = map.latLngToContainerPoint(moved);
    let minD = Infinity;
    markers.forEach(m => {
      minD = Math.min(minD, Math.hypot(mpt.x - m.x, mpt.y - m.y));
    });
    check('routeless: separated marker is >=18px from every '
      + 'placed marker (' + markers.length + ' placed)',
      minD >= 18, 'nearest placed marker only '
        + minD.toFixed(1) + 'px away');
    const stayed = Math.hypot(mpt.x - far.x, mpt.y - far.y);
    check('routeless: separated marker stays within 60px of its '
      + 'true spot', stayed <= 60,
      'moved ' + stayed.toFixed(1) + 'px');
  }
  dom3.window.close();
  summary('harness-uk-bedford-1843');
})();
