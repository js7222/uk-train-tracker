// Roma station MAP east corridor (James screenshots 17:37
// 6 Dec 2026): no stations east of Roma, lines too straight
// and doubled up (parallel Roma-Ladispoli, Roma-Latina
// chord), Ancona/Pescara dots disconnected with no east
// line. Geography, corrected 22:02 UK: Ancona trains run
// NORTH via Orte/Terni/Foligno (4160's routed stops) —
// the east line is a separate Roma->Pescara service via
// Tivoli/Avezzano/Sulmona. East dots must be in the dataset,
// station-map edges corridor-expand through intermediate
// stops, and shared segments draw ONCE (traffic width),
// never as parallel doubles (spine + routed).
const {loadPage, check, summary, sleep} = require('./helper');
const HUB = {name: 'Roma Termini', code: 'S08409',
  lat: 41.901, lon: 12.501};
const S = (name, lat, lon) => ({name: name, code: '',
  country: 'it', lat: lat, lon: lon, mapped: lat != null});
const ROUTES = {
  // 4196 Roma -> Ancona NORTH via Orte/Terni/Foligno
  // (real 4160 routed stops, 6 Dec 2026) — NOT east.
  'ANCONA': [HUB, S('Roma Tiburtina', 41.91119, 12.53156),
    S('Orte', 42.43758, 12.40891),
    S('Nera Montoro', 42.49793, 12.47656),
    S('Narni Amelia', 42.53139, 12.51975),
    S('Terni', 42.57059, 12.65125),
    S('Spoleto', 42.74809, 12.73641),
    S('Foligno', 42.95430, 12.71114),
    S('Gualdo Tadino', 43.23350, 12.76720),
    S('Fossato di Vico Gubbio', 43.28388, 12.75725),
    S('Fabriano', 43.34549, 12.90535),
    S('Castelplanio Cupramontana', 43.48143, 13.08476),
    S('Jesi', 43.52040, 13.25185),
    S('Falconara Marittima', 43.63041, 13.39753),
    S('Ancona', 43.606, 13.497)],
  // Separate Roma -> Pescara service, EAST via Tivoli/
  // Avezzano/Sulmona — this is what draws the east line.
  'PESCARA CENTRALE': [HUB,
    S('Roma Tiburtina', 41.91119, 12.53156),
    S('Tor Sapienza', null, null), S('Lunghezza', null, null),
    S('Bagni di Tivoli', null, null), S('Tivoli', 41.96188, 12.80507),
    S('Carsoli', 42.09563, 13.08025),
    S('Tagliacozzo', 42.07064, 13.25569),
    S('Avezzano', 42.03954, 13.42646),
    S('Celano Ovindoli', 42.07703, 13.54342),
    S('Sulmona', 42.06098, 13.90732),
    S('Pratola Peligna', 42.10239, 13.87639),
    S('Popoli Vittorito', 42.17238, 13.82611),
    S('Bussi', 42.19413, 13.84905),
    S('Torre de Passeri', 42.24401, 13.93752),
    S('Scafa San Valentino', 42.26733, 13.99846),
    S('Manoppello', 42.30587, 14.06112),
    S('Chieti', 42.35688, 14.13812),
    S('Pescara Centrale', 42.46862, 14.20396)],
  'LATINA': [HUB, S('Roma Ostiense', 41.87199, 12.48625),
    S('Torricola', 41.80927, 12.55783),
    S('Pomezia Santa Palomba', 41.70628, 12.57347),
    S('Aprilia', 41.59231, 12.63919),
    S('Campoleone', 41.64240, 12.64828),
    S('Cisterna di Latina', 41.58652, 12.82756),
    S('Latina', 41.53821, 12.94631)],
  'LADISPOLI-CERVETERI': [HUB,
    S('Roma San Pietro', 41.89605, 12.45445),
    S('Roma Aurelia', 41.88304, 12.39419),
    S('Maccarese Fregene', 41.87902, 12.23743),
    S('Ladispoli Cerveteri', 41.951, 12.074)],
  'TIVOLI': [HUB, S('Roma Tiburtina', 41.91119, 12.53156),
    S('Tor Sapienza', 41.90590, 12.58792),
    S('Ponte di Nona', 41.91881, 12.65436),
    S('Guidonia Montecelio', 41.97792, 12.72177),
    S('Tivoli', 41.96188, 12.80507)],
  'MILANO CENTRALE': [HUB, S('Orte', 42.43758, 12.40891),
    S('Firenze S.M.N.', 43.776, 11.248),
    S('Bologna Centrale', 44.506, 11.342),
    S('Milano Centrale', 45.486, 9.205)],
};
const COUNTS = {'ANCONA': 2, 'PESCARA CENTRALE': 2,
  'LATINA': 3, 'LADISPOLI-CERVETERI': 3, 'TIVOLI': 2,
  'MILANO CENTRALE': 3};
let uid = 4196;
const services = [];
const routeById = {};
Object.entries(COUNTS).forEach(([dest, count]) => {
  for (let j = 0; j < count; j++) {
    const num = uid++;
    const id = 'IT:S08409:' + num + ':1796511600000';
    services.push({service_id: id, uid: String(num),
      destination: dest, origin: 'ROMA Termini',
      scheduled: '18:5' + j, expected: '18:5' + j,
      delay_minutes: 0, platform: '5', operator: 'Trenitalia',
      status: 'On time'});
    const stops = ROUTES[dest].map((s, k) => ({...s,
      scheduled: '19:0' + (k % 10), expected: '19:0' + (k % 10),
      scheduled_ts: 1796570000 + k * 600,
      expected_ts: 1796570000 + k * 600,
      delay_minutes: 0, passed: k === 0, is_next: k === 1,
      platform: '5'}));
    routeById[id] = {service_id: id, uid: String(num),
      country: 'it', origin: 'ROMA Termini', destination: dest,
      operator: 'Trenitalia', status: 'running',
      delay_minutes: 0, stations: stops,
      position: {lat: HUB.lat, lon: HUB.lon, progress: 0.05}};
  }
});
const board = {station: 'ROMA Termini', country: 'it',
  services: services};
const dot = (name, lat, lon, imp) => ({name: name, country: 'it',
  lat: lat, lon: lon, code: '', tier: imp <= 2 ? 1 : 3,
  imp: imp});
const DOTS = [
  dot('Tivoli', 41.96188, 12.80507, 2),
  dot('Guidonia Montecelio', 41.97792, 12.72177, 3),
  dot('Tor Sapienza', 41.90590, 12.58792, 4),
  dot('Ponte di Nona', 41.91881, 12.65436, 4),
  dot('Carsoli', 42.09563, 13.08025, 3),
  dot('Tagliacozzo', 42.07064, 13.25569, 3),
  dot('Avezzano', 42.03954, 13.42646, 2),
  dot('Sulmona', 42.06098, 13.90732, 2),
  dot('Chieti', 42.35688, 14.13812, 3),
  dot('Pescara Centrale', 42.46862, 14.20396, 2),
  dot('Ancona', 43.606, 13.497, 1),
  dot('Latina', 41.53821, 12.94631, 2),
  dot('Aprilia', 41.59231, 12.63919, 3),
  dot('Campoleone', 41.64240, 12.64828, 4),
  dot('Cisterna di Latina', 41.58652, 12.82756, 3),
  dot('Pomezia Santa Palomba', 41.70628, 12.57347, 4),
  dot('Torricola', 41.80927, 12.55783, 4),
  dot('Ciampino', 41.80425, 12.59951, 3),
  dot('Ladispoli Cerveteri', 41.951, 12.074, 3),
  dot('Maccarese Fregene', 41.87902, 12.23743, 4),
  dot('Roma Aurelia', 41.88304, 12.39419, 4),
  dot('Roma San Pietro', 41.89605, 12.45445, 3),
  dot('Roma Tiburtina', 41.91119, 12.53156, 2),
  dot('Orte', 42.43758, 12.40891, 3),
  dot('Terni', 42.57059, 12.65125, 3),
  dot('Spoleto', 42.74809, 12.73641, 3),
  dot('Foligno', 42.95430, 12.71114, 3),
  dot('Fabriano', 43.34549, 12.90535, 3),
  dot('Jesi', 43.52040, 13.25185, 3),
];
function fetchStub(url) {
  const u = String(url);
  const json = o => Promise.resolve({ok: true, status: 200,
    json: async () => JSON.parse(JSON.stringify(o)),
    text: async () => '{}'});
  if (u.includes('/api/europe/departures')) return json(board);
  if (u.includes('/api/europe/arrivals')) return json(board);
  if (u.includes('/api/station-routes')) {
    const ids = decodeURIComponent(
      u.split('ids=')[1].split('&')[0]).split(',');
    const routes = {};
    ids.forEach(id => {
      if (routeById[id]) routes[id] = routeById[id];
    });
    return json({routes: routes});
  }
  if (u.includes('station-dots')) return json({stations: DOTS});
  if (u.includes('/api/status')) return json({source: 'demo'});
  return json({});
}
(async () => {
  const dom = loadPage({fetch: fetchStub, width: 390,
    hash: '#pane=track&mode=station&country=it&station=S08409'
      + '&stationName=Roma%20Termini&view=map'});
  const w = dom.window;
  await sleep(4500);
  const info = w.eval(`(() => {
    const lines = [];
    trackLayerGroup.eachLayer(l => {
      if (l.getLatLngs) {
        const pts = l.getLatLngs().flat(Infinity)
          .filter(p => p && typeof p.lat === 'number')
          .map(p => [p.lat, p.lng]);
        if (pts.length >= 2) lines.push(pts);
      }
    });
    const dots = (stationDotsData || []).map(d => d.name);
    const g = stationGraphForTier(2).graph;
    const viaNames = g.edges.flatMap(e =>
      (e.via || []).map(v => v.name));
    const nodeNames = g.nodes.map(n => n.name);
    return {lines: lines, dots: dots, viaNames: viaNames,
      nodeNames: nodeNames,
      zoom: trackMap ? trackMap.getZoom() : null};
  })()`);
  const allPts = info.lines.flat();
  const near = (lat, lon) => allPts.some(p =>
    Math.abs(p[0] - lat) < 0.03 && Math.abs(p[1] - lon) < 0.03);
  check('east dots in dataset (Tivoli/Guidonia/Tor Sapienza)',
    ['Tivoli', 'Guidonia Montecelio', 'Tor Sapienza']
      .every(n => info.dots.includes(n)),
    info.dots.join(','));
  // Drawn east line reaches Tivoli and heads east past
  // Carsoli to the viewport clip; the graph edge itself
  // threads Avezzano/Sulmona/Pescara (via stops of the
  // Pescara service), so zooming out reveals the whole
  // east corridor to Pescara — NOT to Ancona.
  const eastNames = info.viaNames.concat(info.nodeNames);
  check('east line via Tivoli/Avezzano/Sulmona/Pescara',
    near(41.96188, 12.80507)
      && Math.max(...allPts.map(p => p[1])) > 13.0
      && ['Avezzano', 'Sulmona', 'Pescara Centrale']
        .every(n => eastNames.includes(n)),
    'pts=' + allPts.length + ' zoom=' + info.zoom
      + ' via=' + eastNames.join(','));
  // Drawn line passes Orte and Terni; Foligno is carried
  // as a graph via (node pruning at this tier can drop it
  // from the drawn polyline, so assert it in via/nodes).
  check('Ancona line north via Orte/Terni/Foligno, not east',
    near(42.43758, 12.40891) && near(42.57059, 12.65125)
      && ['Orte', 'Terni', 'Foligno']
        .every(n => eastNames.includes(n)),
    'via=' + eastNames.join(','));
  check('Latina line via Torricola/Pomezia/Aprilia',
    near(41.80927, 12.55783) && near(41.70628, 12.57347)
      && near(41.59231, 12.63919),
    'pts=' + allPts.length);
  // No duplicate segment geometry: same rounded endpoint pair
  // drawn twice = parallel double.
  const segKeys = new Map();
  let dupes = 0;
  info.lines.forEach(pts => {
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1].map(v => v.toFixed(3)).join(',');
      const b = pts[i].map(v => v.toFixed(3)).join(',');
      const k = a < b ? a + '|' + b : b + '|' + a;
      if (segKeys.has(k)) dupes++;
      segKeys.set(k, (segKeys.get(k) || 0) + 1);
    }
  });
  check('no duplicate segment geometry', dupes === 0,
    'dupes=' + dupes + ' segs=' + segKeys.size);
  const segKm = (a, b) => Math.hypot((b[0] - a[0]) * 110.57,
    (b[1] - a[1]) * 111.32 * Math.cos(a[0] * Math.PI / 180));
  let maxSeg = 0;
  info.lines.forEach(pts => {
    for (let i = 1; i < pts.length; i++) {
      maxSeg = Math.max(maxSeg, segKm(pts[i - 1], pts[i]));
    }
  });
  check('max drawn segment bounded (<70km)', maxSeg < 70,
    'maxSeg=' + maxSeg.toFixed(1) + 'km');
  // Traffic-ranked corridors with sector reserves: busy
  // locals west/south must not crowd out the Ancona
  // corridor (north, via Orte/Terni/Foligno), even at a
  // 6-line cap.
  const corridorCheck = w.eval(`(() => {
    const hubPt = [41.901, 12.501];
    const groups = [
      {dest: 'Ladispoli', count: 9, tph: 6, destPt: [41.951, 12.074]},
      {dest: 'Civitavecchia', count: 8, tph: 5, destPt: [42.093, 11.795]},
      {dest: 'Latina', count: 8, tph: 5, destPt: [41.538, 12.946]},
      {dest: 'Napoli', count: 7, tph: 4, destPt: [40.853, 14.272]},
      {dest: 'Milano', count: 7, tph: 4, destPt: [45.486, 9.205]},
      {dest: 'Firenze', count: 6, tph: 4, destPt: [43.776, 11.248]},
      {dest: 'Fiumicino', count: 6, tph: 5, destPt: [41.794, 12.251]},
      {dest: 'Albano', count: 5, tph: 3, destPt: [41.726, 12.658]},
      {dest: 'Ancona', count: 1, tph: 0.5, destPt: [43.606, 13.497]},
      {dest: 'Tivoli', count: 4, tph: 3, destPt: [41.962, 12.805]},
    ];
    return selectCorridorGroups(groups, hubPt, 8)
      .map(g => g.dest);
  })()`);
  check('Ancona corridor kept at 8-line cap',
    corridorCheck.includes('Ancona'),
    corridorCheck.join(','));
  // Distributed sampling: trains spread along corridors,
  // not clustered at the hub.
  const spreadCheck = w.eval(`(() => {
    const hubPt = [41.901, 12.501];
    const mk = (uid, dest, lat, lon) => ({
      label: uid, traffic: 3, soonMins: 5,
      service: {uid: uid, operator: 'Trenitalia'},
      route: {service_id: 'IT:X:' + uid + ':1', uid: uid,
        destination: dest, origin: 'Roma Termini',
        operator: 'Trenitalia', stations: [],
        position: {lat: lat, lon: lon, source: 'live',
          progress: 0.5}}});
    const trains = [];
    // Many hub-clustered Ladispoli locals (relevance bait).
    for (let i = 0; i < 10; i++) {
      trains.push(mk('L' + i, 'Ladispoli', 41.90, 12.49));
    }
    trains.push(mk('4196', 'Ancona', 42.95, 12.71));
    trains.push(mk('P1', 'Pescara Centrale', 42.04, 13.43));
    trains.push(mk('A2', 'Ancona', 42.57, 12.65));
    trains.push(mk('N1', 'Napoli', 41.20, 13.60));
    trains.push(mk('M1', 'Milano', 42.44, 12.41));
    trains.push(mk('S1', 'Latina', 41.59, 12.64));
    const picked = selectStationTrainsDistributed(
      trains, 8, hubPt);
    return picked.map(t => ({
      uid: t.label, dest: t.route.destination,
      dist: segKm(hubPt,
        [t.route.position.lat, t.route.position.lon])}));
  })()`);
  const farCorridors = new Set(spreadCheck
    .filter(t => t.dist > 20).map(t => t.dest));
  check('trains spread >20km on multiple corridors',
    farCorridors.size >= 3
      && spreadCheck.some(t => t.uid === '4196'),
    JSON.stringify(spreadCheck));
  dom.window.close(); summary('roma-east');
})().catch(e => { console.error(e); process.exitCode = 1; });
