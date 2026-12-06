// Branches toggle (James 11:41 6 Dec 2026): Train view Map+Line.
// Off = single main line, partial-share branch trains hidden,
// same-route trains remain on the main line.
const {loadPage, check, summary, sleep} = require('./helper');
const nowS = Math.floor(Date.now() / 1000);
const hhmm = ts => { const d = new Date(ts * 1000);
  return String(d.getHours()).padStart(2, '0') + ':'
    + String(d.getMinutes()).padStart(2, '0'); };
const stop = (n, c, la, lo, ts) => ({name: n, code: c, country: 'it',
  lat: la, lon: lo, mapped: true, scheduled: hhmm(ts),
  expected: hhmm(ts), scheduled_ts: ts, expected_ts: ts,
  platform: '1', cancelled: false, passed: ts < nowS, is_next: false});
const VZ = stop('Venezia S.lucia', 'S02593', 45.441, 12.321, nowS - 1800);
const ME = stop('Venezia Mestre', 'S02589', 45.482, 12.232, nowS - 900);
const PA = stop('Padova', 'S00621', 45.417, 11.880, nowS + 600);
const VE = stop('Verona Porta Nuova', 'S00616', 45.429, 10.982, nowS + 3600);
const MI = stop('Milano Centrale', 'S01700', 45.486, 9.205, nowS + 7200);
const BO = stop('Bologna Centrale', 'S00402', 44.506, 11.343, nowS + 3600);
const NA = stop('Napoli Centrale', 'S09218', 40.852, 14.272, nowS + 14400);
function mkRoute(id, uid, origin, dest, stations) {
  return {country: 'it', service_id: id, uid: uid, origin: origin,
    destination: dest, operator: 'Trenitalia',
    scheduled: hhmm(nowS - 1800), expected: hhmm(nowS - 1800),
    delay_minutes: 0, cancelled: false, status: 'running',
    generated_at: new Date(nowS * 1000).toISOString(),
    as_of_ts: nowS, unmapped_stops: 0, stations: stations,
    polyline: stations.map(s => [s.lat, s.lon]),
    position: {lat: 45.46, lon: 12.05, source: 'estimated',
      between: ['Venezia Mestre', 'Padova'], at_station: null,
      progress: 0.3},
    next_stop: {name: 'Padova', scheduled: hhmm(nowS + 600),
      expected: hhmm(nowS + 600)}};
}
const tracked = mkRoute('IT:S02593:9736:1', '9736',
  'Venezia S.lucia', 'Milano Centrale', [VZ, ME, PA, VE, MI]);
const sameRoute = mkRoute('IT:S02593:9732:1', '9732',
  'Venezia S.lucia', 'Milano Centrale', [VZ, ME, PA, VE, MI]);
const partial = mkRoute('IT:S02593:9421:1', '9421',
  'Venezia S.lucia', 'Napoli Centrale', [
    stop('Venezia S.lucia', 'S02593', 45.441, 12.321, nowS - 7200),
    stop('Venezia Mestre', 'S02589', 45.482, 12.232, nowS - 6300),
    stop('Padova', 'S00621', 45.417, 11.880, nowS - 4500),
    stop('Bologna Centrale', 'S00402', 44.506, 11.343, nowS - 900),
    stop('Napoli Centrale', 'S09218', 40.852, 14.272, nowS + 7200)]);
// Partial train physically on its branch (Bologna -> Napoli),
// not on the shared Venezia-Padova segment.
partial.position = {lat: 42.7, lon: 12.8, source: 'estimated',
  between: ['Bologna Centrale', 'Napoli Centrale'],
  at_station: null, progress: 0.6};
const routes = {[tracked.service_id]: tracked,
  [sameRoute.service_id]: sameRoute, [partial.service_id]: partial};
const summaryOf = (r, match) => ({service_id: r.service_id,
  match: match, direction: 'same', shared_stations: 3,
  label: r.uid, country: 'it', operator: r.operator,
  origin: r.origin, destination: r.destination,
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
    others: [summaryOf(sameRoute, 'same-route'),
      summaryOf(partial, 'nearby')], total_others: 2});
  if (u.includes('/api/route')) {
    const id = decodeURIComponent(
      (u.split('serviceId=')[1] || '').split('&')[0]);
    return json(routes[id] || tracked);
  }
  if (u.includes('/api/status')) return json({source: 'demo'});
  return json({});
}
(async () => {
  const dom = loadPage({fetch: fetchStub,
    hash: '#pane=track&mode=train&country=it&serviceId='
      + encodeURIComponent(tracked.service_id)
      + '&view=line&branches=on'});
  const w = dom.window, d = w.document;
  await sleep(2500);
  const inner = () => d.getElementById('trackLineInner');
  const branchLines = () =>
    inner().querySelectorAll('.branch-line').length;
  check('branches drawn when on', branchLines() > 0,
    'branchLines=' + branchLines());
  check('partial train labelled when on',
    /9421/.test(inner().textContent), inner().textContent.slice(0, 200));
  const toggle = d.getElementById('showBranchesToggle');
  check('branches toggle present', !!toggle);
  toggle.checked = false;
  toggle.dispatchEvent(new w.Event('change', {bubbles: true}));
  await sleep(600);
  check('no branch lines when off', branchLines() === 0,
    'branchLines=' + branchLines());
  check('same-route train remains when off',
    /9732/.test(inner().textContent), inner().textContent.slice(0, 200));
  check('partial train hidden when off',
    !/9421/.test(inner().textContent), inner().textContent.slice(0, 200));
  toggle.checked = true;
  toggle.dispatchEvent(new w.Event('change', {bubbles: true}));
  await sleep(600);
  check('branches return when back on', branchLines() > 0,
    'branchLines=' + branchLines());
  summary('harness-branches');
  w.close();
  process.exit(process.exitCode || 0);
})().catch(e => { console.error(e); process.exitCode = 1; });
