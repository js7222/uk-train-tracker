// Adaptive polling (James, 6 Dec 2026: check periodically if
// trains late/on time, don't pull all the time): 60s default
// refresh (not 30s), pause while tab hidden, backoff when the
// delay/status signature is unchanged, nearby/graph revalidate
// only every few minutes.
const {loadPage, check, summary, sleep} = require('./helper');
let routeCalls = 0, nearbyCalls = 0;
const nowS = Math.floor(Date.now() / 1000);
const hhmm = ts => { const d = new Date(ts * 1000);
  return String(d.getHours()).padStart(2, '0') + ':'
    + String(d.getMinutes()).padStart(2, '0'); };
const stop = (n, c, la, lo, ts) => ({name: n, code: c, country: 'it',
  lat: la, lon: lo, mapped: true, scheduled: hhmm(ts),
  expected: hhmm(ts), scheduled_ts: ts, expected_ts: ts,
  platform: '1', cancelled: false, passed: ts < nowS, is_next: false});
const route = {country: 'it', service_id: 'IT:S11781:9584:1',
  uid: '9584', origin: 'Reggio', destination: 'Torino',
  operator: 'Trenitalia', scheduled: hhmm(nowS - 3600),
  expected: hhmm(nowS - 3600), delay_minutes: 21, cancelled: false,
  status: 'running', generated_at: new Date(nowS * 1000).toISOString(),
  as_of_ts: nowS, unmapped_stops: 5,
  stations: [stop('Roma Termini', 'S08409', 41.901, 12.501, nowS + 600),
    stop('Firenze', 'S06421', 43.776, 11.248, nowS + 7200),
    stop('Bologna', 'S05046', 44.506, 11.343, nowS + 9000),
    stop('Milano Centrale', 'S01700', 45.486, 9.205, nowS + 14000),
    stop('Torino Porta Nuova', 'S00219', 45.062, 7.679, nowS + 18000)],
  polyline: [[41.901, 12.501], [43.776, 11.248], [44.506, 11.343],
    [45.486, 9.205], [45.062, 7.679]],
  position: {lat: 41.95, lon: 12.46, source: 'estimated',
    between: ['Roma Termini', 'Firenze'],
    at_station: null, progress: 0.66},
  next_stop: {name: 'Roma Termini', scheduled: hhmm(nowS + 600),
    expected: hhmm(nowS + 600)}};
function fetchStub(url) {
  const u = String(url);
  const json = o => Promise.resolve({ok: true, status: 200,
    json: async () => JSON.parse(JSON.stringify(o)),
    text: async () => '{}'});
  if (u.includes('/api/station-dots')) return json({stations: [
    {name: 'Parma', country: 'it', lat: 44.807, lon: 10.328, code: '', tier: 1, imp: 2},
    {name: 'Novara', country: 'it', lat: 45.446, lon: 8.621, code: '', tier: 3, imp: 2},
    {name: 'Modena', country: 'it', lat: 44.647, lon: 10.925, code: '', tier: 1, imp: 2}]});
  if (u.includes('/api/route')) { routeCalls++; return json(route); }
  if (u.includes('/api/nearby')) {
    nearbyCalls++;
    return json({tracked: route, others: [], total_others: 0});
  }
  if (u.includes('/api/status')) return json({source: 'demo'});
  return json({});
}
async function waitFor(fn) {
  const t0 = Date.now();
  while (Date.now() - t0 < 8000) {
    try { if (fn()) return 1; } catch (e) {}
    await sleep(15);
  }
  return -1;
}
(async () => {
  const dom = loadPage({fetch: fetchStub,
    hash: '#pane=track&mode=train&country=it&serviceId='
      + encodeURIComponent('IT:S11781:9584:1') + '&view=map'});
  const w = dom.window, d = w.document;
  await waitFor(() => /Torino/.test(
    d.getElementById('trackInfo').textContent));
  await sleep(400);
  check('poll base is 60s', w.eval('POLL_BASE_MS') === 60000,
    w.eval('POLL_BASE_MS'));
  check('nearby poll >=3min', w.eval('NEARBY_POLL_MS') >= 180000,
    w.eval('NEARBY_POLL_MS'));
  check('graph poll >=3min', w.eval('GRAPH_POLL_MS') >= 180000,
    w.eval('GRAPH_POLL_MS'));
  // Backoff when unchanged, reset on change.
  w.eval('pollDelayMs = POLL_BASE_MS');
  const d1 = w.eval('nextPollDelay(false)');
  const d2 = w.eval('nextPollDelay(false)');
  check('unchanged backs off', d1 > 60000 && d2 > d1, d1 + ',' + d2);
  check('backoff capped', (() => {
    let v = 0;
    for (let i = 0; i < 10; i++) v = w.eval('nextPollDelay(false)');
    return v <= w.eval('POLL_MAX_MS');
  })());
  check('change resets to 60s',
    w.eval('nextPollDelay(true)') === 60000);
  // Hidden tab: poll tick fetches nothing.
  const before = routeCalls;
  Object.defineProperty(d, 'hidden', {value: true, configurable: true});
  const ran = w.eval('pollTick()');
  await sleep(300);
  check('hidden tab pauses polling', ran === false
    && routeCalls === before, 'ran=' + ran + ' calls=' + routeCalls);
  Object.defineProperty(d, 'hidden', {value: false, configurable: true});
  // Visible tick revalidates tracked train only; nearby gated.
  const nbBefore = nearbyCalls;
  const ran2 = w.eval('pollTick()');
  await sleep(500);
  check('visible tick polls tracked train', ran2 === true
    && routeCalls > before, 'calls=' + routeCalls);
  check('nearby not re-polled within its interval',
    nearbyCalls === nbBefore, 'nearby=' + nearbyCalls);
  dom.window.close();
  summary('harness-polling');
})().catch(e => { console.error(e); process.exitCode = 1; });
