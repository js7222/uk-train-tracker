// Other-station dots density/zoom/click (James 12:01 Roma map).
const {loadPage, check, summary, sleep} = require('./helper');
const nowS = Math.floor(Date.now() / 1000);
const hhmm = ts => { const d = new Date(ts * 1000);
  return String(d.getHours()).padStart(2,'0') + ':' + String(d.getMinutes()).padStart(2,'0'); };
const D = (name, lat, lon, imp, code) =>
  ({name, country: 'it', lat, lon, code: code || '', tier: imp === 1 ? 1 : imp <= 3 ? 2 : 3, imp});
const DOTS = [
  D('Ancona', 43.606, 13.497, 1), D('Roma Tiburtina', 41.911, 12.532, 1),
  D('Pescara Centrale', 42.468, 14.204, 2), D('Perugia', 43.110, 12.390, 2),
  D('Terni', 42.563, 12.646, 2), D('Latina', 41.446, 12.904, 2),
  D('Frosinone', 41.641, 13.326, 2), D('Viterbo', 42.417, 12.104, 2),
  D('Grosseto', 42.763, 11.111, 2),
  D("L'Aquila", 42.356, 13.402, 3), D('Chieti', 42.351, 14.167, 3),
  D('Foligno', 42.954, 12.701, 3), D('Civitavecchia', 42.093, 11.795, 3),
  D('Orte', 42.438, 12.409, 3), D('Avezzano', 42.039, 13.426, 3),
  D('Sulmona', 42.058, 13.923, 3), D('Rieti', 42.402, 12.869, 3),
  D('Spoleto', 42.741, 12.736, 3),
  D('Narni Amelia', 42.518, 12.514, 4), D('Tivoli', 41.963, 12.798, 4),
  D('Velletri', 41.685, 12.778, 4), D('Tarquinia', 42.249, 11.761, 4),
  D('Montefiascone', 42.537, 12.033, 4),
  D('Baschi', 42.669, 12.221, 5), D('Attigliano Bomarzo', 42.496, 12.315, 5),
];
function stop(name, code, lat, lon, ts) {
  return {name, code, country: 'it', lat, lon, mapped: true,
    scheduled: hhmm(ts), expected: hhmm(ts), scheduled_ts: ts,
    expected_ts: ts, platform: '1', cancelled: false,
    passed: ts < nowS, is_next: false};
}
const route = {country: 'it', service_id: 'IT:S11781:9584:1', uid: '9584',
  origin: 'Reggio Calabria Centrale', destination: 'Torino Porta Nuova',
  operator: 'Trenitalia', scheduled: hhmm(nowS - 3600),
  expected: hhmm(nowS - 3600), delay_minutes: 21, cancelled: false,
  status: 'running', generated_at: new Date().toISOString(),
  as_of_ts: nowS, unmapped_stops: 5,
  stations: [stop('Napoli Centrale','S09218',40.853,14.272,nowS-3600),
             stop('Roma Termini','S08409',41.901,12.501,nowS+600),
             stop('Firenze SMN','S06421',43.776,11.248,nowS+7200),
             stop('Torino Porta Nuova','S00219',45.062,7.679,nowS+18000)],
  polyline: [[40.853,14.272],[41.901,12.501],[43.776,11.248],[45.062,7.679]],
  position: {lat: 41.95, lon: 12.46, source: 'estimated', between: ['Roma Termini','Firenze SMN'], at_station: null, progress: 0.66},
  next_stop: {name: 'Roma Termini', scheduled: hhmm(nowS+600), expected: hhmm(nowS+600)}};
function fetchStub(url) {
  const u = String(url);
  const json = obj => Promise.resolve({ok: true, status: 200,
    json: async () => JSON.parse(JSON.stringify(obj)), text: async () => '{}'});
  if (u.includes('/api/station-dots')) return json({stations: DOTS});
  if (u.includes('/api/route')) return json(route);
  if (u.includes('/api/nearby')) return json({tracked: route, others: [], total_others: 0});
  if (u.includes('/api/europe/departures')) return json({country:'it',station_name:'Ancona',kind:'departure',services:[]});
  if (u.includes('/api/europe/arrivals')) return json({country:'it',station_name:'Ancona',kind:'arrival',services:[]});
  if (u.includes('/api/europe/stations')) return json({stations: [{stationName: 'Ancona', stationId: 'S07107'}]});
  if (u.includes('/api/status')) return json({source: 'demo'});
  return json({});
}
async function waitFor(fn, t) { const t0 = Date.now();
  while (Date.now() - t0 < (t || 8000)) { try { if (fn()) return 1; } catch(e){} await sleep(15); } return -1; }
(async () => {
  const dom = loadPage({fetch: fetchStub,
    hash: '#pane=track&mode=train&country=it&serviceId='
      + encodeURIComponent('IT:S11781:9584:1') + '&view=map'});
  const w = dom.window, d = w.document;
  const names = () => [...d.querySelectorAll('[data-marker="other-station"]')].map(e => e.dataset.name);
  await waitFor(() => w.eval('typeof trackMap !== "undefined" && !!trackMap'));
  await sleep(800);
  const counts = {};
  for (const z of [6,7,8,9,10]) {
    w.eval(`mapZoomFocus = null; trackMap.setView([42.4, 12.9], ${z}); renderOtherStationDots();`);
    await sleep(200);
    counts[z] = names().length;
    console.log('  zoom', z, 'dots', counts[z], names().join(','));
  }
  // Viewport shrinks as zoom rises, so raw counts fall after
  // zoom 8; density (levels revealed) must rise each step.
  check('counts increase zoom 6<7<8 (same region)',
    counts[6] < counts[7] && counts[7] < counts[8], JSON.stringify(counts));
  check('imp thresholds rise each zoom step',
    w.eval('[5,6,7,8,9].map(stationDotImpForZoom).join(",")') === '1,2,3,4,5');
  w.eval('trackMap.setView([42.4, 12.9], 7); renderOtherStationDots();');
  await sleep(200);
  for (const n of ['Ancona','Pescara Centrale','Perugia','Terni','Latina','Frosinone','Viterbo'])
    check('zoom7 shows ' + n, names().includes(n), names().join(','));
  w.eval('trackMap.setView([42.4, 12.9], 8); renderOtherStationDots();');
  await sleep(200);
  for (const n of ["L'Aquila",'Chieti','Foligno','Avezzano','Sulmona'])
    check('zoom8 shows ' + n, names().includes(n), names().join(','));
  // Hit area: icon wrapper 30px
  const el = [...d.querySelectorAll('[data-marker="other-station"]')]
    .find(e => e.dataset.name === 'Ancona');
  w.eval('trackMap.setView([42.4, 12.9], 7); renderOtherStationDots();');
  await sleep(200);
  const el2 = [...d.querySelectorAll('[data-marker="other-station"]')]
    .find(e => e.dataset.name === 'Ancona');
  check('Ancona dot exists at zoom7', !!el2);
  if (el2) {
    const icon = el2.closest('.leaflet-marker-icon');
    check('dot hit area >=24px', !!icon && parseInt(icon.style.width) >= 24,
      icon && icon.style.width);
    await sleep(600);
    icon.dispatchEvent(new w.MouseEvent('click', {bubbles: true}));
    const opened = await waitFor(() => w.eval('trackMode') === 'station'
      && /Ancona/.test(d.getElementById('trackInfo').textContent));
    check('clicking Ancona dot opens Station view', opened >= 0,
      d.getElementById('trackInfo').textContent);
  }
  dom.window.close();
  summary('harness-dots');
})().catch(e => { console.error(e); process.exitCode = 1; });
