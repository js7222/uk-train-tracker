// Roma hub-label collision + zoomed-out hint (12 Dec 2026).
// (a) Train markers just north of Roma Termini must not sit
// under the permanent "Roma Termini" hub label at zoom 6: they
// are slid ALONG their own route line, out of the label box,
// and stay within 50px of their true position (label-box
// trains, whose true spot is under the label, may slide up
// to ~100px along the line). A collapsed "+n" cluster at the
// hub itself is slid along its first member's line the same
// way — it may end up above the hub dot, not below it, as
// long as it is clear of the label and on its line. (b) The "Showing X of Y" hint must not say
// "zoom in for more" when zoomed out — zooming in switches
// the network overlay off, so it shows FEWER trains, not
// more. Zoomed out it says "zoom in for more detail", zoomed
// in it says "zoom in for more" — and zooming back in
// refreshes the counts instead of leaving the zoomed-out
// numbers stale. (c) A first station render must not re-fit
// over a zoom the user already chose: zooming to 6 before
// the lines first render keeps the map at 6.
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
  'Bologna C.le': [HUB, S('Firenze S.M.N.', 'S06421', 43.776, 11.248),
    S('Bologna C.le', 'S05043', 44.505, 11.343)],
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
// Network trains, placed clear of the hub trains: IC 542 and
// FR 9520 are drawn (2), the hub-origin IC 999 is excluded.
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
     lat: 44.4, lon: 11.8, progress: 0.4, estimated: true,
     category_bonus: 18},
    {label: 'IC 999', service_id: 'IT:S08409:999:1', operator: 'Trenitalia',
     origin: 'Roma Termini', country: 'it', destination: 'Frosinone',
     from_lat: 41.901, from_lon: 12.501, to_lat: 41.641, to_lon: 13.326,
     lat: 41.8, lon: 12.9, progress: 0.4, estimated: true,
     category_bonus: 10},
  ]};
// Label-box trains sit ~27km north of the hub: ~15px up at
// zoom 6, inside the hub label box (hubY-34..hubY-4), spread
// ~27px apart across its width so they draw individually.
const LABEL_BOX = [[42.141, 11.701], [42.141, 12.501], [42.141, 13.301]];
function buildFixture(specs) {
  const services = [];
  const routeById = {};
  const truePos = {};
  specs.forEach((spec, i) => {
    const num = 9100 + i;
    const id = 'IT:S08409:' + num + ':1796511600000';
    const stops = ROUTES[spec.dest];
    services.push({service_id: id, uid: spec.label, destination: spec.dest,
      origin: HUB.name, scheduled: spec.sched, expected: spec.sched,
      delay_minutes: 0, platform: '5', operator: 'Trenitalia',
      status: 'On time'});
    const stations = stops.map((s, k) => ({...s,
      scheduled: hhmm(nowS + k * 1800), expected: hhmm(nowS + k * 1800),
      scheduled_ts: nowS + k * 1800, expected_ts: nowS + k * 1800,
      delay_minutes: 0, passed: k === 0, is_next: k === 1, platform: '5',
      mapped: true}));
    routeById[id] = {service_id: id, uid: spec.label, country: 'it',
      origin: HUB.name, destination: spec.dest, operator: 'Trenitalia',
      status: 'running', delay_minutes: 0, stations,
      polyline: stops.map(s => [s.lat, s.lon]),
      position: {lat: spec.pos[0], lon: spec.pos[1],
        progress: spec.progress || 0.5, source: 'live'},
      next_stop: stations[1]};
    truePos[id] = spec.pos;
  });
  NETWORK.trains.forEach(t => { truePos[t.service_id] = [t.lat, t.lon]; });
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
  return {fetchStub, truePos};
}
function trainMarkers(d) {
  return [...d.querySelectorAll('[data-marker="train"]')];
}
function hintText(d) {
  return (d.getElementById('lodHint') || {textContent: ''}).textContent;
}
async function waitFor(fn, t) {
  const t0 = Date.now();
  while (Date.now() - t0 < (t || 10000)) {
    try { if (fn()) return true; } catch (e) { /* retry */ }
    await sleep(50);
  }
  return false;
}
// Train markers via the live Leaflet map: {serviceId, cluster,
// pt} with pt the marker's container point. Markers are both
// direct map layers AND layer-group members, so dedupe by
// layer object; station markers are filtered out by the
// data-marker="train" in their icon.
function mapTrainMarkers(w) {
  const map = w.ensureTrackMap();
  const out = [];
  const seen = new Set();
  const walk = layer => {
    if (layer && layer.getLatLng && layer.options && layer.options.icon
        && !seen.has(layer)) {
      seen.add(layer);
      const el = layer.getElement && layer.getElement();
      if (el && el.querySelector('[data-marker="train"]')) {
        const pt = map.latLngToContainerPoint(layer.getLatLng());
        const clusterEl = el.querySelector('[data-cluster]');
        out.push({serviceId: el.dataset ? el.dataset.serviceId : null,
          cluster: !!clusterEl,
          clusterCount: clusterEl
            ? parseInt(clusterEl.dataset.cluster || '1', 10) : 1,
          pt: [pt.x, pt.y]});
      }
    }
    if (layer && layer.eachLayer) layer.eachLayer(walk);
  };
  map.eachLayer(walk);
  return out;
}
function clearOfBox(pt, box, r) {
  return pt[0] + r < box.left || pt[0] - r > box.right
    || pt[1] + r < box.top || pt[1] - r > box.bottom;
}
function dist(a, b) { return Math.hypot(a[0] - b[0], a[1] - b[1]); }
function serviceIdFor(specs, i) {
  return 'IT:S08409:' + (9100 + i) + ':1796511600000';
}

async function scenarioA() {
  // 10 board trains, cap 8: the per-corridor reserve takes the
  // 6 far trains (Venezia's only train is its label-box one),
  // the fill takes the other 2 label-box trains; the 2
  // hub-coincident R trains are hidden by the cap. The
  // Fiumicino corridor widens the fit bounds so the fit zoom
  // is 10 (like live Roma), giving cap 8 at zoom 6.
  const specs = [
    {dest: 'Milano Centrale', label: 'FR 9100', pos: [43.2, 11.6],
     sched: '15:30'},
    {dest: 'Milano Centrale', label: 'FR 9101', pos: LABEL_BOX[0],
     sched: '13:05', progress: 0.2},
    {dest: 'Bologna C.le', label: 'FR 9102', pos: [44.0, 11.3],
     sched: '15:30'},
    {dest: 'Bologna C.le', label: 'FR 9103', pos: LABEL_BOX[1],
     sched: '13:05', progress: 0.2},
    {dest: 'Venezia S.lucia', label: 'FR 9104', pos: LABEL_BOX[2],
     sched: '13:05', progress: 0.2},
    {dest: 'Napoli Centrale', label: 'FR 9105', pos: [41.2, 13.8],
     sched: '15:30'},
    {dest: 'Napoli Centrale', label: 'R 9106', pos: [HUB.lat, HUB.lon],
     sched: '14:00', progress: 0},
    {dest: 'Ancona', label: 'FR 9107', pos: [42.9, 13.0],
     sched: '15:30'},
    {dest: 'Ancona', label: 'R 9108', pos: [HUB.lat, HUB.lon],
     sched: '14:00', progress: 0},
    {dest: 'Fiumicino Aeroporto', label: 'FR 9109',
     pos: [41.794, 12.251], sched: '15:30'},
  ];
  const {fetchStub, truePos} = buildFixture(specs);
  const dom = loadPage({fetch: fetchStub, width: 800,
    hash: '#pane=track&mode=station&country=it&station=S08409'
      + '&stationName=Roma%20Termini&view=map'});
  const w = dom.window, d = w.document;
  await waitFor(() => w.ensureTrackMap && trainMarkers(d).length >= 8,
    15000);
  const map = w.ensureTrackMap();
  const baseZoom = map.getZoom();
  // The initial fit ran (the user had not zoomed yet): fit
  // zoom 10, not the placeholder's 9. A skipped fit would
  // leave the map at 9.
  check('A initial fit ran (user had not zoomed yet)',
    baseZoom >= 9.75 && baseZoom <= 10.5, 'baseZoom=' + baseZoom);
  // Fit zoom: 8 of 10 drawn, hint promises zooming in.
  await waitFor(
    () => /Showing 8 of 10 trains — zoom in for more\./.test(hintText(d)),
    15000);
  check('A fit hint says zoom in for more',
    /Showing 8 of 10 trains — zoom in for more\./.test(hintText(d)),
    'hint=' + hintText(d));
  check('A fit zoom is not zoomed-out', w.mapIsZoomedOut() === false,
    'zoom=' + baseZoom);
  // Zoom out to 6: 8 hub + 2 network of 10 + 3.
  map.setZoom(6);
  await waitFor(
    () => /Showing 10 of 13 trains/.test(hintText(d)), 15000);
  check('A zoom 6 hint counts hub + network trains',
    /Showing 10 of 13 trains/.test(hintText(d)), 'hint=' + hintText(d));
  check('A zoom 6 hint never says zoom in for more',
    !/zoom in for more\./.test(hintText(d)), 'hint=' + hintText(d));
  check('A zoom 6 hint says zoom in for more detail',
    /zoom in for more detail\./.test(hintText(d)), 'hint=' + hintText(d));
  check('A zoom 6 is zoomed-out', w.mapIsZoomedOut() === true,
    'zoom=' + map.getZoom());
  // Hub label is present and readable.
  const labelEl = d.querySelector('.lod-hub-label');
  check('A hub label still reads Roma Termini',
    !!labelEl && labelEl.textContent.trim() === 'Roma Termini',
    'label=' + (labelEl && labelEl.textContent));
  const box = w.hubLabelBoxPx();
  check('A hub label box is computed', !!box, 'box=' + JSON.stringify(box));
  const markers = mapTrainMarkers(w);
  const labelBoxIds = specs.filter(s => LABEL_BOX.some(p =>
      p[0] === s.pos[0] && p[1] === s.pos[1]))
    .map(s => serviceIdFor(specs, specs.indexOf(s)));
  const labelMarkers = markers.filter(m =>
    m.serviceId && labelBoxIds.includes(m.serviceId));
  check('A all 3 label-box trains are drawn at zoom 6',
    labelMarkers.length === 3,
    'drawn=' + JSON.stringify(markers.map(m => m.serviceId)));
  markers.forEach(m => {
    check('A marker ' + (m.serviceId || '?') + ' clear of hub label',
      clearOfBox(m.pt, box, 12),
      'pt=' + JSON.stringify(m.pt) + ' box=' + JSON.stringify(box));
    if (m.serviceId && truePos[m.serviceId]) {
      const tp = map.latLngToContainerPoint(truePos[m.serviceId]);
      // A label-box train's true spot is UNDER the hub label,
      // so it must slide further along its line to clear the
      // box (9104 slid 69px, 12 Dec 2026); other trains stay
      // within 50px.
      const tol = labelBoxIds.includes(m.serviceId) ? 100 : 50;
      check('A marker ' + m.serviceId + ' within ' + tol
        + 'px of true spot',
        dist(m.pt, [tp.x, tp.y]) <= tol,
        'pt=' + JSON.stringify(m.pt) + ' true=[' + tp.x + ',' + tp.y + ']');
    }
  });
  labelMarkers.forEach(m => {
    check('A label-box train ' + m.serviceId + ' is a single marker',
      !m.cluster, 'cluster=' + m.cluster);
  });
  // Zoom back in: counts refresh to hub-only, wording flips back.
  map.setZoom(baseZoom);
  await waitFor(
    () => /Showing 8 of 10 trains — zoom in for more\./.test(hintText(d)),
    15000);
  check('A zooming back in refreshes hint to hub-only counts',
    /Showing 8 of 10 trains — zoom in for more\./.test(hintText(d)),
    'hint=' + hintText(d));
  dom.window.close();
}

async function scenarioB() {
  // 6 board trains, cap 6 at zoom 6: 4 far trains plus 2
  // coincident at the hub, which collapse into one "+2"
  // cluster at zoom 6. No Fiumicino corridor here: the fit
  // zoom is 11 and the cap is 6, which is exactly the count.
  const specs = [
    {dest: 'Milano Centrale', label: 'FR 9200', pos: [43.2, 11.6],
     sched: '15:30'},
    {dest: 'Bologna C.le', label: 'FR 9201', pos: [44.0, 11.3],
     sched: '15:30'},
    {dest: 'Napoli Centrale', label: 'FR 9202', pos: [41.2, 13.8],
     sched: '15:30'},
    {dest: 'Ancona', label: 'FR 9203', pos: [42.9, 13.0],
     sched: '15:30'},
    {dest: 'Ancona', label: 'R 9204', pos: [HUB.lat, HUB.lon],
     sched: '14:00', progress: 0},
    {dest: 'Ancona', label: 'R 9205', pos: [HUB.lat, HUB.lon],
     sched: '14:00', progress: 0},
  ];
  const {fetchStub} = buildFixture(specs);
  const dom = loadPage({fetch: fetchStub, width: 800,
    hash: '#pane=track&mode=station&country=it&station=S08409'
      + '&stationName=Roma%20Termini&view=map'});
  const w = dom.window, d = w.document;
  await waitFor(() => w.ensureTrackMap && trainMarkers(d).length >= 6,
    15000);
  const map = w.ensureTrackMap();
  map.setZoom(6);
  await waitFor(
    () => /Showing 7 of 9 trains/.test(hintText(d)), 15000);
  // The "+2" cluster badge counts as ONE marker (James,
  // 12 Dec 2026: the counter equals the triangles drawn):
  // 5 hub markers (4 singles + 1 cluster) + 2 network = 7
  // of 9, not 8 of 9.
  check('B zoom 6 hint counts cluster as one marker',
    /Showing 7 of 9 trains/.test(hintText(d)), 'hint=' + hintText(d));
  check('B zoom 6 hint says more detail, not more',
    /zoom in for more detail\./.test(hintText(d))
      && !/zoom in for more\./.test(hintText(d)),
    'hint=' + hintText(d));
  const box = w.hubLabelBoxPx();
  check('B hub label box is computed', !!box,
    'box=' + JSON.stringify(box));
  const markers = mapTrainMarkers(w);
  const clusters = markers.filter(m => m.cluster);
  check('B one "+n" cluster marker at zoom 6', clusters.length === 1,
    'clusters=' + JSON.stringify(clusters.map(c => c.clusterCount)));
  check('B cluster stands for 2 trains',
    clusters.length === 1 && clusters[0].clusterCount === 2,
    'count=' + (clusters[0] && clusters[0].clusterCount));
  if (clusters.length === 1 && box) {
    check('B cluster clear of hub label',
      clearOfBox(clusters[0].pt, box, 12),
      'pt=' + JSON.stringify(clusters[0].pt)
        + ' box=' + JSON.stringify(box));
    // The along-line label clear may slide the cluster either
    // way along its line (here above the hub dot, not below
    // it): what matters is that it stays ON the first
    // member's route line and near the hub.
    const clusterOffLineKm = w.eval(`(() => {
      const entry = trackMapTrainMarkers.find(m => m.clusterCount);
      if (!entry || !entry.latLng) return null;
      const pts = routeDrawnPoints(entry.route,
        entry.route.country);
      if (!pts) return null;
      const near = nearestPointOnPolyline(entry.latLng[0],
        entry.latLng[1], pts);
      return segKm(entry.latLng, near);
    })()`);
    check('B cluster sits on its route line',
      clusterOffLineKm != null && clusterOffLineKm <= 0.5,
      'offLineKm=' + clusterOffLineKm);
    const hubPt = map.latLngToContainerPoint([HUB.lat, HUB.lon]);
    check('B cluster within 50px of the hub',
      dist(clusters[0].pt, [hubPt.x, hubPt.y]) <= 50,
      'pt=' + JSON.stringify(clusters[0].pt)
        + ' hub=[' + hubPt.x + ',' + hubPt.y + ']');
  }
  markers.filter(m => !m.cluster).forEach(m => {
    check('B marker ' + (m.serviceId || '?') + ' clear of hub label',
      clearOfBox(m.pt, box, 12),
      'pt=' + JSON.stringify(m.pt) + ' box=' + JSON.stringify(box));
  });
  dom.window.close();
}

(async () => {
  await scenarioA();
  await scenarioB();
  summary('harness-roma-hub-label-hint');
})();
