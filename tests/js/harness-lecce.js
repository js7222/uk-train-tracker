const {loadPage, check, summary, sleep} = require('./helper');
// Lecce 14:16 screenshot: hub label displaced from hub dot,
// zigzag dark lines NW, triangles floating off lines, view
// cropped/zoomed by default. Terminus geography: everything
// runs NW (Brindisi/Bari/Roma/Milano) plus local SW branches.
const S = (name, code, lat, lon) => ({name, code, lat, lon});
const HUB = S('LECCE', 'S11145', 40.354, 18.169);
const NW = [HUB,
  S('Squinzano', 'S11140', 40.437, 18.045),
  S('Brindisi', 'S11100', 40.638, 17.942),
  S('Fasano', 'S11080', 40.835, 17.359),
  S('Monopoli', 'S11070', 40.955, 17.299),
  S('Bari Centrale', 'S11111', 41.117, 16.870)];
const ROUTES = {
  'Bari Centrale': NW,
  'ROMA Termini': NW.concat([
    S('Foggia', 'S11000', 41.463, 15.545),
    S('Benevento', 'S09250', 41.128, 14.782),
    S('Caserta', 'S09230', 41.068, 14.328),
    S('ROMA Termini', 'S08409', 41.901, 12.501)]),
  'Milano Centrale': NW.concat([
    S('Ancona', 'S07113', 43.616, 13.497),
    S('Bologna Centrale', 'S00402', 44.506, 11.343),
    S('Milano Centrale', 'S01700', 45.486, 9.204)]),
  'Taranto': [HUB,
    S('Squinzano', 'S11140', 40.437, 18.045),
    S('Francavilla Fontana', 'S11130', 40.530, 17.585),
    S('Taranto', 'S11120', 40.470, 17.240)],
  'Gallipoli': [HUB,
    S('Zollino', 'S11155', 40.290, 18.250),
    S('Gallipoli', 'S11165', 40.058, 17.988)],
  "Nardo' Centrale": [HUB,
    S('San Cesario', 'S11150', 40.310, 18.110),
    S("Nardo' Centrale", 'S11160', 40.180, 18.030)],
};
const dests = Object.keys(ROUTES);
const services = [], routeById = {};
const nowS = Math.floor(Date.now() / 1000);
dests.forEach((dest, di) => {
  for (let j = 0; j < 3; j++) {
    const num = 8800 + di * 10 + j;
    const id = 'IT:S11145:' + num + ':1796511600000';
    services.push({service_id: id, uid: String(num),
      destination: dest, origin: HUB.name,
      scheduled: '15:0' + j, expected: '15:0' + j,
      delay_minutes: 0, platform: '2', operator: 'Trenitalia',
      status: 'On time'});
    const stops = ROUTES[dest];
    routeById[id] = {service_id: id, uid: String(num), country: 'it',
      origin: HUB.name, destination: dest, operator: 'Trenitalia',
      status: 'running', delay_minutes: 0,
      stations: stops.map((s, k) => ({...s,
        scheduled: '15:0' + k, expected: '15:0' + k,
        scheduled_ts: nowS - 600 + k * 1200,
        expected_ts: nowS - 600 + k * 1200, passed: k === 0})),
      position: {lat: HUB.lat, lon: HUB.lon, progress: 0.1}};
  }
});
const board = {station: HUB.name, station_name: HUB.name,
  country: 'it', services};
async function fetchStub(url) {
  const u = String(url);
  const json = async v => ({ok: true, status: 200,
    json: async () => v, text: async () => JSON.stringify(v)});
  if (u.includes('/api/europe/departures')) { await sleep(30); return json(board); }
  if (u.includes('/api/europe/arrivals')) { await sleep(60); return json(board); }
  if (u.includes('/api/station-routes')) {
    await sleep(60);
    const ids = decodeURIComponent(
      u.split('ids=')[1].split('&')[0]).split(',');
    const routes = {};
    ids.forEach(id => { if (routeById[id]) routes[id] = routeById[id]; });
    return json({routes});
  }
  if (u.includes('station-dots')) return json({stations: []});
  if (u.includes('/api/status')) return json({ok: true});
  return json({});
}
(async () => {
  const dom = loadPage({fetch: fetchStub, width: 390,
    hash: '#pane=track&mode=station&country=it&station=S11145'
      + '&stationName=LECCE&view=line'});
  const w = dom.window, d = w.document;
  await sleep(2500);
  const inner = d.getElementById('trackLineInner');
  const W = parseFloat(inner.style.width) || 390;
  const H = parseFloat(inner.style.height) || 0;
  const nodes = {};
  inner.querySelectorAll('.station-graph-node').forEach(el => {
    nodes[el.dataset.name] = {x: parseFloat(el.style.left),
      y: parseFloat(el.style.top)};
  });
  const names = Object.keys(nodes);
  console.log('lecce nodes:', names.join(' | '), 'W', W, 'H', H,
    'transform', inner.style.transform);
  const hub = nodes['LECCE'];
  check('hub node present', !!hub, names.join(','));
  if (hub) {
    check('hub within middle band (not cropped edge)',
      hub.x > W * 0.2 && hub.x < W * 0.85
      && hub.y > 30 && hub.y < H - 30,
      JSON.stringify(hub) + ' W=' + W + ' H=' + H);
    // Hub label adjacent to hub dot.
    const lab = inner.querySelector('.station-graph-label-hub');
    check('hub label present', !!lab);
    if (lab) {
      const lx = parseFloat(lab.style.left);
      const ly = parseFloat(lab.style.top);
      const lw = parseFloat((lab.style.width || '60').replace('calc(', ''));
      const dist = Math.hypot(lx + lw / 2 - hub.x, ly + 8 - hub.y);
      console.log('hub label at', lx, ly, 'dist', dist);
      check('hub label adjacent to hub dot (<=70px)', dist <= 70,
        'dist=' + dist);
      check('hub label clamped in diagram',
        lx >= 0 && lx + lw <= W + 2 && ly >= 0 && ly <= H,
        lx + ',' + ly + ' w=' + lw);
    }
    // NW corridor monotonic: Lecce -> Brindisi -> Bari x and y
    // both decrease (no zigzag backtracking).
    if (nodes['Brindisi'] && nodes['Bari Centrale']) {
      check('NW corridor monotonic',
        nodes['Bari Centrale'].x < nodes['Brindisi'].x
        && nodes['Brindisi'].x < hub.x
        && nodes['Bari Centrale'].y < nodes['Brindisi'].y
        && nodes['Brindisi'].y < hub.y,
        JSON.stringify({hub, b: nodes['Brindisi'],
          bari: nodes['Bari Centrale']}));
    } else {
      check('NW corridor nodes present', false, names.join(','));
    }
  }
  // All labels clamped inside diagram width.
  let labelsClamped = true, labelCount = 0;
  inner.querySelectorAll('.station-graph-label').forEach(el => {
    labelCount++;
    const lx = parseFloat(el.style.left);
    const lw = parseFloat((el.style.width || '60').replace('calc(', ''));
    if (lx < -2 || lx + lw > W + 4) labelsClamped = false;
  });
  check('station labels clamped', labelsClamped && labelCount > 0,
    'labels=' + labelCount);
  // Triangles on route lines: distance to nearest edge segment.
  const segs = [];
  inner.querySelectorAll('.station-graph-edge').forEach(el => {
    const a = nodes[el.dataset.from], b = nodes[el.dataset.to];
    if (a && b) segs.push([a, b]);
  });
  const distSeg = (p, a, b) => {
    const dx = b.x - a.x, dy = b.y - a.y;
    const t = Math.max(0, Math.min(1,
      ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1)));
    return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
  };
  let triCount = 0, maxDist = 0;
  inner.querySelectorAll('.line-train').forEach(el => {
    triCount++;
    const p = {x: parseFloat(el.style.left),
      y: parseFloat(el.style.top)};
    if (segs.length) {
      maxDist = Math.max(maxDist,
        Math.min(...segs.map(([a, b]) => distSeg(p, a, b))));
    }
  });
  console.log('triangles', triCount, 'maxDistToLine', maxDist);
  check('triangles present', triCount > 0, String(triCount));
  // Overlap spread must keep triangles on/near their line.
  check('triangles on route lines (<=12px)', maxDist <= 12,
    'maxDist=' + maxDist);
  // Default fit: not zoomed/cropped — fit scale <=1 and whole
  // diagram width fits container.
  const scale = w.eval('lineZoom.scale');
  const fitScale = w.eval('lineZoom.fitScale');
  check('default fit not zoomed in', scale <= fitScale + 0.01
    && fitScale <= 1, 'scale=' + scale + ' fit=' + fitScale);
  // Map view: spread ring ~10px at any zoom (no fixed-degree
  // floor flinging markers off the polyline when zoomed in),
  // and estimated position interpolates along corridor geometry.
  const spreadPx = w.eval(`(() => {
    const trains = Array.from({length: 8}, () =>
      ({position: {lat: 40.354, lon: 18.169}}));
    const spanLat = 0.02;  // zoomed-in viewport
    const out = spreadTrainPositions(trains, spanLat / 60);
    const pxPerDeg = 600 / spanLat;
    // Screen px: a lon degree is cos(lat) of a lat degree
    // (Mercator) — the old isotropic hypot overstated lon
    // offsets by 1/cos(lat) and failed a ring that is really
    // 11px from its centre on screen.
    const cosLat = Math.cos(40.354 * Math.PI / 180);
    return Math.max(...out.positions.map(p =>
      Math.hypot((p[0] - 40.354) * pxPerDeg,
        (p[1] - 18.169) * pxPerDeg * cosLat)));
  })()`);
  check('map spread <=12px zoomed in', spreadPx <= 12,
    'px=' + spreadPx);
  const along = w.eval(`(() => {
    const t0 = Math.floor(Date.now() / 1000) - 1800;
    const route = {stations: [
      {name: 'A', lat: 40.0, lon: 18.0, expected_ts: t0,
       scheduled_ts: t0},
      {name: 'B', lat: 42.0, lon: 16.0, expected_ts: t0 + 3600,
       scheduled_ts: t0 + 3600}]};
    const p = positionAt(route, Date.now());
    return p;
  })()`);
  check('positionAt between stations on segment',
    along && along.between && along.lat > 40 && along.lat < 42
    && Math.abs((along.lat - 40) + (along.lon - 18)) < 0.6,
    JSON.stringify(along));
  // Direction rotation: NW-bound triangle points NW (angle
  // between -180 and -90), SE-bound opposite.
  const bearing = w.eval(
    "trainBearingDeg({stations:[{lat:40.354,lon:18.169},"
    + "{lat:41.117,lon:16.870}]}, 0.1)");
  check('bearing NW for Lecce->Bari', bearing < -90 && bearing > -180,
    'deg=' + bearing);
  // Corridor waypoints: Lecce->Milano spine via coastal hubs,
  // no long straight chord, triangle on the polyline.
  const corridor = w.eval(`(() => {
    stationDotsData = [
      {name:'Lecce',country:'it',code:'S11145',lat:40.354,lon:18.169,imp:2},
      {name:'Brindisi',country:'it',code:'S11100',lat:40.633,lon:17.941,imp:3},
      {name:'Bari Centrale',country:'it',code:'S11101',lat:41.117,lon:16.870,imp:1},
      {name:'Foggia',country:'it',code:'S11102',lat:41.462,lon:15.553,imp:2},
      {name:'Pescara Centrale',country:'it',code:'S11103',lat:42.462,lon:14.207,imp:2},
      {name:'Ancona',country:'it',code:'S07113',lat:43.616,lon:13.498,imp:2},
      {name:'Bologna Centrale',country:'it',code:'S05043',lat:44.506,lon:11.343,imp:1},
      {name:'Milano Centrale',country:'it',code:'S01700',lat:45.486,lon:9.205,imp:1}];
    const hub = {name:'Lecce',code:'S11145',lat:40.354,lon:18.169,mapped:true};
    const end = {name:'Milano Centrale',code:'S01700',lat:45.486,lon:9.205,mapped:true};
    const sts = spineStations('it', hub, end, false);
    let maxSeg = 0;
    for (let i=1;i<sts.length;i++) maxSeg = Math.max(maxSeg,
      Math.hypot(sts[i].lat-sts[i-1].lat, sts[i].lon-sts[i-1].lon));
    const now = Math.floor(Date.now()/1000);
    const route = boardSpineTrainRoute('it','S11145','Lecce',
      {kind:'departure', service:{service_id:'IT:x:8801:1',
        destination:'Milano Centrale', scheduled_ts: now-3600,
        expected_ts: now-3600, status:'running'}}, []);
    const pos = route && positionAt(route, Date.now());
    let minDist = 1e9;
    if (route && pos) for (let i=1;i<route.stations.length;i++) {
      const a=route.stations[i-1], b=route.stations[i];
      const dx=b.lon-a.lon, dy=b.lat-a.lat, L2=dx*dx+dy*dy||1e-9;
      let t=((pos.lon-a.lon)*dx+(pos.lat-a.lat)*dy)/L2;
      t=Math.max(0,Math.min(1,t));
      minDist=Math.min(minDist, Math.hypot(pos.lat-(a.lat+t*dy),
        pos.lon-(a.lon+t*dx)));
    }
    return {names: sts.map(x=>x.name), maxSeg: maxSeg,
      routeStations: route ? route.stations.map(x=>x.name) : [],
      minDist: minDist};
  })()`);
  check('Lecce-Milano via Brindisi/Bari/Ancona',
    ['Brindisi', 'Bari Centrale', 'Ancona'].every(n =>
      corridor.names.includes(n)), corridor.names.join('>'));
  check('max spine segment bounded (<2.4deg)',
    corridor.maxSeg < 2.4, 'maxSeg=' + corridor.maxSeg);
  check('spine train triangle on polyline',
    corridor.minDist < 0.05, 'dist=' + corridor.minDist
    + ' route=' + corridor.routeStations.join('>'));
  // Lecce leftovers: Bari/Foggia labels adjacent to their dots,
  // Gallipoli stub actually connects hub chain to endpoint,
  // northern routes monotonic (no V backtrack).
  const labelDist = name => {
    const el = [...inner.querySelectorAll('.station-graph-label')]
      .find(e => e.dataset.name === name);
    const node = nodes[name];
    if (!el || !node) return null;
    const lx = parseFloat(el.style.left), ly = parseFloat(el.style.top);
    const lw = parseFloat((el.style.width || '60').replace('calc(', ''));
    return Math.hypot(lx + lw / 2 - node.x, ly + 8 - node.y);
  };
  ['Bari Centrale', 'Foggia'].forEach(name => {
    const dist = labelDist(name);
    console.log(name, 'label dist', dist);
    check(name + ' label adjacent to dot (<=80px)',
      dist != null && dist <= 80, 'dist=' + dist);
  });
  const edges = [...inner.querySelectorAll('.station-graph-edge')]
    .map(e => [e.dataset.from, e.dataset.to]);
  console.log('edges:', edges.map(e => e.join('-')).join(' | '));
  check('Gallipoli node present', !!nodes['Gallipoli'],
    names.join(','));
  check('Gallipoli stub connects (edge touches Gallipoli)',
    edges.some(([a, b]) => a === 'Gallipoli' || b === 'Gallipoli'),
    JSON.stringify(edges));
  const chainY = ['LECCE', 'Brindisi', 'Bari Centrale', 'Foggia',
    'ROMA Termini'];
  if (chainY.every(n => nodes[n])) {
    check('northern Roma route monotonic north',
      chainY.every((n, i) => i === 0
        || nodes[n].y < nodes[chainY[i - 1]].y),
      JSON.stringify(chainY.map(n => [n, nodes[n]])));
    check('northern Roma route monotonic west',
      chainY.every((n, i) => i === 0
        || nodes[n].x < nodes[chainY[i - 1]].x),
      JSON.stringify(chainY.map(n => [n, nodes[n]])));
  } else {
    check('northern Roma nodes present', false, names.join(','));
  }
  summary('harness-lecce');
  process.exit(process.exitCode || 0);
})().catch(e => { console.error(e); process.exitCode = 1; });
