// Live Ancona degradation sequence (6 Dec 2026, after e8800af):
// board spines draw in ~2s, then plain spokes, then final
// hub-only diagram with NO status. Invariant under test:
// spines -> partial chunks -> final empty/pruned graph must
// NEVER replace the fuller displayed graph; spines persist if
// the real graph is empty, and the status explains why.
// Also: one diagram "+" click must cross a detail-tier
// threshold (zoom step 1.25x vs tier threshold 1.25 could miss
// on float equality, so the first click only scaled).
const {loadPage, check, summary, sleep} = require('./helper');
const DOTS = [
  {name:'Ancona', country:'it', lat:43.606, lon:13.497, code:'S07113', tier:1, imp:1},
  {name:'Pescara Centrale', country:'it', lat:42.469, lon:14.204, code:'S08600', tier:1, imp:2},
  {name:'Roma Termini', country:'it', lat:41.901, lon:12.501, code:'S08409', tier:1, imp:1},
  {name:'Milano Centrale', country:'it', lat:45.486, lon:9.204, code:'S01700', tier:1, imp:1},
  {name:'Lecce', country:'it', lat:40.346, lon:18.165, code:'S09200', tier:2, imp:3},
  {name:'Bologna Centrale', country:'it', lat:44.505, lon:11.343, code:'S00402', tier:1, imp:1},
];
const DESTS = ['Pescara Centrale', 'Roma Termini',
  'Milano Centrale', 'Lecce', 'Bologna Centrale'];
const board = {station:'Ancona', station_name:'Ancona', country:'it',
  services: DESTS.map((d, i) => ({
    service_id:'IT:S07113:' + (4200 + i) + ':1796511600000',
    uid:String(4200 + i), destination:d, origin:'Ancona',
    destination_crs:(DOTS.find(x => x.name === d) || {}).code,
    scheduled:'13:4' + i, expected:'13:4' + i, delay_minutes:0,
    platform:'4', operator:'Trenitalia', status:'On time'}))};
let chunkNo = 0;
const fetchStub = async url => {
  const u = String(url);
  const json = async v => ({ok:true, status:200,
    json: async () => v, text: async () => JSON.stringify(v)});
  if (u.includes('/api/europe/departures')) { await sleep(30); return json(board); }
  if (u.includes('/api/europe/arrivals')) { await sleep(60); return json(board); }
  if (u.includes('/api/station-routes')) {
    chunkNo++;
    await sleep(chunkNo === 1 ? 150 : 400);
    const ids = decodeURIComponent(u.split('ids=')[1].split('&')[0]).split(',');
    const routes = {};
    ids.forEach(id => {
      const i = parseInt(id.split(':')[2], 10) - 4200;
      const dest = DESTS[i % DESTS.length];
      const dot = DOTS.find(d => d.name === dest);
      // Degraded upstream shape: route resolves but its calling
      // points prune to the hub alone (single-station sequence),
      // so the merged real graph is hub-only even though
      // realLines is non-empty. First chunk looks healthier
      // (hub + destination) — the "plain spokes" phase.
      const stations = chunkNo === 1
        ? [{name:'ANCONA', code:'S07113', lat:43.606, lon:13.497,
            scheduled:'13:40', expected:'13:40', passed:true},
           {name:dest, code:dot.code, lat:dot.lat, lon:dot.lon,
            scheduled:'15:40', expected:'15:40', passed:false}]
        : [{name:'ANCONA', code:'S07113', lat:43.606, lon:13.497,
            scheduled:'13:40', expected:'13:40', passed:true}];
      routes[id] = {service_id:id, uid:id.split(':')[2], country:'it',
        origin:'Ancona', destination:dest, operator:'Trenitalia',
        status:'running', delay_minutes:0, stations:stations,
        position:{lat:43.606, lon:13.497, progress:0.1}};
    });
    return json({routes});
  }
  if (u.includes('station-dots')) return json({stations:DOTS});
  if (u.includes('/api/status')) return json({ok:true});
  return json({});
};
(async () => {
  const hash = '#pane=track&mode=station&country=it&station=S07113'
    + '&stationName=Ancona&view=line';
  const dom = loadPage({fetch: fetchStub, hash, width: 390});
  const w = dom.window, d = w.document;
  const nodeCount = () => d.getElementById('trackLineInner')
    .querySelectorAll('.station-graph-node').length;
  // Sample the whole sequence: once spines appear (>=4 nodes),
  // the diagram must never collapse back towards hub-only.
  let maxNodes = 0, minAfterSpines = 999, sawSpines = false;
  for (let t = 0; t < 60; t++) {
    await sleep(100);
    const n = nodeCount();
    if (n >= 4) sawSpines = true;
    if (sawSpines && n > 0) minAfterSpines = Math.min(minAfterSpines, n);
    maxNodes = Math.max(maxNodes, n);
  }
  check('spines appeared', sawSpines, 'max=' + maxNodes);
  check('never collapses after spines (partial/final pruned '
    + 'graph does not replace fuller displayed graph)',
    minAfterSpines >= 4, 'minAfterSpines=' + minAfterSpines);
  check('final diagram not hub-only', nodeCount() >= 4,
    'final=' + nodeCount());
  const status = d.getElementById('diagramStatus');
  check('final status explains board destinations fallback',
    /board|unavailable/i.test(status ? status.textContent : ''),
    status && status.textContent);
  // One "+" click crosses a detail tier, not just scale.
  const tier0 = w.eval('diagramZoom');
  d.getElementById('lineZoomInBtn').click();
  await sleep(400);
  const tier1 = w.eval('diagramZoom');
  check('one + click crosses detail tier', tier1 > tier0,
    tier0 + '->' + tier1);
  summary('harness-ancona-degrade');
  w.close();
  process.exit(process.exitCode || 0);
})();
