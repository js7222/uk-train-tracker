// Station board resilience (Lecce, 6 Dec 2026): intermittent
// "Could not load departures or arrivals" must auto-retry with
// backoff, isolate one board's failure from the other, and fall
// back to the last good (stale) board instead of an error.
const {loadPage, check, summary, sleep} = require('./helper');

const svc = (uid, destination, origin) => ({
  service_id: 'IT:S11145:' + uid + ':1796511600000', uid,
  destination, origin, origin_crs: '', destination_crs: '',
  scheduled: '14:30', expected: '14:30', delay_minutes: 0,
  platform: '1', operator: 'Trenitalia', country: 'it',
  cancelled: false, status: 'On time'});
const depBoard = {station: 'IT:S11145', station_id: 'S11145',
  station_name: 'LECCE', country: 'it', kind: 'departure',
  generated_at: new Date().toISOString(),
  services: [svc('8809', 'Milano Centrale', 'LECCE')]};
const arrBoard = {station: 'IT:S11145', station_id: 'S11145',
  station_name: 'LECCE', country: 'it', kind: 'arrival',
  generated_at: new Date().toISOString(),
  services: [svc('8808', 'LECCE', 'Milano Centrale')]};
const DOTS = [
  {name: 'Lecce', country: 'it', lat: 40.346, lon: 18.166,
   code: 'S11145', tier: 1, imp: 1},
  {name: 'Milano Centrale', country: 'it', lat: 45.486,
   lon: 9.205, code: 'S01700', tier: 1, imp: 1},
];
const json = (v, status) => ({ok: !status || status < 400,
  status: status || 200, json: async () => v,
  text: async () => JSON.stringify(v)});
function stub(handler, calls) {
  return async url => {
    const u = String(url);
    if (u.includes('station-dots')) return json({stations: DOTS});
    if (u.includes('/api/station-routes')) return json({routes: {}});
    if (u.includes('/api/europe/departures')) {
      calls.dep.push(Date.now());
      return handler('departure', calls.dep.length);
    }
    if (u.includes('/api/europe/arrivals')) {
      calls.arr.push(Date.now());
      return handler('arrival', calls.arr.length);
    }
    return json({});
  };
}
const HASH = '#pane=track&mode=station&country=it&station=S11145'
  + '&stationName=LECCE&view=line';
async function waitFor(fn, ms) {
  const end = Date.now() + (ms || 9000);
  while (Date.now() < end) {
    if (fn()) return true;
    await sleep(100);
  }
  return fn();
}

(async () => {
  // 1. Fail-then-succeed: two 502s on departures, one on
  // arrivals — auto-retry recovers, error never shown.
  {
    const calls = {dep: [], arr: []};
    const dom = loadPage({hash: HASH, width: 390, fetch: stub(
      (kind, n) => {
        if (kind === 'departure' && n <= 2) {
          return json({error: 'ViaggiaTreno HTTP 502'}, 502);
        }
        if (kind === 'arrival' && n <= 1) {
          return json({error: 'ViaggiaTreno HTTP 502'}, 502);
        }
        return json(kind === 'departure' ? depBoard : arrBoard);
      }, calls)});
    const d = dom.window.document;
    const shown = await waitFor(() =>
      /8809/.test(d.getElementById('trackDetails').textContent));
    check('fail-then-succeed: departures appear after retries',
      shown, d.getElementById('trackDetails').textContent.slice(0, 300));
    check('departures retried twice (3 attempts)',
      calls.dep.length === 3, 'dep calls=' + calls.dep.length);
    check('arrivals retried once (2 attempts)',
      calls.arr.length === 2, 'arr calls=' + calls.arr.length);
    check('no board error shown after recovery',
      !/Could not load/.test(d.getElementById('trackDetails').textContent));
    check('departures prioritised (arrivals start delayed)',
      calls.arr.length && calls.dep.length
        && calls.arr[0] - calls.dep[0] >= 250,
      'gap=' + (calls.arr[0] - calls.dep[0]));
    dom.window.close();
  }

  // 2. Departures ok, arrivals fail every attempt: partial
  // board + isolated arrivals error with diagnostic detail.
  {
    const calls = {dep: [], arr: []};
    const dom = loadPage({hash: HASH, width: 390, fetch: stub(
      kind => kind === 'departure'
        ? json(depBoard)
        : json({error: 'ViaggiaTreno HTTP 502'}, 502), calls)});
    const d = dom.window.document;
    const settled = await waitFor(() =>
      /Could not load arrivals/.test(
        d.getElementById('trackDetails').textContent), 12000);
    const text = d.getElementById('trackDetails').textContent;
    check('partial: departures shown despite arrivals failure',
      /8809/.test(text) && /Milano Centrale/.test(text),
      text.slice(0, 300));
    check('partial: arrivals error isolated, not both-boards banner',
      settled && !/Could not load departures or arrivals/.test(text),
      text.slice(0, 300));
    check('partial: error detail distinguishes upstream 502',
      /502|upstream/i.test(text), text.slice(0, 400));
    check('arrivals attempted 3 times before error',
      calls.arr.length === 3, 'arr calls=' + calls.arr.length);
    dom.window.close();
  }

  // 3. Stale fallback: good board, then refresh fails — last
  // good board stays with a "last update HH:MM" note.
  {
    const calls = {dep: [], arr: []};
    let failing = false;
    const dom = loadPage({hash: HASH, width: 390, fetch: stub(
      kind => failing
        ? json({error: 'ViaggiaTreno HTTP 502'}, 502)
        : json(kind === 'departure' ? depBoard : arrBoard), calls)});
    const w = dom.window, d = w.document;
    await waitFor(() =>
      /8809/.test(d.getElementById('trackDetails').textContent));
    // Age the cached boards past the 60s TTL, then force refresh
    // against a failing upstream.
    w.eval('boardCache.forEach(e => { e.at = Date.now() - 5*60000; })');
    failing = true;
    w.eval("showStationDetails('it','S11145','LECCE',true)");
    const noted = await waitFor(() =>
      /last update \d{2}:\d{2}/i.test(
        d.getElementById('trackDetails').textContent), 12000);
    const text = d.getElementById('trackDetails').textContent;
    check('stale: last good departures still shown', /8809/.test(text),
      text.slice(0, 300));
    check('stale: "last update HH:MM" note shown', noted,
      text.slice(0, 400));
    check('stale: no both-boards error banner',
      !/Could not load departures or arrivals/.test(text),
      text.slice(0, 300));
    dom.window.close();
  }

  summary('harness-board-resilience');
  process.exit(process.exitCode || 0);
})();
