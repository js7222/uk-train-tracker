// Viewport network overlay + discovered local stops (Gemini
// cleanup, Dec 2026). Part 1: empty map, zoomed out —
// /api/network is fetched with viewport+zoom and its routes
// draw; part 2: a tracked route with a stop the dots dataset
// never heard of (Spello) is discovered dynamically.
const {loadPage, check, summary, sleep} = require('./helper');
const nowS = Math.floor(Date.now() / 1000);
const hhmm = ts => { const d = new Date(ts * 1000);
  return String(d.getHours()).padStart(2,'0') + ':' + String(d.getMinutes()).padStart(2,'0'); };
const DOTS = [
  {name: 'Roma Termini', country: 'it', lat: 41.901, lon: 12.501,
   code: 'S08409', tier: 1, imp: 1},
  {name: 'Frosinone', country: 'it', lat: 41.641, lon: 13.326,
   code: '', tier: 2, imp: 2},
];
const NETWORK = {hubs: [
  {name: 'Roma Termini', country: 'it', lat: 41.901, lon: 12.501,
   code: 'S08409', imp: 1},
  {name: 'Frosinone', country: 'it', lat: 41.641, lon: 13.326,
   code: '', imp: 2}],
  routes: [{from: {name: 'Roma Termini', country: 'it', lat: 41.901,
                    lon: 12.501},
            to: {name: 'Frosinone', country: 'it', lat: 41.641,
                 lon: 13.326},
            trains: 3, sample: '12639'}],
  zoom: 5, partial: false};
let networkUrl = null;
function stop(name, lat, lon, ts) {
  return {name, code: '', country: 'it', lat, lon, mapped: true,
    scheduled: hhmm(ts), expected: hhmm(ts), scheduled_ts: ts,
    expected_ts: ts, platform: '1', cancelled: false,
    passed: ts < nowS, is_next: false};
}
const route = {country: 'it', service_id: 'IT:S08409:4196:1', uid: '4196',
  origin: 'Roma Termini', destination: 'Ancona',
  operator: 'Trenitalia', scheduled: hhmm(nowS - 3600),
  expected: hhmm(nowS - 3600), delay_minutes: 0, cancelled: false,
  status: 'running', generated_at: new Date().toISOString(),
  as_of_ts: nowS, unmapped_stops: 0,
  stations: [stop('Roma Termini', 41.901, 12.501, nowS - 3600),
             stop('Spello', 42.99, 12.67, nowS + 3600),
             stop('Ancona', 43.606, 13.497, nowS + 7200)],
  polyline: [[41.901, 12.501], [42.99, 12.67], [43.606, 13.497]],
  position: {lat: 41.95, lon: 12.46, source: 'estimated',
    between: ['Roma Termini', 'Spello'], at_station: null, progress: 0.5},
  next_stop: {name: 'Spello', scheduled: hhmm(nowS + 3600),
    expected: hhmm(nowS + 3600)}};
function fetchStub(url) {
  const u = String(url);
  const json = obj => Promise.resolve({ok: true, status: 200,
    json: async () => JSON.parse(JSON.stringify(obj)), text: async () => '{}'});
  if (u.includes('/api/network')) { networkUrl = u; return json(NETWORK); }
  if (u.includes('/api/station-dots')) return json({stations: DOTS});
  if (u.includes('/api/route')) return json(route);
  if (u.includes('/api/nearby')) return json({tracked: route, others: [], total_others: 0});
  if (u.includes('/api/europe/departures')) return json({country: 'it', station_name: 'Roma Termini', kind: 'departure', services: []});
  if (u.includes('/api/europe/arrivals')) return json({country: 'it', station_name: 'Roma Termini', kind: 'arrival', services: []});
  if (u.includes('/api/status')) return json({source: 'demo'});
  return json({});
}
async function waitFor(fn, t) { const t0 = Date.now();
  while (Date.now() - t0 < (t || 8000)) { try { if (fn()) return 1; } catch(e){} await sleep(15); } return -1; }
(async () => {
  // Part 1: empty map, no tracked train.
  const dom = loadPage({fetch: fetchStub, hash: '#pane=track&mode=train&view=map'});
  const w = dom.window;
  await waitFor(() => w.L && w.ensureTrackMap, 5000);
  check('map helper available', typeof w.ensureTrackMap === 'function');
  const map = w.ensureTrackMap();
  check('map zoomed out (<=6)', map.getZoom() <= 6,
    'zoom=' + map.getZoom());
  await w.renderNetworkOverlay();
  check('network fetched with viewport+zoom',
    !!networkUrl && /south=/.test(networkUrl) && /zoom=/.test(networkUrl),
    networkUrl);
  check('network overlay stored', !!w._networkOverlay
    && w._networkOverlay.routes.length === 1,
    JSON.stringify(w._networkOverlay));
  check('network route edge Roma-Frosinone',
    w._networkOverlay && w._networkOverlay.routes[0].to.name === 'Frosinone'
    && w._networkOverlay.routes[0].trains === 3);
  await waitFor(() => dom.window.document.querySelectorAll('path').length > 0, 3000);
  check('network route drawn on map',
    dom.window.document.querySelectorAll('path').length > 0);
  dom.window.close();

  // Part 2: tracked route, undiscovered stop Spello.
  const dom2 = loadPage({fetch: fetchStub,
    hash: '#pane=track&mode=train&country=it&serviceId=IT:S08409:4196:1&view=map'});
  await waitFor(() => dom2.window.document.body.textContent.includes('Spello'), 8000);
  check('tracked route rendered with Spello stop',
    dom2.window.document.body.textContent.includes('Spello'));
  const found = dom2.window.discoveredStationDots
    ? dom2.window.discoveredStationDots() : [];
  check('Spello discovered as a dot',
    found.some(d => d.name === 'Spello' && d.discovered),
    JSON.stringify(found));
  check('seeded dots not re-discovered',
    !found.some(d => d.name === 'Roma Termini'));
  dom2.window.close();
  summary('harness-network');
})();
