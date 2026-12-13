// Sutton -> London Bridge corridor, dots failures, 12 Dec 2026.
//
// Fresh-load live verification 22:53-22:57 GMT showed the
// Norwood Junction -> London Bridge leg as a straight chord
// for four minutes, although the corridor code and the live
// dots payload both bend it through Sydenham. The live cause
// was the no-dots degradation: with no dots dataset the
// corridor expands to stop-to-stop chords, drawn as confident
// solid lines, and the dots-heal gave up after 12 attempts
// (~2 min) while the poll tick backed off to 240s — so a
// deploy restart could strand a chord on screen for minutes.
// The fixes, all tested here against the live-captured
// payloads:
//   (1) a leg expanded with no dots draws DASHED (approximate),
//       never as a confident solid chord;
//   (2) the dots-heal retries uncapped while the train is
//       displayed, so the bend appears as soon as the dots
//       land;
//   (3) a session-cached dots dataset is revalidated against
//       the server's ``version`` — a tab that cached pre-seed
//       dots (which bend the leg west via Denmark Hill) heals
//       itself to the Sydenham bend instead of keeping the
//       old corridor for the session.
//
// Fixtures are the live Sutton route (11597496, identical
// 10-stop pattern to 11597504) and the live dots captured
// 12 Dec 2026, plus the pre-seed dots fixture for (3).
const fs = require('fs');
const path = require('path');
const {loadPage, check, summary, sleep} = require('./helper');
const FX = path.join(__dirname, '..', 'fixtures');
const load = f => JSON.parse(fs.readFileSync(path.join(FX, f), 'utf8'));
const ROUTES = load('darwin-sutton-routes-2031.json').routes;
const ROUTE = ROUTES['11597496SUTTON__'];
ROUTE.service_id = '11597504SUTTON__';
ROUTE.uid = '11597504';
const DOTS_LIVE = load('station-dots-live-2026-12-12-2150.json');
const DOTS_OLD = load('station-dots-sutton-2031.json');
const SYDENHAM = [51.42646, -0.05315];
const NWD = [51.39717, -0.0747];
const LBG = [51.505, -0.086];
const FIXED_MS = Date.parse('2026-12-12T22:56:00Z');
function mockClock(w, fixedMs) {
  const RealDate = w.Date;
  function MockDate(...args) {
    return args.length ? new RealDate(...args) : new RealDate(fixedMs);
  }
  MockDate.now = () => fixedMs;
  MockDate.parse = RealDate.parse;
  MockDate.UTC = RealDate.UTC;
  MockDate.prototype = RealDate.prototype;
  w.Date = MockDate;
}
function waitFor(fn, t) {
  const t0 = Date.now();
  const poll = async () => {
    while (Date.now() - t0 < (t || 30000)) {
      try { if (fn()) return true; } catch (e) { /* retry */ }
      await sleep(100);
    }
    return false;
  };
  return poll();
}
function polylines(w) {
  const map = w.ensureTrackMap();
  const out = [];
  const walk = layer => {
    if (layer && layer.getLatLngs && !layer.getLatLng) {
      const ll = layer.getLatLngs();
      const flat = (Array.isArray(ll[0]) ? ll.flat() : ll);
      out.push({pts: flat.map(p => [p.lat, p.lng]),
        cls: (layer.options && layer.options.className) || '',
        weight: layer.options && layer.options.weight,
        dash: (layer.options && layer.options.dashArray) || ''});
    }
    if (layer && layer.eachLayer) layer.eachLayer(walk);
  };
  map.eachLayer(walk);
  return out;
}
function minDistTo(pts, latlon) {
  let best = Infinity;
  pts.forEach(p => {
    const d = Math.hypot(p[0] - latlon[0], p[1] - latlon[1]);
    if (d < best) best = d;
  });
  return best;
}
const near = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]) < 0.01;
function makeFetch({dotsFailMs, dotsVersion}) {
  const t0 = Date.now();
  return url => {
    const u = String(url);
    const json = v => Promise.resolve({ok: true, status: 200,
      json: async () => JSON.parse(JSON.stringify(v)),
      text: async () => JSON.stringify(v)});
    if (u.includes('/api/station-dots')) {
      if (dotsFailMs && Date.now() - t0 < dotsFailMs) {
        return Promise.resolve({ok: false, status: 502,
          json: async () => ({error: 'bad gateway'}),
          text: async () => '{"error":"bad gateway"}'});
      }
      return json({...DOTS_LIVE, version: dotsVersion || 'live-2150'});
    }
    if (u.includes('/api/route')) return json(ROUTE);
    if (u.includes('/api/service')) return json(ROUTE);
    if (u.includes('/api/status')) return json({source: 'darwin'});
    if (u.includes('/api/network')) {
      return json({hubs: [], routes: [], zoom: 6, partial: false,
        trains: []});
    }
    if (u.includes('/api/watchlist')) return json({trains: []});
    if (u.includes('/api/nearby')) return json({trains: [], others: []});
    if (u.includes('/api/station-routes')) return json({routes: {}});
    return json({});
  };
}
function loadSutton(opts) {
  const dom = loadPage({fetch: makeFetch(opts || {}),
    width: 390, height: 420,
    hash: '#pane=track&mode=train&country=uk'
      + '&serviceId=11597504&view=map',
    sessionStorageSeed: (opts && opts.seed) || undefined});
  const w = dom.window;
  mockClock(w, FIXED_MS);
  return dom;
}

async function dashedNoDotsScenario() {
  const tag = 'sutton no-dots dashed';
  // Dots fail for the whole page life (a restarting server).
  const dom = loadSutton({dotsFailMs: 60000});
  const w = dom.window;
  await sleep(8000);
  const lines = polylines(w).filter(l => l.weight === 4);
  const dashed = lines.filter(l => l.dash);
  const solid = lines.filter(l => !l.dash);
  check(tag + ': main line draws dashed while dots are absent ('
    + lines.length + ' segments)',
    lines.length > 0 && solid.length === 0,
    'dashed=' + dashed.length + ' solid=' + solid.length);
  const chord = lines.filter(l =>
    l.pts.some(p => near(p, NWD)) && l.pts.some(p => near(p, LBG)));
  check(tag + ': Norwood->London Bridge chord is dashed, not solid',
    chord.length > 0 && chord.every(l => !!l.dash),
    'chord segments=' + chord.length);
  dom.window.close();
}

async function healRecoveryScenario() {
  const tag = 'sutton dots heal 60s';
  // Dots fail for 60s (past the old heal's useful span), then
  // land: the bend must appear within 30s of the dots
  // arriving, without waiting for a poll tick.
  const dom = loadSutton({dotsFailMs: 60000});
  const w = dom.window;
  await sleep(8000);
  const chordBefore = polylines(w).filter(l => l.weight === 4)
    .some(l => l.pts.some(p => near(p, NWD))
      && l.pts.some(p => near(p, LBG))
      && l.pts.every(p => minDistTo([p], SYDENHAM) > 0.01));
  check(tag + ': chorded while dots are absent', chordBefore,
    'no chord found before the dots land');
  const ok = await waitFor(() => {
    try {
      const lines = polylines(w);
      return lines.some(l => minDistTo(l.pts, SYDENHAM) < 0.01);
    } catch (e) { return false; }
  }, 95000);
  const lines = polylines(w);
  const best = lines.length
    ? Math.min(...lines.map(l => minDistTo(l.pts, SYDENHAM)))
    : Infinity;
  check(tag + ': line bends through Sydenham within 30s of the '
    + 'dots landing (ready=' + ok + ')',
    best < 0.01, 'closest ' + best.toFixed(4) + ' deg');
  dom.window.close();
}

async function staleDotsRevalidateScenario() {
  const tag = 'sutton stale dots revalidate';
  // The tab cached the pre-seed dots (no Sydenham-line
  // stations: the old corridor bends west via Denmark Hill),
  // in the OLD session-cache format (a bare array, no
  // version). The server now serves the seeded dots with a
  // new version: the background revalidation must swap them
  // in and bend the leg through Sydenham, instead of keeping
  // the stale corridor for the session. Seeded in the old
  // format on purpose: the old code accepts it and never
  // revalidates, so this fails on old code.
  const dom = loadSutton({dotsFailMs: 0, dotsVersion: 'live-2150',
    seed: {'stationDotsV2':
      JSON.stringify(DOTS_OLD.stations)}});
  const w = dom.window;
  const ok = await waitFor(() => {
    try {
      const lines = polylines(w);
      return lines.some(l => minDistTo(l.pts, SYDENHAM) < 0.01);
    } catch (e) { return false; }
  }, 30000);
  const lines = polylines(w);
  const best = lines.length
    ? Math.min(...lines.map(l => minDistTo(l.pts, SYDENHAM)))
    : Infinity;
  check(tag + ': stale session dots revalidate to the Sydenham '
    + 'bend (ready=' + ok + ')',
    best < 0.01, 'closest ' + best.toFixed(4) + ' deg');
  dom.window.close();
}

(async () => {
  await dashedNoDotsScenario();
  await healRecoveryScenario();
  await staleDotsRevalidateScenario();
  summary('harness-uk-sutton-dots-1212');
})();
