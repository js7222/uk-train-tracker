// UK station-view replay honesty regression (12 Dec 2026, Three
// Bridges): in replay the station board request carries a past
// at= and the server 501s ("Past boards aren't available for live
// UK data" — Darwin has no historical boards). The old code
// treated that as a fetch error and kept the stale live board on
// screen, so the map showed live ~16:00 trains parked at their
// origins while the replay clock said 10:49 — the clock advanced
// and no train ever moved. Train-view replay works (one train
// carries its real times); station-view replay cannot work
// without recorded boards, a large job James declined for now.
// Fix: in replay, UK station boards are not fetched at all when
// the source is Darwin; the panel says plainly that station
// replay isn't available and points at train replay, and any
// stale live graph is cleared. A 501 that still arrives (race,
// status not yet loaded) is handled the same way.
//
// Fixture reproduces the live case: Three Bridges, replay clock
// two hours ago, live board with two Portsmouth Harbour
// departures that the old code would have left parked on screen.
const {loadPage, check, summary, sleep} = require('./helper');
const nowMs = Date.now();
const now = new Date(nowMs);
const replayAt = new Date(nowMs - 2 * 3600 * 1000);
if (replayAt.toDateString() !== now.toDateString()) {
  replayAt.setHours(1, 0, 0, 0);
}
const REPLAY_ISO = replayAt.toISOString();
const hhmm = d => String(d.getHours()).padStart(2, '0') + ':'
  + String(d.getMinutes()).padStart(2, '0');
const LIVE_DEPS = {
  station: 'TBD', station_name: 'Three Bridges',
  generated_at: new Date(nowMs).toISOString(), source: 'darwin',
  services: [
    {service_id: '11597351THBDGS__', uid: '11597351THBDGS__',
      operator: 'Southern', scheduled: '16:12', expected: 'On time',
      destination: 'Portsmouth Harbour', destination_crs: 'PMH',
      origin: 'London Victoria', origin_crs: 'VIC', platform: '3',
      cancelled: false, delay_minutes: 0},
    {service_id: '11597347THBDGS__', uid: '11597347THBDGS__',
      operator: 'Southern', scheduled: '15:59', expected: '16:01',
      destination: 'Portsmouth Harbour', destination_crs: 'PMH',
      origin: 'London Victoria', origin_crs: 'VIC', platform: '5',
      cancelled: false, delay_minutes: 2},
  ]};
const LIVE_ARRS = {
  station: 'TBD', station_name: 'Three Bridges',
  generated_at: new Date(nowMs).toISOString(), source: 'darwin',
  services: [
    {service_id: '11597352THBDGS__', uid: '11597352THBDGS__',
      operator: 'Southern', scheduled: '16:09', expected: 'On time',
      destination: 'London Victoria', destination_crs: 'VIC',
      origin: 'Portsmouth Harbour', origin_crs: 'PMH', platform: '2',
      cancelled: false, delay_minutes: 0},
  ]};
function miniRoute(id) {
  return {service_id: id, uid: id, country: 'uk',
    origin: 'London Victoria', destination: 'Portsmouth Harbour',
    operator: 'Southern', status: 'running', delay_minutes: 0,
    stations: [], generated_at: new Date(nowMs).toISOString()};
}
function makeStub(source, boardMode) {
  const calls = {dep: 0, arr: 0, depAt: 0, arrAt: 0};
  const json = v => Promise.resolve({ok: true, status: 200,
    json: async () => JSON.parse(JSON.stringify(v)),
    text: async () => JSON.stringify(v)});
  const err501 = () => Promise.resolve({ok: false, status: 501,
    json: async () => ({error: "Past boards aren't available for live UK data"}),
    text: async () => "Past boards aren't available for live UK data"});
  // Like the real server, only a board request carrying a past
  // at= 501s; a live board succeeds.
  function fetchStub(url) {
    const u = String(url);
    if (u.includes('/api/status')) return json({source: source});
    if (u.includes('/api/departures')) {
      // Startup also loads the Live pane board with an empty
      // station; only the Three Bridges board counts here.
      if (u.includes('station=TBD')) {
        calls.dep++;
        if (u.includes('at=')) calls.depAt++;
      }
      if (boardMode === '501' && u.includes('at=')) return err501();
      return json(LIVE_DEPS);
    }
    if (u.includes('/api/arrivals')) {
      if (u.includes('station=TBD')) {
        calls.arr++;
        if (u.includes('at=')) calls.arrAt++;
      }
      if (boardMode === '501' && u.includes('at=')) return err501();
      return json(LIVE_ARRS);
    }
    if (u.includes('/api/station-dots')) return json({stations: []});
    if (u.includes('/api/network')) {
      return json({hubs: [], routes: [], zoom: 6, partial: false,
        trains: []});
    }
    if (u.includes('/api/station-routes')) return json({routes: {}});
    if (u.includes('/api/route')) {
      const m = /serviceId=([^&]*)/.exec(u);
      return json(miniRoute(m ? decodeURIComponent(m[1]) : 'x'));
    }
    if (u.includes('/api/nearby')) {
      return json({tracked: null, others: [], total_others: 0,
        partial: false, note: null});
    }
    return json({});
  }
  return {fetchStub, calls};
}
async function waitFor(fn, t) {
  const t0 = Date.now();
  while (Date.now() - t0 < (t || 15000)) {
    try { if (fn()) return true; } catch (e) { /* retry */ }
    await sleep(50);
  }
  return false;
}
const HONEST = /Replay isn’t available for station boards yet/;
const TRAIN_HINT = /Open a train to replay its journey/;
function detailsText(d) {
  return (d.getElementById('trackDetails') || {}).textContent || '';
}
function diagramStatus(d) {
  return (d.getElementById('diagramStatus') || {}).textContent || '';
}
const BASE = '#pane=track&mode=station&country=uk&station=TBD'
  + '&stationName=Three+Bridges&view=map';
const REPLAY_HASH = BASE + '&replay=' + encodeURIComponent(REPLAY_ISO)
  + '&speed=60';

(async () => {
  // A. Pre-empt path (Darwin source): replay from load. The board
  // must not even be fetched, the honest message must show, and
  // no live train may be drawn as a replay train.
  {
    const {fetchStub, calls} = makeStub('darwin', '501');
    const dom = loadPage({fetch: fetchStub, width: 800,
      hash: REPLAY_HASH});
    const w = dom.window, d = w.document;
    await waitFor(() => HONEST.test(detailsText(d)), 20000);
    await sleep(300);
    check('A. honest message shown in replay (Darwin)',
      HONEST.test(detailsText(d)), detailsText(d).slice(0, 200));
    check('A. message points at train replay',
      TRAIN_HINT.test(detailsText(d)), detailsText(d).slice(0, 200));
    check('A. no board fetch attempted in replay',
      calls.dep === 0 && calls.arr === 0,
      'dep=' + calls.dep + ' arr=' + calls.arr);
    check('A. no departures table rendered',
      !d.querySelector('#stationDepartures table'),
      'table present');
    check('A. no train triangles drawn on the map',
      d.querySelectorAll('.train-triangle').length === 0,
      'triangles=' + d.querySelectorAll('.train-triangle').length);
    check('A. diagram status says station replay is unavailable',
      /Station replay isn’t available/.test(diagramStatus(d)),
      'status=' + diagramStatus(d));
    check('A. no "Could not load" error shown',
      !/Could not load/.test(detailsText(d)), detailsText(d).slice(0, 200));
    w.close();
  }

  // B. Defensive 501 path: status says demo (so the pre-empt does
  // not fire), but the board still 501s once a past at= is sent —
  // e.g. the source was not known yet when the fetch started.
  // Load live first so loadStatus has resolved to demo, then
  // rewind; the 501 must produce the same honest message, not a
  // kept stale board.
  {
    const {fetchStub, calls} = makeStub('demo', '501');
    const dom = loadPage({fetch: fetchStub, width: 800, hash: BASE});
    const w = dom.window, d = w.document;
    await waitFor(() => !!d.querySelector('#stationDepartures table'),
      20000);
    await sleep(300);
    check('B. live board renders before rewinding (demo)',
      /Portsmouth Harbour/.test(detailsText(d)),
      detailsText(d).slice(0, 200));
    w.location.hash = REPLAY_HASH;
    await waitFor(() => HONEST.test(detailsText(d)), 20000);
    await sleep(300);
    check('B. honest message shown after a 501 in replay',
      HONEST.test(detailsText(d)), detailsText(d).slice(0, 200));
    check('B. board fetch with a past time was attempted (defensive path, not pre-empt)',
      calls.depAt > 0 && calls.arrAt > 0,
      'depAt=' + calls.depAt + ' arrAt=' + calls.arrAt);
    check('B. no departures table rendered after 501',
      !d.querySelector('#stationDepartures table'),
      'table present');
    check('B. no train triangles drawn after 501',
      d.querySelectorAll('.train-triangle').length === 0,
      'triangles=' + d.querySelectorAll('.train-triangle').length);
    w.close();
  }

  // C. Live -> replay transition: a live board is on screen, then
  // the user rewinds. The live departures must disappear and the
  // honest message must replace them — not linger underneath.
  {
    const {fetchStub, calls} = makeStub('darwin', 'live');
    const dom = loadPage({fetch: fetchStub, width: 800, hash: BASE});
    const w = dom.window, d = w.document;
    await waitFor(() => !!d.querySelector('#stationDepartures table'),
      20000);
    await sleep(300);
    check('C. live board renders before rewinding',
      /Portsmouth Harbour/.test(detailsText(d)),
      detailsText(d).slice(0, 200));
    w.location.hash = REPLAY_HASH;
    await waitFor(() => HONEST.test(detailsText(d)), 20000);
    await sleep(300);
    check('C. honest message replaces the live board in replay',
      HONEST.test(detailsText(d)), detailsText(d).slice(0, 200));
    check('C. live departures table is gone in replay',
      !d.querySelector('#stationDepartures table'),
      'table still present');
    check('C. no train triangles left on the map in replay',
      d.querySelectorAll('.train-triangle').length === 0,
      'triangles=' + d.querySelectorAll('.train-triangle').length);
    check('C. no board fetch with a past time after rewinding',
      calls.depAt === 0 && calls.arrAt === 0,
      'depAt=' + calls.depAt + ' arrAt=' + calls.arrAt);
    w.close();
  }

  // D. Live mode unaffected: a normal station view still shows
  // its boards and never shows the replay message.
  {
    const {fetchStub} = makeStub('darwin', 'live');
    const dom = loadPage({fetch: fetchStub, width: 800, hash: BASE});
    const w = dom.window, d = w.document;
    await waitFor(() => !!d.querySelector('#stationDepartures table'),
      20000);
    await sleep(300);
    check('D. live departures render',
      /Portsmouth Harbour/.test(detailsText(d)),
      detailsText(d).slice(0, 200));
    check('D. no replay message in live mode',
      !HONEST.test(detailsText(d)), detailsText(d).slice(0, 200));
    w.close();
  }

  summary('harness-uk-replay-station-honest');
})().catch(e => {
  console.log('  FAIL harness crashed :: ' + (e && e.stack || e));
  process.exitCode = 1;
});
