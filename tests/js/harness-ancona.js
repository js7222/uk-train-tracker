const {loadPage, check, summary, sleep} = require('./helper');
// Ancona dot-click: board populated, station-routes all fail
// (James 12:55: hub dot only, "Updating...", nothing renders).
// Also Pescara. Zoom: finer steps + counter-scaled text/shapes.
const DOTS = [
  {name:'Ancona', country:'it', lat:43.606, lon:13.497, code:'', tier:1, imp:1},
  {name:'Pescara Centrale', country:'it', lat:42.469, lon:14.204, code:'', tier:1, imp:2},
  {name:'Roma Termini', country:'it', lat:41.901, lon:12.501, code:'S08409', tier:1, imp:1},
  {name:'Milano Centrale', country:'it', lat:45.486, lon:9.204, code:'S01700', tier:1, imp:1},
  {name:'Lecce', country:'it', lat:40.346, lon:18.165, code:'', tier:2, imp:3},
  {name:'Bologna Centrale', country:'it', lat:44.505, lon:11.343, code:'', tier:1, imp:1},
];
function boardFor(hubName, hubCode, dests) {
  return {station: hubName, station_name: hubName, country:'it',
    services: dests.map((d, i) => ({
      service_id:'IT:' + hubCode + ':' + (4200 + i) + ':1796511600000',
      uid:String(4200 + i), destination:d, origin:hubName,
      scheduled:'13:4' + i, expected:'13:4' + i, delay_minutes:0,
      platform:'4', operator:'Trenitalia', status:'On time'}))};
}
async function scenario(hubName, hubCode, dests, routesOk) {
  const board = boardFor(hubName, hubCode, dests);
  const fetchStub = async url => {
    const u = String(url);
    const json = async v => ({ok:true, status:200,
      json: async () => v, text: async () => JSON.stringify(v)});
    if (u.includes('/api/europe/departures')) { await sleep(30); return json(board); }
    if (u.includes('/api/europe/arrivals')) { await sleep(60); return json(board); }
    if (u.includes('/api/station-routes')) {
      await sleep(80);
      const ids = decodeURIComponent(u.split('ids=')[1].split('&')[0]).split(',');
      const routes = {};
      ids.forEach((id, i) => {
        if (!routesOk) { routes[id] = null; return; }
        const dest = dests[(parseInt(id.split(':')[2],10)-4200) % dests.length];
        const dot = DOTS.find(d => d.name === dest) || DOTS[2];
        const hub = DOTS.find(d => d.name === hubName);
        routes[id] = {service_id:id, uid:id.split(':')[2], country:'it',
          origin:hubName, destination:dest, operator:'Trenitalia',
          status:'running', delay_minutes:0,
          stations:[
            {name:hubName.toUpperCase(), code:hubCode, lat:hub.lat, lon:hub.lon,
             scheduled:'13:40', expected:'13:40', passed:true},
            {name:dest, code:dot.code || 'S09999', lat:dot.lat, lon:dot.lon,
             scheduled:'15:40', expected:'15:40', passed:false}],
          position:{lat:hub.lat, lon:hub.lon, progress:0.1}};
      });
      return json({routes});
    }
    if (u.includes('station-dots')) return json({stations:DOTS});
    if (u.includes('/api/status')) return json({ok:true});
    return json({});
  };
  const hash = '#pane=track&mode=station&country=it&station=' + hubCode
    + '&stationName=' + encodeURIComponent(hubName) + '&view=line';
  const dom = loadPage({fetch: fetchStub, hash, width: 390});
  await sleep(2500);
  return dom.window.document;
}
(async () => {
  // Ancona, routes fail -> board-derived stubs, never hub-only.
  let d = await scenario('Ancona', 'S07113',
    ['Pescara Centrale', 'Roma Termini', 'Milano Centrale', 'Lecce'], false);
  let inner = d.getElementById('trackLineInner');
  let nodes = [...inner.querySelectorAll('.station-graph-node')]
    .map(el => el.dataset.name);
  let edges = inner.querySelectorAll('.station-graph-edge').length;
  check('ancona nodes beyond hub', nodes.length >= 4, nodes.join(','));
  check('ancona edges drawn', edges >= 3, 'edges=' + edges);
  const status = d.getElementById('diagramStatus');
  check('ancona status explains fallback',
    /board|unavailable/i.test(status ? status.textContent : ''),
    status && status.textContent);
  // Zoom granularity + counter-scale.
  const scale0 = parseFloat(inner.dataset.zoomScale || '1');
  d.getElementById('lineZoomInBtn').click();
  await sleep(300);
  inner = d.getElementById('trackLineInner');
  const scale1 = parseFloat(inner.dataset.zoomScale || '1');
  check('zoom step <=1.3x', scale1 / scale0 <= 1.3 && scale1 > scale0,
    scale0 + '->' + scale1);
  const counter = parseFloat(inner.style.getPropertyValue('--lzc') || '0');
  check('counter-scale set', counter > 0 && counter < 1, 'lzc=' + counter);
  check('counter = fit/scale (screen-constant)',
    Math.abs(counter * scale1 - scale0) < 0.02,
    counter + '*' + scale1 + ' vs ' + scale0);
  const label = inner.querySelector('.station-graph-label');
  check('label exists after zoom', !!label);
  d.getElementById('lineZoomInBtn').click();
  await sleep(300);
  const scale2 = parseFloat(inner.dataset.zoomScale || '1');
  check('second zoom step <=1.3x', scale2 / scale1 <= 1.3,
    scale1 + '->' + scale2);
  // Pescara, routes fail -> stubs too.
  d = await scenario('Pescara Centrale', 'S08600',
    ['Ancona', 'Roma Termini', 'Lecce', 'Bologna Centrale'], false);
  inner = d.getElementById('trackLineInner');
  nodes = [...inner.querySelectorAll('.station-graph-node')]
    .map(el => el.dataset.name);
  check('pescara nodes beyond hub', nodes.length >= 4, nodes.join(','));
  // Ancona, routes OK -> real graph.
  d = await scenario('Ancona', 'S07113',
    ['Pescara Centrale', 'Roma Termini', 'Milano Centrale'], true);
  inner = d.getElementById('trackLineInner');
  nodes = [...inner.querySelectorAll('.station-graph-node')]
    .map(el => el.dataset.name);
  check('ancona real routes render', nodes.length >= 4, nodes.join(','));
  summary('harness-ancona');
  process.exit(process.exitCode || 0);
})();
