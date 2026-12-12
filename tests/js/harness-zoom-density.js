// Zoom-out train density (James, 12 Dec 2026: Roma at zoom ~6
// showed only 4 of 18 trains) + viewport network trains on
// unconnected important routes. Station map, 18 board trains
// (6 corridors x 3, all starting at the hub so the spread is
// stressed), /api/network returning 2 non-hub intercity trains
// (Milano->Bologna, Firenze->Bologna) and 1 hub-origin train
// (Roma->Frosinone, must be excluded).
const {loadPage, check, summary, sleep} = require('./helper');
const nowS = Math.floor(Date.now() / 1000);
const hhmm = ts => { const d = new Date(ts * 1000);
  return String(d.getHours()).padStart(2, '0') + ':'
    + String(d.getMinutes()).padStart(2, '0'); };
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
    routeById[id] = {service_id: id, uid: String(num), country: 'it',
      origin: HUB.name, destination: dest, operator: 'Trenitalia',
      status: 'running', delay_minutes: 0, stations,
      polyline: stops.map(s => [s.lat, s.lon]),
      // All trains still at the hub: worst case for overlap.
      position: {lat: HUB.lat, lon: HUB.lon, progress: 0,
        source: 'estimated', between: [HUB.name, stops[1].name],
        at_station: HUB.name},
      next_stop: stations[1]};
  }
});
const board = {station: HUB.name, country: 'it', services};
function fetchStub(url) {
  const u = String(url);
  const json = v => Promise.resolve({ok: true, status: 200,
    json: async () => JSON.parse(JSON.stringify(v)),
    text: async () => JSON.stringify(v)});
  if (u.includes('/api/network')) return json(NETWORK);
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
function trainMarkers(d) {
  return [...d.querySelectorAll('[data-marker="train"]')];
}
function markerPts(d, w) {
  // Leaflet divIcon markers carry translate3d(x,y,0) in style.
  const pts = [];
  trainMarkers(d).forEach(el => {
    const host = el.closest('.leaflet-marker-icon') || el;
    const m = /translate3d\(\s*(-?[\d.]+)px,\s*(-?[\d.]+)px/
      .exec(host.style.transform || '');
    if (m) pts.push([parseFloat(m[1]), parseFloat(m[2])]);
  });
  return pts;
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
  await waitFor(() => w.ensureTrackMap && trainMarkers(d).length >= 10,
    15000);
  const fitCount = trainMarkers(d).length;
  check('fit (default tier) shows 8 hub trains', fitCount === 8,
    'count=' + fitCount);
  const map = w.ensureTrackMap();
  const baseZoom = map.getZoom();
  // Zoom out to 6: graduated cap 8-9 hub trains + network trains.
  // The hub cluster collapses into one "+n" marker at this zoom
  // (spreading it would fling triangles kilometres into the
  // sea); the hint counts the MARKER, not the trains it stands
  // for — a collapsed badge counts as one (James, 12 Dec 2026:
  // the counter must equal the triangles actually drawn).
  // The graduated cap still shows in the badge's own number.
  map.setZoom(6);
  await sleep(1200);
  const z6Count = trainMarkers(d).length;
  const z6Net = (w._networkTrains || []).length;
  const clusterCount = (n) => [...d.querySelectorAll('[data-cluster]')]
    .reduce((s, el) => s + parseInt(el.dataset.cluster || '1', 10), 0);
  const z6Clustered = clusterCount();
  check('zoom 6 shows >=8 hub trains (markers + clustered)',
    z6Count - z6Net + Math.max(0, z6Clustered - 1) >= 8,
    'total=' + z6Count + ' network=' + z6Net + ' clustered=' + z6Clustered
    + ' baseZoom=' + baseZoom);
  check('zoom 6 hub cluster drawn as one "+n" marker',
    d.querySelectorAll('[data-cluster]').length >= 1,
    'clusters=' + d.querySelectorAll('[data-cluster]').length);
  check('zoom 6 includes >=2 non-hub network trains', z6Net >= 2,
    'network=' + JSON.stringify((w._networkTrains || []).map(t => t.label)));
  check('zoom 6 excludes hub-origin network train',
    !(w._networkTrains || []).some(t => t.origin === 'Roma Termini'));
  const hint6 = (d.getElementById('lodHint') || {textContent: ''})
    .textContent;
  const shown6 = parseInt((hint6.match(/(\d+) of \d+ trains drawn/) || [])[1] || '0', 10);
  check('zoom 6 hint counts markers drawn',
    shown6 === z6Count && / of 21/.test(hint6),
    'hint=' + hint6 + ' markers=' + z6Count);
  const gap6 = minGap(markerPts(d, w));
  check('zoom 6 markers not stacked on top of each other', gap6 >= 10,
    'minGap=' + gap6);
  // Zoom out to 5: the graduated cap drops (8 -> 6 hub trains),
  // which now shows in the cluster badge's number, not the hint
  // — the hint counts markers drawn, and the marker count stays
  // flat (one cluster + network) across 5 and 6.
  map.setZoom(5);
  await sleep(1200);
  const hint5 = (d.getElementById('lodHint') || {textContent: ''})
    .textContent;
  const shown5 = parseInt((hint5.match(/(\d+) of \d+ trains drawn/) || [])[1] || '0', 10);
  const markers5 = trainMarkers(d).length;
  const z5Net = (w._networkTrains || []).length;
  const z5Clustered = clusterCount();
  const z5Badges = d.querySelectorAll('[data-cluster]').length;
  // Trains represented at zoom 5: cluster members + individual
  // hub markers (network markers excluded).
  const represented5 = z5Clustered + (markers5 - z5Badges - z5Net);
  check('zoom 5 hint counts markers drawn', shown5 === markers5,
    'hint=' + hint5 + ' markers=' + markers5);
  check('zoom 5 cluster stands for fewer trains than zoom 6',
    z5Clustered < z6Clustered,
    'z5cluster=' + z5Clustered + ' z6cluster=' + z6Clustered);
  check('zoom 5 still represents >=6 trains', represented5 >= 6,
    'represented=' + represented5 + ' z5=' + hint5);
  const gap5 = minGap(markerPts(d, w));
  check('zoom 5 markers not stacked on top of each other', gap5 >= 10,
    'minGap=' + gap5);
  dom.window.close();
  summary('harness-zoom-density');
})();
