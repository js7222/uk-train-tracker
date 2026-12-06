// Roma Termini -> Pisa Centrale train line view (James screenshot
// 17:21 6 Dec 2026, at Roma Ostiense): main line near top, huge
// empty area below, pale verticals full height, tiny labels,
// + zoom disabled. Default fit must centre the main route,
// keep labels readable, stub other routes, enable zoom-in.
const {loadPage, check, summary, sleep} = require('./helper');
const nowS = Math.floor(Date.now() / 1000);
const hhmm = ts => { const d = new Date(ts * 1000);
  return String(d.getHours()).padStart(2, '0') + ':'
    + String(d.getMinutes()).padStart(2, '0'); };
const stop = (n, c, la, lo, ts) => ({name: n, code: c, country: 'it',
  lat: la, lon: lo, mapped: true, scheduled: hhmm(ts),
  expected: hhmm(ts), scheduled_ts: ts, expected_ts: ts,
  platform: '1', cancelled: false, passed: ts < nowS, is_next: false});
const NAMES = ['ROMA Termini', 'ROMA Ostiense', 'ROMA Trastevere',
  'ROMA S.Pietro', 'Maccarese Fregene', 'Palo Laziale',
  'Santa Severa', 'Santa Marinella', 'Civitavecchia', 'Tarquinia',
  'Montalto di Castro', 'Capalbio', 'Orbetello Monte Argentario',
  'Albinia', 'Grosseto', 'Gavorrano', 'Follonica', 'Campiglia Marittima',
  'San Vincenzo', 'Cecina', 'Rosignano', 'Livorno Centrale',
  'PISA Centrale'];
const mainStops = NAMES.map((n, i) => stop(n, 'S08' + (400 + i),
  41.90 + i * 0.07, 12.50 - i * 0.09, nowS - 900 + i * 600));
function mkRoute(id, uid, origin, dest, stations, pos) {
  return {country: 'it', service_id: id, uid: uid, origin: origin,
    destination: dest, operator: 'Trenitalia',
    scheduled: hhmm(nowS - 900), expected: hhmm(nowS - 900),
    delay_minutes: 0, cancelled: false, status: 'running',
    generated_at: new Date(nowS * 1000).toISOString(),
    as_of_ts: nowS, unmapped_stops: 7, stations: stations,
    polyline: stations.map(s => [s.lat, s.lon]),
    position: pos || {lat: 41.87, lon: 12.48, source: 'estimated',
      between: ['ROMA Termini', 'ROMA Ostiense'],
      at_station: 'ROMA Ostiense', progress: 0.05},
    next_stop: {name: 'ROMA Ostiense', scheduled: hhmm(nowS + 60),
      expected: hhmm(nowS + 60)}};
}
const tracked = mkRoute('IT:S08409:4810:1', '4810',
  'ROMA Termini', 'PISA Centrale', mainStops);
// Partial-share trains diverging at several forks, currently ON
// their branches (the pale verticals in the screenshot).
function partial(uid, forkIdx, dest, extra) {
  const stops = mainStops.slice(0, forkIdx + 1).map((s, i) =>
    stop(s.name, s.code, s.lat, s.lon, nowS - 7200 + i * 600))
    .concat(extra.map((n, j) => stop(n, 'S09' + uid + j,
      42.5 + j * 0.1, 11.5 + j * 0.1, nowS + (j - 1) * 900)));
  return mkRoute('IT:S08409:' + uid + ':1', uid,
    'ROMA Termini', dest, stops,
    {lat: 42.6, lon: 11.6, source: 'estimated',
     between: [extra[0], extra[1]], at_station: null, progress: 0.5});
}
const others = [
  partial('4811', 8, 'Grosseto via branch', ['Branch A', 'Branch B', 'Grosseto']),
  partial('12817', 12, 'Siena', ['Asciano', 'Siena']),
  partial('23456', 4, 'Viterbo', ['Bracciano', 'Viterbo']),
  partial('34567', 16, 'Piombino', ['Populonia', 'Piombino Marittima']),
  partial('45678', 19, 'Volterra', ['Saline', 'Volterra']),
];
const routes = {[tracked.service_id]: tracked};
others.forEach(r => { routes[r.service_id] = r; });
const summaryOf = r => ({service_id: r.service_id, match: 'nearby',
  direction: 'same', shared_stations: 5, label: r.uid, country: 'it',
  operator: r.operator, origin: r.origin, destination: r.destination,
  scheduled: r.scheduled, expected: r.expected, delay_minutes: 0,
  cancelled: false, status: 'running', position: r.position,
  next_stop: r.next_stop, stations_count: r.stations.length});
function fetchStub(url) {
  const u = String(url);
  const json = o => Promise.resolve({ok: true, status: 200,
    json: async () => JSON.parse(JSON.stringify(o)),
    text: async () => '{}'});
  if (u.includes('/api/station-dots')) return json({stations: []});
  if (u.includes('/api/nearby')) return json({tracked: tracked,
    others: others.map(summaryOf), total_others: others.length});
  if (u.includes('/api/route')) {
    const id = decodeURIComponent(
      (u.split('serviceId=')[1] || '').split('&')[0]);
    return json(routes[id] || tracked);
  }
  if (u.includes('/api/status')) return json({source: 'demo'});
  return json({});
}
(async () => {
  const dom = loadPage({fetch: fetchStub, width: 390,
    hash: '#pane=track&mode=train&country=it&serviceId='
      + encodeURIComponent(tracked.service_id)
      + '&view=line&branches=on'});
  const w = dom.window, d = w.document;
  await sleep(3000);
  const inner = d.getElementById('trackLineInner');
  const container = d.getElementById('trackLine');
  const scale = parseFloat(inner.dataset.zoomScale || '1');
  const m = /translate\((-?[\d.]+)px,(-?[\d.]+)px\)/
    .exec(inner.style.transform || '');
  const ty = m ? parseFloat(m[2]) : 0;
  const viewH = parseFloat(container.style.height) || 0;
  const mainLine = inner.querySelector('.main-line');
  check('main line rendered', !!mainLine);
  const mainY = mainLine ? parseFloat(mainLine.dataset.y) : 0;
  const mainScreenY = ty + mainY * scale;
  check('main line in middle third of viewport',
    viewH > 0 && mainScreenY >= viewH / 3
      && mainScreenY <= 2 * viewH / 3,
    'mainScreenY=' + mainScreenY.toFixed(1) + ' viewH=' + viewH
      + ' scale=' + scale + ' ty=' + ty);
  const verticals = [...inner.querySelectorAll(
    '.branch-connector-vertical')];
  check('branch verticals are short stubs (<=40% viewport height)',
    verticals.every(el =>
      parseFloat(el.style.height) * scale <= 0.4 * viewH),
    verticals.map(el => el.style.height).join(',')
      + ' scale=' + scale + ' viewH=' + viewH);
  const lzc = parseFloat(
    inner.style.getPropertyValue('--lzc') || '1');
  const renderedFont = 11 * lzc * scale;
  check('label font >=10px rendered at fit', renderedFont >= 10,
    'font=' + renderedFont.toFixed(2) + ' lzc=' + lzc
      + ' scale=' + scale);
  const trainLabels = [...inner.querySelectorAll('.line-train-label')];
  check('train labels present', trainLabels.length >= 2,
    'labels=' + trainLabels.length);
  check('zoom-in enabled at fit',
    d.getElementById('lineZoomInBtn').disabled === false);
  const H = parseFloat(inner.style.height) || 0;
  check('diagram height adapts (no huge empty area)',
    viewH <= H * scale + 90,
    'viewH=' + viewH + ' contentH=' + (H * scale).toFixed(1));
  summary('harness-roma-pisa');
  w.close();
  process.exit(process.exitCode || 0);
})().catch(e => { console.error(e); process.exitCode = 1; });
