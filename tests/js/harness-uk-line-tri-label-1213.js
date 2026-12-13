// Line-view triangle vs station label + zoom buttons outside the
// diagram (browser verification 00:23-00:28 GMT 13 Dec 2026,
// deployed 0c4da59).
//
// (1) The blue "your train" triangle below stop 17 slightly
// overlapped the start of the "London St Pancras (Intl)" label:
// the dot-clear shift pushes the triangle off its dot and into
// the station-label band (labels start 24px from the line, the
// shifted triangle reaches 28*lzc+3). The fix nudges the
// triangle sideways to the nearest fully clear slot (bounded
// 40px, clear of neighbouring dots too), else flips it to the
// other side of the line if that is fully clear. Where neither
// clears — at high lzc the triangle is wider than the gaps
// between dots — the covered station label is hidden instead
// (re-checked on the 1s tick, reappearing when the triangle
// moves on); its name stays in the dot title and Stops table.
// The invariant: a visible label is never covered deeper than
// a 2px graze, and a hidden label is genuinely covered.
// A <=2px graze in either dimension is the arrow's empty corner
// touching the label's edge, not a cover: the geometry
// overshoots by 2-5px, so a graze is unavoidable in the
// densest spots. The tracked triangle — the reported case —
// must be fully clear (zero box overlap) of every VISIBLE
// label.
// (2) The - / Fit / + buttons overlaid the diagram and covered
// labels/dots when panned (e.g. "St Albans" partly hidden).
// They now live in the controls row above the diagram.
//
// Fixtures are the live Bedford -> Brighton route + nearby +
// station dots from 12 Dec 2026; the clock is frozen at
// 20:17:30, when the tracked train is at Balcombe (#18), so
// its triangle is dot-cleared below the line exactly as the
// reported one was below stop 17.
const fs = require('fs');
const path = require('path');
const {loadPage, check, summary, sleep} = require('./helper');
const FX = path.join(__dirname, '..', 'fixtures');
const load = f => JSON.parse(fs.readFileSync(path.join(FX, f), 'utf8'));
const ROUTE = load('darwin-route-11587671-2013.json');
const NEARBY = load('darwin-nearby-11587671-2013.json');
const DOTS = load('station-dots-live-2026-12-12.json');
const FIXED_MS = Date.parse('2026-12-12T20:17:30Z');
const FIXED_S = FIXED_MS / 1000;
function otherRoute(summary) {
  const reverse = summary.direction === 'reverse';
  const base = ROUTE.stations;
  const firstTs = base[0].scheduled_ts;
  const lastTs = base[base.length - 1].scheduled_ts;
  const stations = (reverse ? base.slice().reverse() : base.slice())
    .map((s, i) => {
      const ts = reverse
        ? firstTs + (lastTs - base[base.length - 1 - i].scheduled_ts)
        : s.scheduled_ts;
      return {...s, scheduled_ts: ts, expected_ts: ts};
    });
  const pos = summary.position || {};
  let anchorTs = null;
  const byName = n => stations.find(x => x.name === n);
  if (pos.between && pos.between.length === 2) {
    const a = byName(pos.between[0]), b = byName(pos.between[1]);
    if (a && b) {
      anchorTs = a.scheduled_ts
        + (pos.progress || 0) * (b.scheduled_ts - a.scheduled_ts);
    }
  }
  if (anchorTs == null) {
    const at = byName(pos.at_station)
      || (summary.next_stop && byName(summary.next_stop.name))
      || stations[0];
    anchorTs = at ? at.scheduled_ts : FIXED_S;
  }
  const shift = FIXED_S - anchorTs;
  stations.forEach(x => { x.scheduled_ts += shift; x.expected_ts += shift; });
  return {service_id: summary.service_id,
    uid: summary.service_id.slice(0, 8), country: 'uk',
    origin: summary.origin, destination: summary.destination,
    operator: summary.operator, status: 'running',
    delay_minutes: summary.delay_minutes || 0, stations: stations,
    polyline: stations.filter(s => s.lat != null)
      .map(s => [s.lat, s.lon]),
    position: summary.position, next_stop: summary.next_stop,
    generated_at: ROUTE.generated_at, unmapped_stops: 0};
}
const OTHER_ROUTES = {};
NEARBY.others.forEach(o => { OTHER_ROUTES[o.service_id] = otherRoute(o); });
function mockClock(w) {
  const RealDate = w.Date;
  function MockDate(...args) {
    return args.length ? new RealDate(...args) : new RealDate(FIXED_MS);
  }
  MockDate.now = () => FIXED_MS;
  MockDate.parse = RealDate.parse;
  MockDate.UTC = RealDate.UTC;
  MockDate.prototype = RealDate.prototype;
  w.Date = MockDate;
}
function makeFetch() {
  return url => {
    const u = String(url);
    const json = v => Promise.resolve({ok: true, status: 200,
      json: async () => JSON.parse(JSON.stringify(v)),
      text: async () => JSON.stringify(v)});
    if (u.includes('/api/network')) {
      return json({hubs: [], routes: [], zoom: 6, partial: false,
        trains: []});
    }
    if (u.includes('/api/route')) {
      const id = decodeURIComponent(
        (u.split('serviceId=')[1] || '').split('&')[0]);
      if (id.indexOf('11587671') === 0) return json(ROUTE);
      if (OTHER_ROUTES[id]) return json(OTHER_ROUTES[id]);
      return json({});
    }
    if (u.includes('/api/nearby')) return json(NEARBY);
    if (u.includes('/api/station-dots')) return json(DOTS);
    if (u.includes('/api/status')) return json({source: 'darwin'});
    return json({});
  };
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
const calcPx = s => {
  const m = /([\d.]+)px/.exec(s || '');
  return m ? parseFloat(m[1]) : parseFloat(s) || 0;
};
const xDepth = (a, b) => Math.min(a.r, b.r) - Math.max(a.l, b.l);
const yDepth = (a, b) => Math.min(a.b, b.b) - Math.max(a.t, b.t);
const covers = (a, b) => xDepth(a, b) > 2 && yDepth(a, b) > 2;
const overlaps = (a, b) => xDepth(a, b) > 0 && yDepth(a, b) > 0;

async function scenario() {
  const dom = loadPage({fetch: makeFetch(), width: 390,
    hash: '#pane=track&mode=train&country=uk'
      + '&serviceId=11587671THBDGS__&view=line'});
  const w = dom.window, d = w.document;
  mockClock(w);
  await waitFor(() => {
    const inner = d.getElementById('trackLineInner');
    return inner
      && inner.querySelectorAll('.line-train-tracked').length >= 1
      && inner.querySelectorAll('.line-label').length >= 3;
  }, 30000);
  await sleep(400);
  return {dom, w, d};
}
function measure(w, d) {
  const inner = d.getElementById('trackLineInner');
  let z = 1;
  try { z = w.lineZoomLzc() || 1; } catch (e) { z = 1; }
  const tris = [...inner.querySelectorAll(
    '.line-train-tracked,.line-train')].map(el => {
    const half = (el.className.includes('tracked') ? 10 : 7.5) * z;
    const x = parseFloat(el.style.left), y = parseFloat(el.style.top);
    return {sid: el.dataset.serviceId || '',
      tracked: el.className.includes('tracked'),
      l: x - half, r: x + half, t: y - half, b: y + half};
  });
  const labels = [...inner.querySelectorAll(
    '.line-label,.branch-label,.line-row-label')].map(el => {
    // Planned labels use calc(Npx*--lzc) widths (scale with
    // the current zoom); branch route labels use plain px.
    const eff = s => {
      const px = calcPx(s);
      return (s || '').indexOf('calc') >= 0 ? px * z : px;
    };
    return {text: el.textContent,
      hidden: el.style.display === 'none',
      l: parseFloat(el.style.left), t: parseFloat(el.style.top),
      r: parseFloat(el.style.left) + eff(el.style.width),
      b: parseFloat(el.style.top) + eff(el.style.height)};
  });
  return {tris, labels, z};
}
function checkCovers(tag, w, d) {
  const {tris, labels, z} = measure(w, d);
  const bad = [];
  tris.forEach(t => labels.forEach(lb => {
    if (!lb.hidden && covers(t, lb)) {
      bad.push((t.tracked ? 'TRACKED ' : '') + t.sid.slice(0, 8)
        + ' covers "' + lb.text + '" ('
        + xDepth(t, lb).toFixed(1) + 'x' + yDepth(t, lb).toFixed(1)
        + 'px)');
    }
  }));
  check(tag + ': no visible label is covered by a triangle '
    + '(deeper than a 2px graze) [' + tris.length + ' tris, '
    + labels.length + ' labels, '
    + labels.filter(l => l.hidden).length + ' hidden, lzc='
    + z.toFixed(2) + ']',
    bad.length === 0, bad.slice(0, 4).join('; '));
  // Hiding must be justified: a hidden label is genuinely
  // covered by a triangle (not hidden by mistake).
  const unjust = labels.filter(lb => lb.hidden
    && !tris.some(t => covers(t, lb))).map(lb => lb.text);
  check(tag + ': every hidden label is genuinely covered',
    unjust.length === 0, unjust.slice(0, 3).join('; '));
  const tracked = tris.find(t => t.tracked);
  const trackedBad = [];
  if (tracked) labels.forEach(lb => {
    if (!lb.hidden && overlaps(tracked, lb)) {
      trackedBad.push('"' + lb.text + '" ('
        + xDepth(tracked, lb).toFixed(1) + 'x'
        + yDepth(tracked, lb).toFixed(1) + 'px)');
    }
  });
  check(tag + ': tracked triangle fully clear of every visible label',
    tracked && trackedBad.length === 0,
    tracked ? trackedBad.slice(0, 3).join('; ') : 'no tracked triangle');
}
(async () => {
  const {dom, w, d} = await scenario();
  const inner = () => d.getElementById('trackLineInner');
  // (2) Zoom buttons outside the diagram.
  const controls = d.getElementById('lineZoomControls');
  const diagram = d.getElementById('trackDiagram');
  const trackControls = d.getElementById('trackControls');
  check('line zoom controls are not inside the diagram',
    !!controls && !!diagram && !diagram.contains(controls));
  check('line zoom controls sit in the controls row',
    !!controls && !!trackControls && trackControls.contains(controls));
  check('line zoom controls visible in line view',
    controls && controls.style.display === 'inline-flex',
    controls && controls.style.display);
  const mapZoom = d.getElementById('mapZoomControls');
  check('map zoom controls hidden in line view',
    !!mapZoom && mapZoom.style.display === 'none',
    mapZoom && mapZoom.style.display);
  // (1) Default zoom.
  checkCovers('default zoom', w, d);
  // (1) Zoomed out twice: labels widen (counter-scaled) and
  // the dot-clear shift grows with lzc, so the same geometry
  // must hold there too.
  const scale0 = parseFloat(inner().dataset.zoomScale || '1');
  d.getElementById('lineZoomOutBtn').click();
  await sleep(500);
  d.getElementById('lineZoomOutBtn').click();
  // Zooming re-scales without re-rendering, so the hide of a
  // covered label waits for the 1s position tick.
  await sleep(1300);
  const scale2 = parseFloat(inner().dataset.zoomScale || '1');
  check('zoom out twice decreases scale',
    scale2 < scale0, scale0 + ' -> ' + scale2);
  checkCovers('zoomed out twice', w, d);
  // (2) The buttons still drive the diagram zoom.
  d.getElementById('lineZoomInBtn').click();
  await sleep(500);
  check('zoom in via controls button increases scale',
    parseFloat(inner().dataset.zoomScale || '1') > scale2,
    inner().dataset.zoomScale + ' vs ' + scale2);
  d.getElementById('lineFitBtn').click();
  await sleep(500);
  check('fit resets near fit scale',
    parseFloat(inner().dataset.zoomScale || '1') <= 1.0,
    inner().dataset.zoomScale + ' vs ' + scale0);
  // (2) Back in Map view the line controls hide and the map
  // controls return.
  d.getElementById('mapViewBtn').click();
  await sleep(800);
  check('line zoom controls hidden in map view',
    controls.style.display === 'none', controls.style.display);
  check('map zoom controls shown in map view',
    !!mapZoom && mapZoom.style.display !== 'none',
    mapZoom && mapZoom.style.display);
  summary('line-tri-label-1213');
  w.close();
})();
