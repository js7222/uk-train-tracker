// Sutton (London) station view, live 20:31 GMT 12 Dec 2026
// (James's screenshot: "8 of 9 trains drawn"). Fixtures are the
// live SUO boards captured 20:40, the 25 board services' routes
// captured 20:52-20:53, and station-dots captured 20:52 the same
// evening, so the render reproduces his screenshot.
//
// (a) Sutton -> London Bridge chord: the station graph draws TWO
//     lines out of Sutton. The left one is a proper chained route
//     (Sutton -> Carshalton -> Mitcham -> Balham -> Victoria).
//     The right one is a long STRAIGHT light-blue line from
//     central London (London Bridge area) vertically down to the
//     East Croydon area, cutting straight across Sydenham /
//     Crystal Palace with no stations on it. The real Sutton ->
//     London Bridge route runs via West Croydon, Norwood Junction,
//     Anerley, Penge West, Sydenham, Forest Hill, Honor Oak Park,
//     Brockley and New Cross Gate. Same bug class as the
//     Horsham -> Barnham chord (Three Bridges, 17:29): the
//     Norwood Junction <-> London Bridge leg has no train calling
//     in between, so no calling pattern supplies intermediates —
//     the chain can only come from the station-dots dataset, and
//     every station on that leg was missing from it (Sutton,
//     West Croydon, Wallington, Waddon and Carshalton Beeches
//     were unmapped too). Fixed by seeding them in src/geo.py
//     (Nominatim railway results, 12 Dec 2026).
// (b) Overlapping triangles: two orange triangles sit on top of
//     each other mid-map, just above a station dot south-west of
//     the centre (near the A216 label) — one pointing down-right,
//     one pointing down. No two train triangles may share a screen
//     position; the closest pair must be >= 18px apart.
//
// Red/green: the dots fixture has two variants. The default run
// serves the FIXED dots (captured 1281 + the 15 seeded stations,
// entries verbatim from station_dots() after the seed fix) and
// must pass every check. With SUTTON_DOTS=old it serves the
// pre-fix dots and the chord checks must FAIL — the chord is
// drawn, the Sydenham-line via points have no drawn vertex
// near them. The routes fixture carries the seeded coords for
// the corridor stations (what the server returns once the seeds
// are deployed); the Python test in test_dots.py proves the
// seeds themselves resolve locally.
const fs = require('fs');
const path = require('path');
const {loadPage, check, summary, sleep} = require('./helper');
const FX = path.join(__dirname, '..', 'fixtures');
const load = f => JSON.parse(fs.readFileSync(path.join(FX, f), 'utf8'));
const DEPS = load('darwin-sutton-deps-2031.json');
const ARRS = load('darwin-sutton-arrs-2031.json');
const ROUTES = load('darwin-sutton-routes-2031.json').routes;
const DOTS_OLD = load('station-dots-sutton-2031.json');
const DOTS_FIXED = load('station-dots-sutton-2031-fixed.json');
const DOTS_OLD_MODE = process.env.SUTTON_DOTS === 'old';
const FIXED_MS = Date.parse('2026-12-12T20:53:00Z');
const LBG = [51.505, -0.086];
const NWD = [51.3971695, -0.0746988];
const CHORD_MID = [(LBG[0] + NWD[0]) / 2, (LBG[1] + NWD[1]) / 2];
const VIA = [
  [51.4125768, -0.065494], // Anerley
  [51.4175031, -0.060661], // Penge West
  [51.4264604, -0.0531484], // Sydenham
  [51.4392419, -0.0530903], // Forest Hill
  [51.4504605, -0.0450199], // Honor Oak Park
  [51.4642287, -0.0376125], // Brockley
  [51.4752983, -0.0404289], // New Cross Gate
];
const CHAIN = [
  [51.3571959, -0.1693507], // Carshalton Beeches
  [51.3602348, -0.1505899], // Wallington
  [51.3673338, -0.1174351], // Waddon
  [51.378808, -0.1020387], // West Croydon
];
const km = (a, b) => {
  const kx = Math.cos(a[0] * Math.PI / 180) * 111.32;
  return Math.hypot((a[1] - b[1]) * kx, (a[0] - b[0]) * 111.32);
};
const distPtSegKm = (p, a, b) => {
  const kx = Math.cos(p[0] * Math.PI / 180) * 111.32;
  const px = p[1] * kx, py = p[0] * 111.32;
  const ax = a[1] * kx, ay = a[0] * 111.32,
    bx = b[1] * kx, by = b[0] * 111.32;
  const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
  let t = l2 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
};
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
function makeFetch() {
  return url => {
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
    if (u.includes('/api/station-dots')) {
      return json(DOTS_OLD_MODE ? DOTS_OLD : DOTS_FIXED);
    }
    if (u.includes('/api/status')) return json({source: 'darwin'});
    if (u.includes('/api/watchlist')) return json({trains: []});
    return json({});
  };
}
function polylines(w) {
  const map = w.ensureTrackMap();
  const out = [];
  const walk = layer => {
    if (layer && layer.getLatLngs && !layer.getLatLng) {
      const ll = layer.getLatLngs();
      const flat = (Array.isArray(ll[0]) ? ll.flat() : ll);
      out.push({
        pts: flat.map(p => [p.lat, p.lng]),
        cls: (layer.options && layer.options.className) || '',
      });
    }
    if (layer && layer.eachLayer) layer.eachLayer(walk);
  };
  map.eachLayer(walk);
  return out;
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
        out.push({
          serviceId: ds.serviceId || '',
          cluster: !!el.querySelector('[data-cluster]'),
          x: pt.x, y: pt.y,
        });
      }
    }
    if (layer && layer.eachLayer) layer.eachLayer(walk);
  };
  map.eachLayer(walk);
  return out;
}
function checkCorridor(w, label) {
  const lines = polylines(w);
  const chordSegs = [];
  lines.forEach(L => {
    for (let i = 1; i < L.pts.length; i++) {
      const a = L.pts[i - 1], b = L.pts[i];
      if (km(a, b) < 5) continue;
      // A long segment running down the chord's middle while
      // skipping the Sydenham-line intermediates. One via
      // point near the segment does not excuse it — Anerley
      // sits 0.8km off the straight chord — so the segment
      // only counts as chained when at least half the via
      // points lie on it.
      const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      const near = VIA.filter(v => distPtSegKm(v, a, b) < 1.5).length;
      if (km(mid, CHORD_MID) < 3 && near < VIA.length / 2) {
        chordSegs.push(L.cls + ' chord-like ' + JSON.stringify(a)
          + '->' + JSON.stringify(b) + ' ' + km(a, b).toFixed(1) + 'km');
      }
    }
  });
  check(label + ': no London Bridge->Norwood Junction chord drawn',
    chordSegs.length === 0, chordSegs.slice(0, 3).join('; '));
  const viaHit = VIA.every(v => lines.some(L =>
    L.pts.some(p => km(p, v) < 1.5)));
  check(label + ': Sydenham line drawn through intermediates',
    viaHit, 'a via stop has no drawn vertex within 1.5km');
  const chainHit = CHAIN.every(v => lines.some(L =>
    L.pts.some(p => km(p, v) < 1.5)));
  check(label + ': Sutton->Norwood chain drawn through intermediates',
    chainHit, 'a chain stop has no drawn vertex within 1.5km');
}
function checkCorridorTier4(w, label) {
  // Function level, like the TBD tier-4 check: at tier 4 the
  // zoomed viewport is too tight to hold the whole corridor,
  // and Leaflet clips the polylines, so a render-level check
  // cannot see the far vertices. Check the graph edge itself.
  let graph = null;
  try { graph = w.stationGraphForTier(4).graph; } catch (e) {}
  check(label + ': tier-4 graph ready', !!graph, 'no graph');
  if (!graph) return;
  let edge = null;
  graph.edges.forEach(e => {
    const a = graph.nodeById.get(e.a), b = graph.nodeById.get(e.b);
    if (!a || !b) return;
    if ((a.name === 'Norwood Junction' && b.name === 'London Bridge')
        || (a.name === 'London Bridge'
          && b.name === 'Norwood Junction')) {
      edge = e;
    }
  });
  check(label + ': tier-4 Norwood Junction<->London Bridge edge exists',
    !!edge, 'no such edge in the tier-4 graph');
  if (!edge) return;
  const a = graph.nodeById.get(edge.a), b = graph.nodeById.get(edge.b);
  const stations = [{name: a.name, code: a.code, lat: a.lat, lon: a.lon}]
    .concat(edge.via || [])
    .concat([{name: b.name, code: b.code, lat: b.lat, lon: b.lon}]);
  const filled = w.filledStationPoints(stations, 'uk')
    .filter(p => p && p[0] != null);
  const expanded = w.expandCorridor(filled);
  const pts = (expanded && expanded.pts) || filled;
  const viaHit = VIA.every(v => pts.some(p => km(p, v) < 1.5));
  check(label + ': tier-4 edge draws through the Sydenham line',
    viaHit, 'drawn pts: ' + JSON.stringify(pts));
  const chord = pts.some((p, i) => i > 0
    && km(pts[i - 1], p) > 5
    && km([(pts[i - 1][0] + p[0]) / 2,
      (pts[i - 1][1] + p[1]) / 2], CHORD_MID) < 3
    && VIA.filter(v => distPtSegKm(v, pts[i - 1], p) < 1.5).length
      < VIA.length / 2);
  check(label + ': tier-4 edge has no straight chord segment',
    !chord, 'chord in drawn pts: ' + JSON.stringify(pts));
  // The Sutton -> Norwood chain stations are kept nodes at
  // tier 4 with real coords (not interpolated straight).
  const chainNodes = CHAIN.every(v => {
    let found = false;
    graph.nodes.forEach(n => {
      if (n.lat != null && km([n.lat, n.lon], v) < 1.5) found = true;
    });
    return found;
  });
  check(label + ': tier-4 Sutton->Norwood chain stations are nodes',
    chainNodes, 'a chain stop is not a tier-4 node');
}
function checkTriangles(w, label) {
  const ms = trainMarkers(w).filter(m => !m.cluster);
  const close = [];
  let minD = Infinity, minPair = '';
  for (let i = 0; i < ms.length; i++) {
    for (let j = i + 1; j < ms.length; j++) {
      const d = Math.hypot(ms[i].x - ms[j].x, ms[i].y - ms[j].y);
      if (d < minD) { minD = d; minPair = (ms[i].serviceId || '?')
        + '/' + (ms[j].serviceId || '?'); }
      if (d < 10) {
        close.push((ms[i].serviceId || '?') + '/'
          + (ms[j].serviceId || '?') + ' ' + d.toFixed(1) + 'px');
      }
    }
  }
  check(label + ': no two triangles share a screen position ('
    + ms.length + ' drawn)', close.length === 0,
    close.slice(0, 3).join('; '));
  check(label + ': closest triangle pair separated >= 18px',
    minD >= 18, 'closest ' + minPair + ' only '
    + (minD === Infinity ? 'n/a' : minD.toFixed(1) + 'px'));
}
async function runScenario() {
  const tag = DOTS_OLD_MODE ? 'dots-old' : 'dots-fixed';
  const dom = loadPage({fetch: makeFetch(), width: 390,
    hash: '#pane=track&mode=station&country=uk&station=SUO'
      + '&stationName=Sutton+(London)&view=map'});
  const w = dom.window;
  mockClock(w);
  const t0 = Date.now();
  while (Date.now() - t0 < 30000) {
    try { if (trainMarkers(w).length >= 4) break; } catch (e) {}
    await sleep(200);
  }
  await sleep(6000);
  check(tag + ': trains render', trainMarkers(w).length >= 4,
    'only ' + trainMarkers(w).length + ' markers');
  checkCorridor(w, tag + ' fit-tier');
  // Zoom in two steps, as James had: the overlapping pair sits
  // near the hub, and the chord leg is at its clearest here.
  // Keep the view centred on the hub so the corridor stays in
  // view (a bare setZoom recentres on the map centre and pans
  // the corridor out of the viewport).
  const map = w.ensureTrackMap();
  map.setView([51.3597, -0.1909], map.getZoom() + 2, {animate: false});
  await sleep(4000);
  check(tag + ' zoomed: tier is 4', w.currentLodTier() === 4,
    'tier ' + w.currentLodTier());
  checkCorridorTier4(w, tag + ' zoomed');
  checkTriangles(w, tag + ' zoomed');
  dom.window.close();
}
(async () => {
  await runScenario();
  summary('harness-uk-sutton-2031');
})();
