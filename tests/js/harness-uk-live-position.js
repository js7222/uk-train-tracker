// UK live-position staleness regression (12 Dec 2026, 11597350
// London Victoria -> Portsmouth Harbour, departing 15:05):
// checked at ~15:15 the header still read "Train is at London
// Victoria · Departs London Victoria 15:05 · On time" with
// "Estimated position · Updated 14:58:32" — the train had left
// 10 minutes earlier and its next stop was East Croydon 15:22,
// yet the displayed position and its timestamp were frozen at
// 14:58, about 17 minutes stale.
//
// Root cause (client): in live mode updateTrackInfo used the
// server's position, which is frozen at fetch time, and only
// re-rendered when a new payload arrived — nothing advanced
// it between polls (60-240 s backoff), and the map triangle
// already derived its position from the clock via
// displayPosition, so map and header disagreed. Fix: the
// header also derives an estimated position from the clock,
// a 1 s live tick re-renders it, and data older than 5 minutes
// says "waiting for an update" instead of looking fresh.
//
// Fixture reproduces the live payload: server position frozen
// at Victoria, generated_at 17 minutes ago, departure 10
// minutes ago, next stop East Croydon in 7 minutes.
const {loadPage, check, summary, sleep} = require('./helper');
const nowS = Math.floor(Date.now() / 1000);
const nowMs = nowS * 1000;
const hhmm = ts => { const d = new Date(ts * 1000);
  return String(d.getHours()).padStart(2, '0') + ':'
    + String(d.getMinutes()).padStart(2, '0'); };
const hhmmss = ts => { const d = new Date(ts * 1000);
  return hhmm(ts) + ':'
    + String(d.getSeconds()).padStart(2, '0'); };
const ST = {
  VIC: {name: 'London Victoria', code: 'VIC', lat: 51.495, lon: -0.144},
  ECR: {name: 'East Croydon', code: 'ECR', lat: 51.375, lon: -0.093},
  GTW: {name: 'Gatwick Airport', code: 'GTW', lat: 51.157, lon: -0.161},
  TBD: {name: 'Three Bridges', code: 'TBD', lat: 51.117, lon: -0.164},
  HRH: {name: 'Horsham', code: 'HRH', lat: 51.0656, lon: -0.3204},
  PMH: {name: 'Portsmouth Harbour', code: 'PMH', lat: 50.797, lon: -1.108},
};
const CODES = ['VIC', 'ECR', 'GTW', 'TBD', 'HRH', 'PMH'];
// Departed 10 min ago; East Croydon in 7 min; Harbour in ~2 h.
const OFFSETS = [-600, 420, 1200, 1800, 2700, 6300];
const GEN_S = nowS - 1020;  // data built 17 minutes ago
function trackedRoute() {
  const stations = CODES.map((code, k) => {
    const s = ST[code];
    const sched = nowS + OFFSETS[k];
    return {...s, scheduled: hhmm(sched), expected: hhmm(sched),
      scheduled_ts: sched, expected_ts: sched,
      delay_minutes: 0, platform: '17', mapped: true};
  });
  return {service_id: '11597350VICTRIC_', uid: '11597350VICTRIC_',
    country: 'uk', origin: 'London Victoria',
    destination: 'Portsmouth Harbour', operator: 'Southern',
    status: 'running', delay_minutes: 0, stations,
    polyline: stations.map(s => [s.lat, s.lon]),
    // Server position frozen at the origin, as in the live bug.
    position: {lat: ST.VIC.lat, lon: ST.VIC.lon,
      source: 'estimated', between: null,
      at_station: 'London Victoria'},
    next_stop: stations[1],
    generated_at: new Date(GEN_S * 1000).toISOString()};
}
const TRACKED = trackedRoute();
const DOTS = Object.values(ST).map(s => ({name: s.name, country: 'uk',
  lat: s.lat, lon: s.lon, code: s.code, tier: 2, imp: 3}));
let failRoute = false;
function fetchStub(url) {
  const u = String(url);
  const json = v => Promise.resolve({ok: true, status: 200,
    json: async () => JSON.parse(JSON.stringify(v)),
    text: async () => JSON.stringify(v)});
  if (u.includes('/api/network')) {
    return json({hubs: [], routes: [], zoom: 6, partial: false,
      trains: []});
  }
  if (u.includes('/api/route')) {
    if (failRoute) return Promise.reject(new Error('Request timed out'));
    return json(TRACKED);
  }
  if (u.includes('/api/nearby')) {
    return json({tracked: TRACKED, others: [], total_others: 0,
      partial: false, note: null});
  }
  if (u.includes('/api/station-dots')) return json({stations: DOTS});
  if (u.includes('/api/status')) return json({source: 'darwin'});
  return json({});
}
async function waitFor(fn, t) {
  const t0 = Date.now();
  while (Date.now() - t0 < (t || 15000)) {
    try { if (fn()) return true; } catch (e) { /* retry */ }
    await sleep(50);
  }
  return false;
}
function infoHtml(d) {
  return (d.getElementById('trackInfo') || {}).innerHTML || '';
}

(async () => {
  const dom = loadPage({fetch: fetchStub, width: 800,
    hash: '#pane=track&mode=train&country=uk'
      + '&serviceId=11597350VICTRIC_&view=map'});
  const w = dom.window, d = w.document;
  await waitFor(() => /Train is/.test(infoHtml(d)), 20000);
  await sleep(300);

  // 1. Ten minutes after departure the header must NOT say the
  // train is still at Victoria, even though the server position
  // in the payload is frozen there (old code: "Train is at
  // London Victoria · running").
  let html = infoHtml(d);
  check('header says between Victoria and East Croydon, 10 min after departure',
    /between London Victoria and East Croydon/.test(html),
    'info=' + html.replace(/<[^>]+>/g, ' ').slice(0, 200));
  check('header does not say "Train is at London Victoria" after departure',
    !/Train is at London Victoria/.test(html),
    'info=' + html.replace(/<[^>]+>/g, ' ').slice(0, 200));
  check('header next stop is East Croydon',
    /Next stop:.*East Croydon/.test(html),
    'info=' + html.replace(/<[^>]+>/g, ' ').slice(0, 200));

  // 2. "Updated" still honestly shows when the DATA was fetched.
  check('"Updated" shows the payload generated_at time',
    html.includes('Updated ' + hhmmss(GEN_S)),
    'info=' + html.replace(/<[^>]+>/g, ' ').slice(0, 200));

  // 3. Data 17 minutes old says so plainly.
  check('17-minute-old data says "waiting for an update"',
    /waiting for an update/.test(html),
    'info=' + html.replace(/<[^>]+>/g, ' ').slice(0, 200));

  // 4. The clock-derived position advances with the clock:
  // progress 2 minutes later is further along the same leg.
  const p0 = w.positionAt(TRACKED, nowMs);
  const p1 = w.positionAt(TRACKED, nowMs + 120000);
  check('position progress advances as the clock advances',
    p1 && p0 && p1.progress > p0.progress,
    'p0=' + (p0 && p0.progress) + ' p1=' + (p1 && p1.progress));
  check('position stays between Victoria and East Croydon over those 2 minutes',
    p0 && p1 && p0.between && p1.between
      && p0.between[0] === 'London Victoria'
      && p0.between[1] === 'East Croydon'
      && p1.between[0] === 'London Victoria'
      && p1.between[1] === 'East Croydon',
    'p0=' + JSON.stringify(p0 && p0.between)
      + ' p1=' + JSON.stringify(p1 && p1.between));

  // 5. Before departure the header honestly says so: render at
  // one minute before departure and check, then let the live
  // 1 s tick put it back to the running text.
  w.updateTrackInfo(TRACKED, nowMs - 660000);
  html = infoHtml(d);
  check('one minute before departure the header says at Victoria, departs 15:05',
    /Train is at London Victoria/.test(html)
      && /Departs.*London Victoria/.test(html),
    'info=' + html.replace(/<[^>]+>/g, ' ').slice(0, 200));
  check('before departure it does not claim "running"',
    !/· running/.test(html),
    'info=' + html.replace(/<[^>]+>/g, ' ').slice(0, 200));

  // 6. The 1 s live tick re-renders the header from the clock
  // with no new payload: force the pre-departure text, tick,
  // and the running text must come back.
  w.updateTrackInfo(TRACKED, nowMs - 660000);
  check('pre-departure text forced before tick',
    /Train is at London Victoria/.test(infoHtml(d)));
  check('tickLiveTrack exists (1 s live tick)',
    typeof w.tickLiveTrack === 'function');
  if (typeof w.tickLiveTrack === 'function') w.tickLiveTrack();
  html = infoHtml(d);
  check('tickLiveTrack restores the running "between" text',
    /between London Victoria and East Croydon/.test(html),
    'info=' + html.replace(/<[^>]+>/g, ' ').slice(0, 200));

  // 7. Fresh data (under 5 minutes old) shows no waiting note.
  const fresh = trackedRoute();
  fresh.generated_at = new Date((nowS - 60) * 1000).toISOString();
  w.updateTrackInfo(fresh, nowMs);
  html = infoHtml(d);
  check('fresh data shows no "waiting for an update"',
    !/waiting for an update/.test(html),
    'info=' + html.replace(/<[^>]+>/g, ' ').slice(0, 200));
  check('fresh data still shows the between text',
    /between London Victoria and East Croydon/.test(html),
    'info=' + html.replace(/<[^>]+>/g, ' ').slice(0, 200));

  // 8. No regression for a genuinely live position (Belgium):
  // the server position is used, labelled "Live position".
  const liveStations = CODES.slice(0, 2).map((code, k) => {
    const s = ST[code];
    const sched = nowS + OFFSETS[k];
    return {...s, scheduled: hhmm(sched), expected: hhmm(sched),
      scheduled_ts: sched, expected_ts: sched,
      delay_minutes: 0, platform: '1', mapped: true};
  });
  const liveRoute = {service_id: 'BE-123', uid: 'BE-123',
    country: 'be', origin: 'London Victoria',
    destination: 'East Croydon', operator: 'SNCB',
    status: 'running', delay_minutes: 0, stations: liveStations,
    polyline: liveStations.map(s => [s.lat, s.lon]),
    position: {lat: ST.ECR.lat, lon: ST.ECR.lon,
      source: 'live', between: null, at_station: 'East Croydon'},
    next_stop: liveStations[1],
    generated_at: new Date((nowS - 30) * 1000).toISOString()};
  w.updateTrackInfo(liveRoute, nowMs);
  html = infoHtml(d);
  check('live-source position is labelled "Live position"',
    /Live position/.test(html),
    'info=' + html.replace(/<[^>]+>/g, ' ').slice(0, 200));
  check('live-source position uses the server station',
    /Train is at East Croydon/.test(html),
    'info=' + html.replace(/<[^>]+>/g, ' ').slice(0, 200));

  // 9. The 1 s tick must not erase a refresh-failure notice:
  // the notice lives inside #trackInfo, which the tick rebuilds
  // every second. Force a failing refresh, then check the amber
  // "Updating…" notice is still there after a tick has fired.
  failRoute = true;
  w.eval('loadRoute(false,true)');
  await waitFor(() => {
    const n = d.getElementById('trackRefreshError');
    return n && /Updating/.test(n.textContent);
  }, 8000);
  let notice = d.getElementById('trackRefreshError');
  check('failed refresh shows amber "Updating…" notice',
    !!notice && /Updating/.test(notice.textContent),
    notice && notice.textContent);
  await sleep(1600);  // at least one 1 s live tick
  notice = d.getElementById('trackRefreshError');
  check('notice survives the 1 s live tick',
    !!notice && /Updating/.test(notice.textContent),
    notice ? notice.textContent : 'notice gone');

  // 10. Leg progress is visible and advances (11608182
  // Victoria -> Ramsgate, 12 Dec 2026): the header was
  // word-identical for a whole 16-minute leg while the tick
  // fired — "between A and B · Next stop: B 15:56" — so a user
  // watching for two minutes saw nothing move, and "Updated"
  // (the data fetch time) stayed put under the 60-240 s poll
  // backoff. The header must now show leg progress that moves.
  failRoute = false;
  check('legProgressAt exists', typeof w.legProgressAt === 'function');
  const leg0 = w.legProgressAt(TRACKED, nowMs);
  const leg5 = w.legProgressAt(TRACKED, nowMs + 300000);
  check('leg progress fraction advances over 5 min on the same leg',
    leg0 && leg5 && leg5.frac > leg0.frac,
    'leg0=' + JSON.stringify(leg0) + ' leg5=' + JSON.stringify(leg5));
  check('minutes left shrink over 5 min on the same leg',
    leg0 && leg5 && leg5.minsLeft < leg0.minsLeft,
    'leg0=' + JSON.stringify(leg0) + ' leg5=' + JSON.stringify(leg5));
  check('no leg progress before departure',
    w.legProgressAt(TRACKED, nowMs - 660000) === null);
  w.updateTrackInfo(TRACKED, nowMs);
  html = infoHtml(d);
  const pct = m => { const x = /about (\d+)% of the way there/.exec(m);
    return x ? parseInt(x[1], 10) : null; };
  check('header shows leg progress text mid-leg',
    pct(html) != null && /min to go/.test(html),
    'info=' + html.replace(/<[^>]+>/g, ' ').slice(0, 240));
  // The live 1 s tick in Map view must visibly advance the
  // progress text with no new payload: wait ~12 s (the 17-min
  // leg moves ~1% per 10 s) and the % must differ.
  const pct0 = pct(html);
  await sleep(12500);
  html = infoHtml(d);
  check('header progress % advances under the live 1 s tick in Map view',
    pct(html) != null && pct(html) !== pct0,
    'pct0=' + pct0 + ' pctNow=' + pct(html)
      + ' info=' + html.replace(/<[^>]+>/g, ' ').slice(0, 240));
  check('header still says between Victoria and East Croydon after the wait',
    /between London Victoria and East Croydon/.test(html),
    'info=' + html.replace(/<[^>]+>/g, ' ').slice(0, 200));

  // 11. Details rebuilt from the last board row (11600218
  // Victoria -> Littlehampton, 12 Dec 2026): the train had
  // dropped off its origin board, so the route rebuild failed
  // and "Updated" froze at 15:41:45. The payload now carries
  // details_stale with a FRESH generated_at — the header must
  // say the times are as of the last board row instead of
  // letting the fresh "Updated" pose as live data, and must
  // NOT say "waiting for an update" (a refresh did happen).
  const staleAsOf = new Date((nowS - 900) * 1000).toISOString();
  const staleTracked = {...TRACKED,
    generated_at: new Date(nowS * 1000).toISOString(),
    details_stale: true, details_as_of: staleAsOf};
  w.updateTrackInfo(staleTracked, nowMs);
  html = infoHtml(d);
  const asOfHm = staleAsOf.slice(11, 16);
  check('stale-details header says live updates unavailable',
    /live updates unavailable/.test(html),
    'info=' + html.replace(/<[^>]+>/g, ' ').slice(0, 240));
  check('stale-details header gives the last-board-row time',
    html.includes('times as of ' + asOfHm),
    'info=' + html.replace(/<[^>]+>/g, ' ').slice(0, 240));
  check('stale-details header does not say waiting for an update',
    !/waiting for an update/.test(html),
    'info=' + html.replace(/<[^>]+>/g, ' ').slice(0, 240));
  check('stale-details header still shows the fresh Updated time',
    html.includes('Updated ' + hhmmss(nowS)),
    'info=' + html.replace(/<[^>]+>/g, ' ').slice(0, 240));

  summary('harness-uk-live-position');
  dom.window.close();
})();
