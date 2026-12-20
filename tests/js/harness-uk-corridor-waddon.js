// Bognor Regis -> London Victoria zigzag (James, 13:10
// 20 Dec 2026, tile-mode screenshot): train between Amberley
// and Pulborough, but the map showed stop 13 East Croydon with
// a dark-blue zigzag East Croydon -> Waddon -> north. This
// train calls Horsham, Crawley, Three Bridges, Gatwick
// Airport, East Croydon, Clapham Junction, London Victoria —
// it does not go via Waddon.
//
// Diagnosis (payloads captured 20 Dec 2026 from the ported
// dashboard, service 202612208055708): /api/service and
// /api/route are clean — 15 calling points, polyline through
// calling points only, no Waddon. Station dots are identical
// to the original's. Waddon enters in frontend corridor
// expansion of the East Croydon -> Clapham Junction leg:
// pickCorridorCandidates scores imp-3 Waddon (2.6km off the
// chord, t=0.085) ahead of the imp-5 Brighton-main-line
// stations, and dropZigzagWaypoints only checked INTERIOR
// picks, so the >90deg turn East Croydon -> Waddon -> Norbury
// (Waddon was the first pick) was never tested. The original
// code produces the same zigzag with the same dots — this is
// not a port deviation. Fix: endpoint-aware zigzag drop, a
// deviation penalty in corridorChain that is not negligible
// against hop^2, and the missing Brighton-main-line dots
// (Earlswood/Merstham/Coulsdon South/Selhurst/Thornton Heath,
// Nominatim railway results 20 Dec 2026, seeded in geo.py) so
// Gatwick -> East Croydon follows its own line instead of the
// Caterham branch via Whyteleafe South.
//
// Also: opening the train must frame the whole route (tracked
// triangle in view), not sit zoomed on a future stop.
const fs = require('fs');
const path = require('path');
const {loadPage, check, summary, sleep} = require('./helper');
const FX = path.join(__dirname, '..', 'fixtures');
const load = f => JSON.parse(fs.readFileSync(path.join(FX, f), 'utf8'));

const DOTS_OLD = load('station-dots-live-2026-12-12.json');
// Brighton-main-line stations seeded 20 Dec 2026 (geo.py,
// Nominatim railway results); the 12 Dec fixture predates them.
const BML = [
  {name: 'Earlswood', country: 'uk', lat: 51.22748, lon: -0.17091,
   code: '', tier: 3, imp: 5},
  {name: 'Merstham', country: 'uk', lat: 51.26384, lon: -0.15211,
   code: '', tier: 3, imp: 5},
  {name: 'Coulsdon South', country: 'uk', lat: 51.31576,
   lon: -0.13799, code: '', tier: 3, imp: 5},
  {name: 'Selhurst', country: 'uk', lat: 51.39221, lon: -0.08865,
   code: '', tier: 3, imp: 5},
  {name: 'Thornton Heath', country: 'uk', lat: 51.39894,
   lon: -0.10052, code: '', tier: 3, imp: 5},
];
const DOTS = {stations: DOTS_OLD.stations.concat(BML)};

// Calling points of the live Bognor Regis -> London Victoria
// service (route payload captured 20 Dec 2026; stop 13 is
// East Croydon, as in James's screenshot).
const STOPS = [
  ['Bognor Regis', 'BOG', 50.783, -0.673],
  ['Barnham', 'BAA', 50.8307449, -0.6402044],
  ['Ford', 'FOD', 50.8293642, -0.578301],
  ['Arundel', 'ARU', 50.8480121, -0.5462656],
  ['Amberley', 'AMY', 50.8964162, -0.5420304],
  ['Pulborough', 'PUL', 50.9575905, -0.5164713],
  ['Billingshurst', 'BIG', 51.0151815, -0.4503274],
  ['Christs Hospital', 'CHH', 51.0508094, -0.3638616],
  ['Horsham', 'HRH', 51.0656, -0.3204],
  ['Crawley', 'CRW', 51.112, -0.187],
  ['Three Bridges', 'TBD', 51.117, -0.164],
  ['Gatwick Airport', 'GTW', 51.157, -0.161],
  ['East Croydon', 'ECR', 51.375, -0.093],
  ['Clapham Junction', 'CLJ', 51.465, -0.17],
  ['London Victoria', 'VIC', 51.495, -0.144],
];
const POLY = STOPS.map(s => [s[2], s[3]]);
const WADDON = [51.36733, -0.11744];
const WEST_CROYDON = [51.37881, -0.10204];
const WHYTELEAFE_SOUTH = [51.30375, -0.07723];
const PURLEY = [51.33772, -0.11415];
const NORBURY = [51.41137, -0.1218];

function km(a, b) {
  const kx = Math.cos(a[0] * Math.PI / 180) * 111.32;
  return Math.hypot((b[1] - a[1]) * kx, (b[0] - a[0]) * 111.32);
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
// Sharpest turn (deg) at any interior vertex of a polyline.
function maxTurnDeg(pts) {
  let worst = 0;
  for (let i = 1; i < pts.length - 1; i++) {
    const kx = Math.cos(pts[i][0] * Math.PI / 180) * 111.32;
    const v1 = [(pts[i][1] - pts[i - 1][1]) * kx,
      (pts[i][0] - pts[i - 1][0]) * 111.32];
    const v2 = [(pts[i + 1][1] - pts[i][1]) * kx,
      (pts[i + 1][0] - pts[i][0]) * 111.32];
    const m1 = Math.hypot(...v1), m2 = Math.hypot(...v2);
    if (m1 < 0.3 || m2 < 0.3) continue;
    const cos = (v1[0] * v2[0] + v1[1] * v2[1]) / (m1 * m2);
    worst = Math.max(worst,
      Math.acos(Math.max(-1, Math.min(1, cos))) * 180 / Math.PI);
  }
  return worst;
}
function pathKm(pts) {
  let s = 0;
  for (let i = 1; i < pts.length; i++) s += km(pts[i - 1], pts[i]);
  return s;
}

function routePayload() {
  const nowS = Math.floor(Date.now() / 1000);
  const hhmm = ts => {
    const d = new Date(ts * 1000);
    return String(d.getHours()).padStart(2, '0') + ':'
      + String(d.getMinutes()).padStart(2, '0');
  };
  // Train between Amberley (stop 5, departed) and Pulborough
  // (stop 6, next), as in James's screenshot.
  const stations = STOPS.map((s, i) => {
    const ts = nowS + (i - 5) * 360 + 180;
    return {name: s[0], code: s[1], country: 'uk', lat: s[2],
      lon: s[3], mapped: true, scheduled: hhmm(ts),
      expected: hhmm(ts), scheduled_ts: ts, expected_ts: ts,
      platform: '1', cancelled: false, passed: i < 5,
      is_next: i === 5};
  });
  const pos = [50.927, -0.529];
  return {country: 'uk', service_id: '202612208055708',
    uid: '08055708', origin: 'Bognor Regis',
    destination: 'London Victoria', operator: 'Southern',
    scheduled: stations[0].scheduled, expected: stations[0].expected,
    delay_minutes: 9, cancelled: false, status: 'running',
    generated_at: new Date(nowS * 1000).toISOString(),
    as_of_ts: nowS, unmapped_stops: 0, stations: stations,
    polyline: POLY,
    position: {lat: pos[0], lon: pos[1], source: 'estimated',
      between: ['Amberley', 'Pulborough'], at_station: null,
      progress: 0.3},
    next_stop: {name: 'Pulborough',
      scheduled: stations[5].scheduled,
      expected: stations[5].expected}};
}

function fetchStubFor(dotsPayload, route) {
  return url => {
    const u = String(url);
    const json = v => Promise.resolve({ok: true, status: 200,
      json: async () => JSON.parse(JSON.stringify(v)),
      text: async () => JSON.stringify(v)});
    if (u.includes('/api/station-dots')) return json(dotsPayload);
    if (u.includes('/api/route')) return json(route);
    if (u.includes('/api/nearby')) {
      return json({tracked: route, others: [], total_others: 0});
    }
    if (u.includes('/api/network')) {
      return json({hubs: [], routes: [], zoom: 6, partial: false,
        trains: []});
    }
    if (u.includes('/api/departures') || u.includes('/api/arrivals')) {
      return json({station: 'TBD', station_name: 'Three Bridges',
        country: 'uk', services: []});
    }
    if (u.includes('/api/status')) return json({source: 'darwin'});
    if (u.includes('/api/watchlist')) return json({trains: []});
    return json({});
  };
}
async function waitForDots(w) {
  const t0 = Date.now();
  while (Date.now() - t0 < 20000) {
    try {
      if (w.corridorHubPoints([51.495, -0.144], [50.828, -0.141])
          .length > 0) return true;
    } catch (e) { /* page still loading */ }
    await sleep(100);
  }
  return false;
}
function checkRoute(tag, w) {
  const full = w.expandCorridor(POLY).pts;
  check(tag + ': line stays clear of Waddon',
    polyDistKm(WADDON, full) > 1.5,
    'min distance ' + polyDistKm(WADDON, full).toFixed(2) + ' km');
  // West Croydon station is only ~0.7km from East Croydon, so
  // the honest line passes near it; what must never happen is
  // a drawn VERTEX there (a detour via West Croydon).
  check(tag + ': no drawn vertex at West Croydon',
    full.every(pt => km(pt, WEST_CROYDON) > 0.5),
    'closest vertex ' + Math.min(
      ...full.map(pt => km(pt, WEST_CROYDON))).toFixed(2) + ' km');
  check(tag + ': no >90deg zigzag anywhere on the route',
    maxTurnDeg(full) <= 90,
    'sharpest turn ' + maxTurnDeg(full).toFixed(0) + 'deg');
  const gtwEcr = w.expandCorridor([POLY[11], POLY[12]]).pts;
  check(tag + ': Gatwick->East Croydon detour within 1.3x',
    pathKm(gtwEcr) <= km(POLY[11], POLY[12]) * 1.3,
    pathKm(gtwEcr).toFixed(1) + 'km vs direct '
      + km(POLY[11], POLY[12]).toFixed(1) + 'km');
  const ecrClj = w.expandCorridor([POLY[12], POLY[13]]).pts;
  check(tag + ': East Croydon->Clapham detour within 1.3x',
    pathKm(ecrClj) <= km(POLY[12], POLY[13]) * 1.3,
    pathKm(ecrClj).toFixed(1) + 'km vs direct '
      + km(POLY[12], POLY[13]).toFixed(1) + 'km');
  check(tag + ': East Croydon->Clapham bends via Norbury side',
    polyDistKm(NORBURY, ecrClj) < 1.5,
    'min distance ' + polyDistKm(NORBURY, ecrClj).toFixed(2)
      + ' km');
  return {full, gtwEcr};
}

(async () => {
  // --- Old dots (12 Dec fixture, no BML seeds): the endpoint
  // zigzag drop alone must remove Waddon. ---
  const domOld = loadPage({fetch: fetchStubFor(DOTS_OLD, routePayload()),
    width: 390,
    hash: '#pane=track&mode=station&country=uk&station=TBD'
      + '&stationName=Three+Bridges&view=map'});
  check('old dots loaded', await waitForDots(domOld.window));
  checkRoute('old-dots', domOld.window);
  domOld.window.close();

  // --- Current dots (with BML seeds): Gatwick -> East Croydon
  // follows the Brighton main line, not the Caterham branch. ---
  const route = routePayload();
  const dom = loadPage({fetch: fetchStubFor(DOTS, route), width: 390,
    hash: '#pane=track&mode=train&country=uk&serviceId='
      + '202612208055708&view=map'});
  const w = dom.window, d = dom.window.document;
  check('dots loaded', await waitForDots(w));
  const {gtwEcr} = checkRoute('bml-dots', w);
  check('bml-dots: Gatwick->East Croydon clear of Whyteleafe South',
    polyDistKm(WHYTELEAFE_SOUTH, gtwEcr) > 1.5,
    'min distance ' + polyDistKm(WHYTELEAFE_SOUTH, gtwEcr).toFixed(2)
      + ' km');
  check('bml-dots: Gatwick->East Croydon passes Purley side',
    polyDistKm(PURLEY, gtwEcr) < 2,
    'min distance ' + polyDistKm(PURLEY, gtwEcr).toFixed(2) + ' km');

  // --- Map fit on fresh select: whole route framed, tracked
  // train (between Amberley and Pulborough) in view — not
  // zoomed onto future stop East Croydon. ---
  const t0 = Date.now();
  let bounds = null;
  while (Date.now() - t0 < 20000) {
    try {
      bounds = w.eval('trackMap ? trackMap.getBounds() : null');
      if (bounds && /Pulborough/.test(
          d.getElementById('trackInfo').textContent)) break;
    } catch (e) { /* not ready */ }
    await sleep(100);
  }
  await sleep(500);
  bounds = w.eval('trackMap ? trackMap.getBounds() : null');
  const zoom = w.eval('trackMap ? trackMap.getZoom() : null');
  const contains = pt => bounds && bounds.contains(
    w.eval('L').latLng(pt[0], pt[1]));
  check('fit: tracked train position in frame',
    contains([50.927, -0.529]),
    'bounds ' + JSON.stringify(bounds) + ' zoom ' + zoom);
  check('fit: route origin Bognor Regis in frame',
    contains(POLY[0]), 'zoom ' + zoom);
  check('fit: route destination London Victoria in frame',
    contains(POLY[POLY.length - 1]), 'zoom ' + zoom);
  check('fit: not zoomed onto a future stop (zoom <= 11)',
    zoom != null && zoom <= 11, 'zoom ' + zoom);

  // Map -> Line -> Map keeps the train framed.
  d.getElementById('lineViewBtn').click();
  await sleep(400);
  d.getElementById('mapViewBtn').click();
  await sleep(400);
  const bounds2 = w.eval('trackMap ? trackMap.getBounds() : null');
  check('fit: Map/Line toggle keeps tracked train in frame',
    !!(bounds2 && bounds2.contains(w.eval('L').latLng(50.927, -0.529))),
    'bounds ' + JSON.stringify(bounds2));
  dom.window.close();

  summary('harness-uk-corridor-waddon');
})().catch(e => { console.error(e); process.exitCode = 1; });
