// Roma Termini station MAP, REAL live payloads captured
// 6 Dec 2026 ~20:03 UK (21:03 Rome) from
// uk-train-tracker.onrender.com as the page fetches them:
// departures+arrivals rows=30, station-routes chunks of 3,
// station-dots (subset within 2.2deg of Roma). Board has
// 4160 Ancona (routed north via Orte/Terni/Foligno in
// reality) and NO Tivoli/Pescara service in the 30-row
// window, yet James (18:06 UK) saw no east line, no east
// stations, doubled lines south. Geography, corrected
// 22:02 UK: Ancona trains run NORTH via Orte/Terni/
// Foligno — the east line (Tivoli/Avezzano/Sulmona/
// Pescara) is a SEPARATE Roma->Pescara service, so with
// no Pescara/Tivoli service on the board the east spine
// must be ABSENT (its earlier presence was wrong
// geography, triggered by Ancona alone), while the north
// Ancona line must be present. East dots still render:
// dots are stations, not a line.
const {loadPage, check, summary, sleep} = require('./helper');
const FIX = require('./fixtures/roma-live.json');
function fetchStub(url) {
  const u = String(url);
  const json = o => Promise.resolve({ok: true, status: 200,
    json: async () => JSON.parse(JSON.stringify(o)),
    text: async () => '{}'});
  if (u.includes('/api/europe/departures')) {
    return json(FIX.departures);
  }
  if (u.includes('/api/europe/arrivals')) {
    return json(FIX.arrivals);
  }
  if (u.includes('/api/station-routes')) {
    const ids = decodeURIComponent(
      u.split('ids=')[1].split('&')[0]).split(',');
    const routes = {};
    ids.forEach(id => {
      if (FIX.routes[id]) routes[id] = FIX.routes[id];
    });
    return json({routes: routes});
  }
  if (u.includes('station-dots')) {
    return json({stations: FIX.dots});
  }
  if (u.includes('/api/status')) return json({source: 'demo'});
  return json({});
}
(async () => {
  const dom = loadPage({fetch: fetchStub, width: 390,
    hash: '#pane=track&mode=station&country=it&station=S08409'
      + '&stationName=Roma%20Termini&view=map'});
  const w = dom.window;
  await sleep(6000);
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
    const dotPts = [];
    if (otherStationLayer) {
      otherStationLayer.eachLayer(l => {
        if (l.getLatLng) {
          const p = l.getLatLng();
          dotPts.push([p.lat, p.lng]);
        }
      });
    }
    const b = trackMap ? trackMap.getBounds() : null;
    const g = stationGraphForTier(2).graph;
    const viaNames = g.edges.flatMap(e =>
      (e.via || []).map(v => v.name));
    const nodeNames = g.nodes.map(n => n.name);
    return {lines: lines, dotPts: dotPts,
      viaNames: viaNames, nodeNames: nodeNames,
      zoom: trackMap ? trackMap.getZoom() : null,
      bounds: b ? [b.getSouth(), b.getWest(),
        b.getNorth(), b.getEast()] : null};
  })()`);
  const allPts = info.lines.flat();
  const nearIn = (pts, lat, lon, tol) => pts.some(p =>
    Math.abs(p[0] - lat) < (tol || 0.03)
    && Math.abs(p[1] - lon) < (tol || 0.03));
  console.log('  info zoom=' + info.zoom + ' bounds='
    + JSON.stringify(info.bounds) + ' lines='
    + info.lines.length + ' pts=' + allPts.length
    + ' dots=' + info.dotPts.length);
  // North Ancona line: routed 4160 threads Orte/Terni/
  // Foligno heading north — the drawn line must pass near
  // all three, and the graph must carry them as via/nodes.
  check('north Ancona line through Orte (42.438,12.409)',
    nearIn(allPts, 42.43758, 12.40891),
    'maxLat=' + Math.max(...allPts.map(p => p[0])));
  const northNames = info.viaNames.concat(info.nodeNames);
  const hasName = n => northNames.some(x =>
    String(x).toLowerCase() === n.toLowerCase());
  check('north line via Orte/Terni/Foligno',
    nearIn(allPts, 42.57059, 12.65125)
      && ['Orte', 'Terni', 'Foligno'].every(hasName),
    'via=' + northNames.join(',')
    + ' (Foligno is a graph via; node pruning can drop it'
    + ' from the drawn polyline, so it is asserted in via)');
  // East line must be ABSENT: no Pescara/Tivoli service is
  // on this board, so no drawn line may pass near Tivoli
  // and no graph edge may thread Avezzano/Sulmona/Pescara.
  check('no east line (Tivoli) without Pescara service',
    !nearIn(allPts, 41.96188, 12.80507),
    'maxLon=' + Math.max(...allPts.map(p => p[1])));
  check('no east via Avezzano/Sulmona/Pescara',
    !['Avezzano', 'Sulmona', 'Pescara Centrale']
      .some(n => northNames.includes(n)),
    'via=' + northNames.join(','));
  check('east dots rendered (Tivoli/Guidonia)',
    nearIn(info.dotPts, 41.96188, 12.80507)
      || nearIn(info.dotPts, 41.97792, 12.72177),
    'dots=' + info.dotPts.length);
  // No duplicate segment geometry anywhere (south doubles).
  const segKeys = new Map();
  let dupes = 0;
  const dupeList = [];
  info.lines.forEach(pts => {
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1].map(v => v.toFixed(3)).join(',');
      const b = pts[i].map(v => v.toFixed(3)).join(',');
      const k = a < b ? a + '|' + b : b + '|' + a;
      if (segKeys.has(k)) { dupes++; dupeList.push(k); }
      segKeys.set(k, (segKeys.get(k) || 0) + 1);
    }
  });
  check('no duplicate segment geometry', dupes === 0,
    'dupes=' + dupes + ' segs=' + segKeys.size + ' '
      + dupeList.slice(0, 5).join(' ; '));
  // Near-parallel doubles (James: doubled lines south):
  // segments from different lines, both endpoints within
  // ~1km, length >3km.
  const segs = [];
  info.lines.forEach((pts, li) => {
    for (let i = 1; i < pts.length; i++) {
      segs.push({li: li, a: pts[i - 1], b: pts[i]});
    }
  });
  const km = (a, b) => Math.hypot((b[0] - a[0]) * 110.57,
    (b[1] - a[1]) * 111.32 * Math.cos(a[0] * Math.PI / 180));
  let nearDupes = 0;
  const ndList = [];
  for (let i = 0; i < segs.length; i++) {
    for (let j = i + 1; j < segs.length; j++) {
      const s = segs[i], t = segs[j];
      if (s.li === t.li || km(s.a, s.b) < 3) continue;
      const d1 = Math.max(km(s.a, t.a), km(s.b, t.b));
      const d2 = Math.max(km(s.a, t.b), km(s.b, t.a));
      if (Math.min(d1, d2) < 1.0) {
        nearDupes++;
        ndList.push(JSON.stringify([s.a, s.b, t.a, t.b]));
      }
    }
  }
  check('no near-parallel doubled segments', nearDupes === 0,
    'nearDupes=' + nearDupes + ' ' + ndList.slice(0, 3).join(' ; '));
  dom.window.close(); summary('roma-live');
})().catch(e => { console.error(e); process.exitCode = 1; });
