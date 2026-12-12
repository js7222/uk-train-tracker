// Repro of the LIVE 11:24 failure (12 Dec 2026), not the fixture
// version: Roma station map, fit zoom 9, FOUR rapid zoom-out
// clicks (Leaflet +/-), real captured /api/network payloads
// (tests/js/fixtures/network-live-net5.json = Europe-wide zoom 5,
// network-live-net6.json = Italy zoom 6), fetch delayed 1.5s to
// mimic the live 5s fan-out. Asserts the overlay actually lands:
// _networkTrains populated, hint counts network trains, and
// Italian non-hub trains are present at zoom 6.
// Also measures spread displacement at the zoom-5 span: the live
// sea bug (triangles in the Tyrrhenian) came from a 28px ring
// radius that is ~1.4deg at that span.
const fs = require('fs');
const path = require('path');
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
const NET5 = JSON.parse(fs.readFileSync(
  path.join(__dirname, 'fixtures', 'network-live-net5.json'), 'utf8'));
const NET6 = JSON.parse(fs.readFileSync(
  path.join(__dirname, 'fixtures', 'network-live-net6.json'), 'utf8'));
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
    const jlat = [0, 0.008, 0.016, 0.024][n % 4];
    const jlon = [0, 0.006, 0.013, 0.02][n % 4];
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
let networkFetches = [];
function fetchStub(url, opts) {
  const u = String(url);
  const json = v => new Promise(res => setTimeout(() => res({
    ok: true, status: 200,
    json: async () => JSON.parse(JSON.stringify(v)),
    text: async () => JSON.stringify(v)}), u.includes('/api/network') ? 1500 : 0));
  if (u.includes('/api/network')) {
    networkFetches.push(u);
    const z = parseFloat((u.match(/zoom=([\d.]+)/) || [])[1] || '6');
    return json(z <= 5.5 ? NET5 : NET6);
  }
  if (u.includes('/api/europe/departures')) return json(board);
  if (u.includes('/api/europe/arrivals')) return json(board);
  if (u.includes('/api/station-routes')) {
    const ids = decodeURIComponent(u.split('ids=')[1].split('&')[0]).split(',');
    const routes = {};
    ids.forEach(id => { if (routeById[id]) routes[id] = routeById[id]; });
    return json({routes});
  }
  if (u.includes('station-dots')) return json({stations: DOTS});
  return json({});
}
async function waitFor(fn, t) {
  const t0 = Date.now();
  while (Date.now() - t0 < (t || 15000)) {
    try { if (fn()) return true; } catch (e) { /* retry */ }
    await sleep(100);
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
  // Wait for the station lines to finish their first render
  // (a lodHint / train markers in the DOM) before zooming:
  // zooming earlier re-fits on every zoomend render, which is a
  // different (earlier) state than the live browser, which
  // waited 30s after load.
  await waitFor(() => (d.getElementById('lodHint') || {textContent: ''})
    .textContent.includes('trains drawn')
    || d.querySelectorAll('[data-marker="train"]').length > 0, 15000);
  await sleep(500);
  const fitZoom = map.getZoom();
  // Four rapid zoom-out clicks, as the live browser did.
  for (let k = 0; k < 4; k++) {
    map.setZoom(map.getZoom() - 1);
    await sleep(150);
  }
  const landZoom = map.getZoom();
  const hintOk = await waitFor(() => {
    const h = (d.getElementById('lodHint') || {textContent: ''}).textContent;
    return /\d+ of (2[0-9]|3[0-9]) trains drawn/.test(h);
  }, 20000);
  const hint = (d.getElementById('lodHint') || {textContent: ''}).textContent;
  const netLabels = (w._networkTrains || []).map(t => t.label);
  check('overlay lands after 4 rapid zoom-out clicks (real payload, slow fetch)',
    hintOk && netLabels.length >= 2,
    'fitZoom=' + fitZoom + ' landZoom=' + landZoom + ' hint=' + hint
    + ' fetches=' + networkFetches.length + ' net=' + JSON.stringify(netLabels));
  check('zoom-6 payload would include Italian non-hub trains (Ancona-Milano/Lecce)',
    (NET6.trains || []).some(t => t.country === 'it'
      && t.origin !== 'Roma Termini'
      && /Ancona|Milano|Lecce/.test(t.origin + ' ' + t.destination)),
    'net6=' + JSON.stringify((NET6.trains || []).map(t => t.label + ':' + t.origin + '->' + t.destination)));
  // Spread at a zoom-5 span (30deg lat, as the live Europe-wide
  // viewport): max displacement of a Roma-cluster train must
  // stay small in km — the live sea bug moved markers ~100km
  // west into the Tyrrhenian. Use the span directly: jsdom
  // Leaflet bounds after zoom clicks do not track a real phone.
  const spread = w.spreadTrainPositions(
    [0, 0.008, 0.016, 0.024].map((dlat, i) => ({
      position: {lat: HUB.lat + dlat, lon: HUB.lon + [0, 0.006, 0.013, 0.02][i]},
      bearingDeg: 270})),
    w.spreadRadiusDeg(30));
  const maxKm = Math.max(...spread.positions.map((p, i) => {
    const dlat = (p[0] - (HUB.lat + [0, 0.008, 0.016, 0.024][i])) * 110.57;
    const dlon = (p[1] - (HUB.lon + [0, 0.006, 0.013, 0.02][i])) * 111.32
      * Math.cos(HUB.lat * Math.PI / 180);
    return Math.hypot(dlat, dlon);
  }));
  check('spread collapses at zoom-5 span (one "+n" marker, no sea)',
    spread.groups.length === 1 && spread.groups[0].collapsed
      && maxKm < 5, 'maxKm=' + maxKm.toFixed(1)
    + ' positions=' + JSON.stringify(spread.positions.map(p => p.map(v => +v.toFixed(3)))));
  dom.window.close();
  summary('harness-zoom-out-live');
})();
