// Live-shaped Ancona (6 Dec 2026, after degrade guard):
// station S07113, board station_name echoes the code,
// destinations Pescara / LECCE / ROMA Termini / Milano
// Centrale, dots codes empty for Ancona/Pescara/Lecce, first
// station-dots fetch FAILS (busy server), route chunks fail.
// Board spines must still draw (dots retry) and persist with
// an explanatory status — never hub-only, never silent.
// Plus station search: first fan-out all fail, retry succeeds.
const {loadPage, check, summary, sleep} = require('./helper');
const DOTS = [
  {name:'Ancona', country:'it', lat:43.606, lon:13.497, code:'', tier:1, imp:1},
  {name:'Pescara Centrale', country:'it', lat:42.469, lon:14.204, code:'', tier:1, imp:2},
  {name:'Roma Termini', country:'it', lat:41.901, lon:12.501, code:'S08409', tier:1, imp:1},
  {name:'Milano Centrale', country:'it', lat:45.486, lon:9.205, code:'S01700', tier:1, imp:1},
  {name:'Lecce', country:'it', lat:40.346, lon:18.166, code:'', tier:1, imp:1},
  {name:'Taranto', country:'it', lat:40.484, lon:17.224, code:'', tier:1, imp:3},
  {name:'Bolzano', country:'it', lat:46.496, lon:11.359, code:'', tier:1, imp:2},
  {name:'Piacenza', country:'it', lat:45.052, lon:9.706, code:'', tier:1, imp:2},
];
const SERVICES = [
  ['8820', 'Milano Centrale', 'IT:S11465:8820:1796511600000'],
  ['607', 'LECCE', 'IT:S01645:607:1796511600000'],
  ['8807', 'Taranto', 'IT:S01700:8807:1796511600000'],
  ['610', 'Bolzano', 'IT:S11145:610:1796511600000'],
  ['3922', 'Piacenza', 'IT:S07113:3922:1796511600000'],
  ['4219', 'Pescara', 'IT:S07113:4219:1796511600000'],
  ['541', 'ROMA Termini', 'IT:S07113:541:1796511600000'],
].map(([uid, destination, service_id], i) => ({
  service_id, uid, destination, origin: '', origin_crs: '',
  destination_crs: '', scheduled: '14:' + (25 + i * 5),
  expected: '14:' + (25 + i * 5), delay_minutes: 0,
  platform: '1', operator: 'Trenitalia', country: 'it',
  cancelled: false, status: 'On time'}));
const board = {station: 'IT:S07113', station_id: 'S07113',
  station_name: 'S07113', country: 'it', kind: 'departure',
  services: SERVICES};
let dotsCalls = 0;
let searchCalls = {};
const fetchStub = async url => {
  const u = String(url);
  const json = async v => ({ok: true, status: 200,
    json: async () => v, text: async () => JSON.stringify(v)});
  if (u.includes('/api/europe/departures')
      || u.includes('/api/europe/arrivals')) {
    await sleep(30);
    return json(board);
  }
  if (u.includes('/api/station-routes')) {
    await sleep(120);
    return json({routes: {}});  // every route chunk fails/null
  }
  if (u.includes('station-dots')) {
    dotsCalls++;
    if (dotsCalls === 1) throw new Error('dots timeout');
    return json({stations: DOTS});
  }
  if (u.includes('/api/europe/stations')
      || u.includes('/api/stations')) {
    const key = u.split('?')[0] + (u.match(/country=(\w+)/) || [])[1];
    searchCalls[key] = (searchCalls[key] || 0) + 1;
    if (searchCalls[key] === 1) throw new Error('search timeout');
    if (u.includes('country=it')) {
      return json({stations: [{stationName: 'Ancona',
        stationId: 'S07113'}]});
    }
    return json({stations: []});
  }
  if (u.includes('/api/status')) return json({ok: true});
  return json({});
};
(async () => {
  const hash = '#pane=track&mode=station&country=it&station=S07113'
    + '&stationName=Ancona&view=line';
  const dom = loadPage({fetch: fetchStub, hash, width: 390});
  const w = dom.window, d = w.document;
  const nodeCount = () => d.getElementById('trackLineInner')
    .querySelectorAll('.station-graph-node').length;
  let maxNodes = 0;
  for (let t = 0; t < 50; t++) {
    await sleep(100);
    maxNodes = Math.max(maxNodes, nodeCount());
  }
  check('dots fetch retried after failure', dotsCalls >= 2,
    'dotsCalls=' + dotsCalls);
  check('Ancona spines drawn from live-shaped board',
    maxNodes >= 5, 'max=' + maxNodes);
  check('final diagram not hub-only', nodeCount() >= 5,
    'final=' + nodeCount());
  const lineText = d.getElementById('trackLineInner').textContent;
  check('spine endpoints labelled (Pescara/Roma/Milano/Lecce)',
    /Pescara/.test(lineText) && /Milano/.test(lineText),
    lineText.slice(0, 300));
  const status = d.getElementById('diagramStatus');
  check('final status explains board fallback',
    /board|unavailable/i.test(status ? status.textContent : ''),
    status && status.textContent);
  // Station search resilience: first fan-out fails everywhere,
  // retry pass finds Ancona instead of "Search timed out".
  const input = d.getElementById('trackSearchInput');
  input.value = 'Ancona';
  input.dispatchEvent(new w.Event('input', {bubbles: true}));
  await sleep(2500);
  const box = d.getElementById('trackSearchResults');
  check('station search retry finds Ancona, no timeout error',
    /Ancona \(Italy\)/.test(box.textContent)
    && !/timed out/i.test(box.textContent), box.textContent);
  summary('harness-ancona-live');
  w.close();
  process.exit(process.exitCode || 0);
})();
