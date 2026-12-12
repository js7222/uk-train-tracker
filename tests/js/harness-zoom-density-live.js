// Live zoom-out density failures (12 Dec 2026, Roma zoom ~6):
//  1. Fractional fit zoom: a Roma fit at e.g. 10.25 zoomed out
//     4 clicks lands on 6.25, which the old strict `zoom > 6`
//     gate rejected — the network overlay never ran, hint stayed
//     hub-only ("Showing 8 of 16").
//  2. Near-but-not-identical positions: hub trains a few km apart
//     near Termini (~1-3px on screen at zoom 6) were never
//     grouped by the old fixed 0.0018deg/0.0025deg thresholds
//     (~0.2px at zoom 6) and drew on top of each other.
//  3. Hint overwrite: a station re-render after the overlay
//     landed reset the hint to hub-only.
// Fixture mirrors harness-zoom-density but jitters every hub
// train a few km off the hub instead of stacking them exactly
// on it, and zooms to the fractional 6.25.
const {loadPage, check, summary, sleep} = require('./helper');
const nowS = Math.floor(Date.now() / 1000);
const hhmm = ts => { const d = new Date(ts * 1000);
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };
const HUB = {name: 'Roma Termini', code: 'S08409', lat: 41.901, lon: 12.501};
const S = (name, code, lat, lon) => ({name, code, lat, lon});
const ROUTES = {
  'Milano Centrale': [HUB, S('Firenze S.M.N.', 'S06421', 43.776, 11.248),
    S('Bologna C.le', 'S05043', 44.505, 11.343),
    S('Milano Centrale', 'S01700', 45.486, 9.204)],
  'Torino Porta Nuova': [HUB, S('Firenze S.M.N.', 'S06421', 43.776, 11.248),
    S('Bologna C.le', 'S05043', 44.505, 11.343),
    S('Torino Porta Nuova', 'S00220', 45.062, 7.678)],
  'Venezia S.lucia': [HUB, S('Firenze S.M.N.', 'S06421', 43.776, 11.248),
    S('Bologna C.le', 'S05043', 44.505, 11.343),
    S('Venezia S.lucia', 'S02593', 45.441, 12.321)],
  'Napoli Centrale': [HUB, S('Napoli Afragola', 'S09219', 40.931, 14.339),
    S('Napoli Centrale', 'S09218', 40.853, 14.272)],
  'Ancona': [HUB, S('Orte', 'S08300', 42.43, 12.4),
    S('Terni', 'S08200', 42.563, 12.652),
    S('Ancona', 'S07000', 43.616, 13.497)],
  'Fiumicino Aeroporto': [HUB, S('Roma Ostiense', 'S08420', 41.876, 12.482),
    S('Fiumicino Aeroporto', 'S08430', 41.794, 12.251)],
};
const DOTS = [
  {name: 'Roma Termini', country: 'it', lat: 41.901, lon: 12.501,
   code: 'S08409', tier: 1, imp: 1},
  {name: 'Firenze S.M.N.', country: 'it', lat: 43.776, lon: 11.248,
   code: 'S00343', tier: 1, imp: 1},
  {name: 'Bologna C.le', country: 'it', lat: 44.505, lon: 11.343,
   code: 'S00402', tier: 1, imp: 1},
  {name: 'Milano Centrale', country: 'it', lat: 45.486, lon: 9.204,
   code: 'S01700', tier: 1, imp: 1},
  {name: 'Napoli Centrale', country: 'it', lat: 40.853, lon: 14.272,
   code: 'S09218', tier: 1, imp: 1},
];
const NETWORK = {hubs: DOTS, routes: [], zoom: 6, partial: false,
  trains: [
    {label: 'IC 542', service_id: 'IT:S01700:542:1', operator: 'Trenitalia',
     origin: 'Milano Centrale', country: 'it', destination: 'Bologna C.le',
     from_lat: 45.486, from_lon: 9.204, to_lat: 44.505, to_lon: 11.343,
     lat: 45.0, lon: 10.2, progress: 0.4, estimated: true,
     category_bonus: 10},
    {label: 'FR 9520', service_id: 'IT:S00343:9520:1',
     operator: 'Trenitalia', origin: 'Firenze S.M.N.', country: 'it',
     destination: 'Bologna C.le',
     from_lat: 43.776, from_lon: 11.248, to_lat: 44.505, to_lon: 11.343,
     lat: 44.1, lon: 11.3, progress: 0.4, estimated: true,
     category_bonus: 18},
    {label: 'IC 999', service_id: 'IT:S08409:999:1', operator: 'Trenitalia',
     origin: 'Roma Termini', country: 'it', destination: 'Frosinone',
     from_lat: 41.901, from_lon: 12.501, to_lat: 41.641, to_lon: 13.326,
     lat: 41.8, lon: 12.9, progress: 0.4, estimated: true,
     category_bonus: 10},
  ]};
let uid = 9000;
const services = [];
const routeById = {};
let n = 0;
Object.entries(ROUTES).forEach(([dest, stops]) => {
  for (let j = 0; j < 3; j++) {
    const num = uid++;
    const id = 'IT:S08409:' + num + ':1796511600000';
    services.push({service_id: id, uid: String(num), destination: dest,
      origin: HUB.name, scheduled: '13:0' + j, expected: '13:0' + j,
      delay_minutes: 0, platform: '5', operator: 'Trenitalia',
      status: 'On time'});
    const stations = stops.map((s, k) => ({...s,
      scheduled: hhmm(nowS + k * 1800), expected: hhmm(nowS + k * 1800),
      scheduled_ts: nowS + k * 1800, expected_ts: nowS + k * 1800,
      delay_minutes: 0, passed: k === 0, is_next: k === 1, platform: '5',
      mapped: true}));
    // Jittered a few km off the hub (0.005-0.03deg ~= 0.5-3km,
    // ~1-2px at zoom 6): the live Roma cluster, not an exact stack.
    const jlat = [0, 0.008, 0.016, 0.024, 0.005, 0.012][n % 6];
    const jlon = [0, 0.006, 0.013, 0.02, 0.009, 0.004][n % 6];
    n++;
    routeById[id] = {service_id: id, uid: String(num), country: 'it',
      origin: HUB.name, destination: dest, operator: 'Trenitalia',
      status: 'running', delay_minutes: 0, stations,
      polyline: stops.map(s => [s.lat, s.lon]),
      position: {lat: HUB.lat + jlat, lon: HUB.lon + jlon, progress: 0,
        source: 'estimated', between: [HUB.name, stops[1].name],
        at_station: null},
      next_stop: stations[1]};
  }
});
const board = {station: HUB.name, country: 'it', services};
let networkFetches = 0;
function fetchStub(url) {
  const u = String(url);
  const json = v => Promise.resolve({ok: true, status: 200,
    json: async () => JSON.parse(JSON.stringify(v)),
    text: async () => JSON.stringify(v)});
  if (u.includes('/api/network')) { networkFetches++; return json(NETWORK); }
  if (u.includes('/api/europe/departures')) return json(board);
  if (u.includes('/api/europe/arrivals')) return json(board);
  if (u.includes('/api/station-routes')) {
    const ids = decodeURIComponent(u.split('ids=')[1].split('&')[0])
      .split(',');
    const routes = {};
    ids.forEach(id => { if (routeById[id]) routes[id] = routeById[id]; });
    return json({routes});
  }
  if (u.includes('/api/status')) return json({ok: true});
  if (u.includes('station-dots')) return json({stations: DOTS});
  return json({});
}
function minGap(pts) {
  let min = Infinity;
  for (let i = 0; i < pts.length; i++) {
    for (let j = i + 1; j < pts.length; j++) {
      min = Math.min(min, Math.hypot(pts[i][0] - pts[j][0],
        pts[i][1] - pts[j][1]));
    }
  }
  return min;
}
async function waitFor(fn, t) {
  const t0 = Date.now();
  while (Date.now() - t0 < (t || 10000)) {
    try { if (fn()) return true; } catch (e) { /* retry */ }
    await sleep(50);
  }
  return false;
}
(async () => {
  const dom = loadPage({fetch: fetchStub, width: 800,
    hash: '#pane=track&mode=station&country=it&station=S08409'
      + '&stationName=Roma%20Termini&view=map'});
  const w = dom.window, d = w.document;
  await waitFor(() => w.ensureTrackMap
    && d.body.textContent.includes('Roma Termini'), 15000);
  const map = w.ensureTrackMap();
  // Fractional zoom-out, as a real fit zoom (10.25) stepped
  // down 4 clicks lands on 6.25, not exactly 6. jsdom Leaflet
  // snaps setZoom(6.25) to 6, so force the fractional zoom
  // through getZoom and call the overlay directly: the old
  // strict `zoom > 6` gate rejected 6.25 outright.
  const realGetZoom = map.getZoom.bind(map);
  map.getZoom = () => 6.25;
  networkFetches = 0;
  w._networkTrains = [];
  await w.renderNetworkOverlay();
  check('fractional zoom 6.25 still runs network overlay',
    networkFetches >= 1 && (w._networkTrains || []).length >= 2,
    'fetches=' + networkFetches + ' network='
    + JSON.stringify((w._networkTrains || []).map(t => t.label)));
  check('zoom 6.25 includes >=2 non-hub network trains',
    (w._networkTrains || []).length >= 2);
  map.getZoom = realGetZoom;
  // Spread, measured in screen pixels via the map projection
  // (DOM marker transforms do not exist in jsdom, so reading
  // marker elements proves nothing — minGap([]) is Infinity).
  // At a zoom-6 span a hub cluster must COLLAPSE to its mean,
  // not spread: a 28px ring there is ~200km and put triangles
  // in the Tyrrhenian Sea (live 12 Dec 2026). At a fit span
  // the same trains spread >=20px apart.
  const clusterTrains = [0, 0.008, 0.016, 0.024].map((dlat, i) => ({
    position: {lat: HUB.lat + dlat, lon: HUB.lon + [0, 0.006, 0.013, 0.02][i]},
    bearingDeg: null}));
  const collapsed = w.spreadTrainPositions(clusterTrains,
    w.spreadRadiusDeg(15));
  const maxKm = Math.max(...collapsed.positions.map((p, i) => {
    const dlat = (p[0] - (HUB.lat + [0, 0.008, 0.016, 0.024][i])) * 110.57;
    const dlon = (p[1] - (HUB.lon + [0, 0.006, 0.013, 0.02][i])) * 111.32
      * Math.cos(HUB.lat * Math.PI / 180);
    return Math.hypot(dlat, dlon);
  }));
  check('hub cluster collapses at zoom-6 span (no sea displacement)',
    collapsed.groups.length === 1 && collapsed.groups[0].collapsed
      && maxKm < 5,
    'collapsed=' + JSON.stringify(collapsed.groups.map(g => g.collapsed))
    + ' maxKm=' + maxKm.toFixed(1));
  const spread = w.spreadTrainPositions(clusterTrains,
    w.spreadRadiusDeg(1.0));
  // Fit-span pixels: 600px per degree of span (same convention
  // as the Lecce harness), not the map's current zoom-6
  // projection — the spread was computed for a 1deg span.
  const cosLat = Math.cos(HUB.lat * Math.PI / 180);
  const pxPts = spread.positions.map(p => [
    (p[1] - HUB.lon) * cosLat * 600, -(p[0] - HUB.lat) * 600]);
  const gap = minGap(pxPts);
  check('near-hub markers >=20px apart at fit span', gap >= 20,
    'minGap=' + gap.toFixed(1));
  // Integer zoom-out through the real flow: wait for the hint
  // itself to settle (the overlay fetch is async and a station
  // re-render in between resets it — reading it too early
  // sees an empty/hub-only hint).
  map.setZoom(6);
  const hintOk = await waitFor(() => {
    const h = (d.getElementById('lodHint') || {textContent: ''})
      .textContent;
    return /\d+ of 21 trains drawn/.test(h);
  }, 10000);
  const hint = (d.getElementById('lodHint') || {textContent: ''})
    .textContent;
  const shown = parseInt((hint.match(/(\d+) of \d+ trains drawn/) || [])[1] || '0', 10);
  // The counter counts triangles drawn (a collapsed "+n" cluster
  // badge counts as one marker), not trains represented — so
  // "3 of 21 trains drawn" with 1 hub cluster + 2 network markers
  // is correct here (James, 12 Dec 2026).
  const markersDrawn = d.querySelectorAll('[data-marker="train"]').length;
  check('zoom 6 hint counts markers drawn (hub + network)',
    hintOk && shown === markersDrawn && / of 21/.test(hint),
    'hint=' + hint + ' markers=' + markersDrawn);
  // A later station re-render (refresh tick) must not reset
  // the hint to hub-only.
  if (typeof w.renderStationLinesMap === 'function') {
    w.renderStationLinesMap(false);
    await sleep(300);
    const hint2 = (d.getElementById('lodHint') || {textContent: ''})
      .textContent;
    const shown2 = parseInt(
      (hint2.match(/(\d+) of \d+ trains drawn/) || [])[1] || '0', 10);
    const markers2 = d.querySelectorAll('[data-marker="train"]').length;
    // Exact hub count may shift a tier between renders; what
    // must survive is the network total and the counter
    // equalling the markers drawn (hub-only would be "of 18").
    check('hint still counts network trains after re-render',
      / of 21/.test(hint2) && shown2 === shown
        && shown2 === markers2,
      'before=' + hint + ' after=' + hint2 + ' markers=' + markers2);
  } else {
    check('renderStationLinesMap exposed', false, 'not a function');
  }
  dom.window.close();
  summary('harness-zoom-density-live');
})();
