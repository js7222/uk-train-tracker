// Selection-always-wins race (2a080aa): picking train B while
// train A's route/nearby are still in flight must never revert
// to A when the late responses land.
const {loadPage, check, summary, sleep} = require('./helper');
const nowS = Math.floor(Date.now() / 1000);
const hhmm = ts => { const d = new Date(ts * 1000);
  return String(d.getHours()).padStart(2, '0') + ':'
    + String(d.getMinutes()).padStart(2, '0'); };
const stop = (n, c, la, lo, ts) => ({name: n, code: c, country: 'it',
  lat: la, lon: lo, mapped: true, scheduled: hhmm(ts),
  expected: hhmm(ts), scheduled_ts: ts, expected_ts: ts,
  platform: '1', cancelled: false, passed: ts < nowS, is_next: false});
function mkRoute(id, uid, dest) {
  const stations = [
    stop('Venezia S.lucia', 'S02593', 45.441, 12.321, nowS - 1800),
    stop('Padova', 'S00621', 45.417, 11.880, nowS + 600),
    stop(dest, 'S01700', 45.486, 9.205, nowS + 7200)];
  return {country: 'it', service_id: id, uid: uid,
    origin: 'Venezia S.lucia', destination: dest,
    operator: 'Trenitalia', scheduled: hhmm(nowS - 1800),
    expected: hhmm(nowS - 1800), delay_minutes: 0,
    cancelled: false, status: 'running',
    generated_at: new Date(nowS * 1000).toISOString(),
    as_of_ts: nowS, unmapped_stops: 0, stations: stations,
    polyline: stations.map(s => [s.lat, s.lon]),
    position: {lat: 45.44, lon: 12.0, source: 'estimated',
      between: ['Venezia S.lucia', 'Padova'], at_station: null,
      progress: 0.4},
    next_stop: {name: 'Padova', scheduled: hhmm(nowS + 600),
      expected: hhmm(nowS + 600)}};
}
const A = mkRoute('IT:S02593:9736:1', '9736', 'Milano Centrale');
const B = mkRoute('IT:S02593:3439:1', '3439', 'Trieste Centrale');
function fetchStub(url) {
  const u = String(url);
  const json = (o, delay) => new Promise(r => setTimeout(() =>
    r({ok: true, status: 200,
      json: async () => JSON.parse(JSON.stringify(o)),
      text: async () => '{}'}), delay || 0));
  if (u.includes('/api/station-dots')) return json({stations: []});
  if (u.includes('/api/route')) {
    const id = decodeURIComponent(
      (u.split('serviceId=')[1] || '').split('&')[0]);
    // A is slow, B fast: A's response lands after B is picked.
    return id === A.service_id ? json(A, 900) : json(B, 50);
  }
  if (u.includes('/api/nearby')) {
    const id = decodeURIComponent(
      (u.split('serviceId=')[1] || '').split('&')[0]);
    const tracked = id === A.service_id ? A : B;
    return json({tracked: tracked, others: [], total_others: 0},
      id === A.service_id ? 1200 : 50);
  }
  if (u.includes('/api/status')) return json({source: 'demo'});
  return json({});
}
(async () => {
  const dom = loadPage({fetch: fetchStub,
    hash: '#pane=track&mode=train&country=it&serviceId='
      + encodeURIComponent(A.service_id) + '&view=line'});
  const w = dom.window, d = w.document;
  await sleep(250);  // A in flight, not landed
  w.eval("startTracking('it', '" + B.service_id + "')");
  await sleep(600);  // B lands
  check('picked train B displayed',
    /Trieste/.test(d.getElementById('trackInfo').textContent),
    d.getElementById('trackInfo').textContent.slice(0, 160));
  await sleep(1800);  // A's late route + nearby land
  check('late A does not revert selection',
    w.eval('trackCurrent && trackCurrent.serviceId') === B.service_id,
    w.eval('JSON.stringify(trackCurrent)'));
  check('heading still B after late A',
    /Trieste/.test(d.getElementById('trackInfo').textContent),
    d.getElementById('trackInfo').textContent.slice(0, 160));
  check('hash still B', decodeURIComponent(w.location.hash)
    .includes('3439'), w.location.hash);
  summary('harness-selection-race');
  w.close();
  process.exit(process.exitCode || 0);
})().catch(e => { console.error(e); process.exitCode = 1; });
