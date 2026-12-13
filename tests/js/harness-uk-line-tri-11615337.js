// Line-view tracked triangle misplaced stops ahead + train label
// clipped at the viewport edge (browser verification 01:09-01:10
// GMT 13 Dec 2026, deployed 781d0f8).
//
// Bedford -> Brighton Thameslink 11615337: the heading and Stops
// table said "Train is at London St Pancras (Intl)" (stop 17,
// expected 01:10, position updated 01:09:18), but the blue "your
// train" triangle sat below stop 21 (Purley) — about four stops
// ahead — at default zoom, zoomed out twice, and after Fit.
//
// Root cause, proven with the live payload as fixture (see the
// numbers in the checks below):
// (1) The spread grouping used a SIGNED x difference
// (`p.x - last.x < 24`) while the list is sorted by (y, x).
// The tracked triangle is dot-clear-shifted below the line
// (y=138) while the other same-route triangles sit at y=135.5,
// so it sorts AFTER them; its x (442 after the dot-clear
// nudge) is far to the LEFT of the last group member (600),
// and -158 < 24 passed, grouping it with trains 100px+ away.
// The spread then dragged it to the group's slot: +89px at
// fit (x=555), +124px zoomed out twice (x=590), +111px after
// Fit (x=577) — 3.2-4.4 stops ahead of stop 17 (x=466).
// The same false grouping also dragged 11628566 from Three
// Bridges (#24, x=662) to x=543. Fix: absolute x distance.
// (2) The dot-clear sideways nudge was capped at 40px, which
// at 28px stop spacing is 1.4 stops — enough to put the
// triangle visibly closer to the next stop than its own. It is
// now capped at half the gap to the nearest stop on the same
// line (14px here); if no slot clears inside the cap, the
// flip — or the tick hiding the covered label — takes over,
// and the triangle stays on its own stop.
// (3) Minor: at Fit the 11612496 train label was partly
// clipped at the viewport's left edge (the view centres on the
// tracked train, so a label left of the window is cut). Train
// labels are now clamped into the visible window on the 1s
// tick when their triangle is itself visible.
//
// Fixtures are the live Bedford -> Brighton route + nearby from
// 13 Dec 2026 01:09; the clock is frozen at 01:09:18, when the
// tracked train is at St Pancras (#17).
const fs = require('fs');
const path = require('path');
const {loadPage, check, summary, sleep} = require('./helper');
const FX = path.join(__dirname, '..', 'fixtures');
const load = f => JSON.parse(fs.readFileSync(path.join(FX, f), 'utf8'));
const ROUTE = load('darwin-route-11615337-0109.json');
const NEARBY = load('darwin-nearby-11615337-0109.json');
const DOTS = load('station-dots-live-2026-12-12.json');
const FIXED_MS = Date.parse('2026-12-13T01:09:18Z');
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
      if (id.indexOf('11615337') === 0) return json(ROUTE);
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
const px = s => { const m = /([\d.]+)px/.exec(s || ''); return m ? parseFloat(m[1]) : parseFloat(s) || 0; };
const effW = (s, z) => px(s) * ((s || '').indexOf('calc') >= 0 ? z : 1);

function measure(w, d) {
  const inner = d.getElementById('trackLineInner');
  let z = 1;
  try { z = w.lineZoomLzc() || 1; } catch (e) { z = 1; }
  const stops = [...inner.querySelectorAll('.line-dot')]
    .filter(el => /^\d+$/.test((el.textContent || '').trim()))
    .map(el => ({n: (el.textContent || '').trim(),
      x: px(el.style.left), y: px(el.style.top)}));
  const tris = [...inner.querySelectorAll('.line-train-tracked,.line-train')]
    .map(el => ({sid: (el.dataset.serviceId || '').slice(0, 8),
      tracked: el.className.includes('tracked'),
      x: px(el.style.left), y: px(el.style.top)}));
  const labels = [...inner.querySelectorAll('.line-train-label')]
    .map(el => ({sid: (el.dataset.serviceId || '').slice(0, 8),
      text: el.textContent, l: px(el.style.left),
      r: px(el.style.left) + effW(el.style.width, z),
      hidden: el.style.display === 'none'}));
  const stationLabels = [...inner.querySelectorAll('.line-label')]
    .map(el => ({text: el.textContent,
      l: px(el.style.left), t: px(el.style.top),
      r: px(el.style.left) + effW(el.style.width, z),
      b: px(el.style.top) + effW(el.style.height, z),
      hidden: el.style.display === 'none'}));
  // Visible window in diagram px, from the transform.
  const m = /translate\((-?[\d.]+)px,\s*(-?[\d.]+)px\)\s*scale\(([\d.]+)\)/
    .exec(inner.style.transform || '');
  const win = m ? {left: -parseFloat(m[1]) / parseFloat(m[3]),
    right: (-parseFloat(m[1]) + 390) / parseFloat(m[3])} : null;
  return {stops, tris, labels, stationLabels, win, z};
}
function checkPosition(tag, w, d) {
  const {stops, tris} = measure(w, d);
  const s17 = stops.find(s => s.n === '17');
  const s21 = stops.find(s => s.n === '21');
  const tr = tris.find(t => t.tracked);
  const spacing = s17 && s21 ? (s21.x - s17.x) / 4 : 28;
  const tol = spacing / 2;
  const off = tr && s17 ? tr.x - s17.x : null;
  check(tag + ': tracked triangle within half a stop of stop 17 '
    + '(St Pancras, stated position) [tracked x='
    + (tr && tr.x.toFixed(1)) + ' vs stop 17 x='
    + (s17 && s17.x.toFixed(1)) + ', off='
    + (off != null ? off.toFixed(1) : '?') + 'px, tol='
    + tol.toFixed(1) + 'px]',
    !!tr && !!s17 && Math.abs(off) <= tol,
    'tracked ' + (tr && tr.x.toFixed(1)) + ' vs stop 17 '
    + (s17 && s17.x.toFixed(1)));
  // The false grouping also dragged other trains: 11612496
  // belongs on West Hampstead (#15) and 11628566 on Three
  // Bridges (#24, its terminus) — both within half a stop.
  const s15 = stops.find(s => s.n === '15');
  const s24 = stops.find(s => s.n === '24');
  const o2496 = tris.find(t => t.sid === '11612496');
  const o8566 = tris.find(t => t.sid === '11628566');
  check(tag + ': 11612496 within half a stop of its own stop '
    + '(West Hampstead #15) [x=' + (o2496 && o2496.x.toFixed(1))
    + ' vs ' + (s15 && s15.x.toFixed(1)) + ']',
    !!o2496 && !!s15 && Math.abs(o2496.x - s15.x) <= tol,
    '11612496 at ' + (o2496 && o2496.x.toFixed(1)));
  check(tag + ': 11628566 within half a stop of its own stop '
    + '(Three Bridges #24) [x=' + (o8566 && o8566.x.toFixed(1))
    + ' vs ' + (s24 && s24.x.toFixed(1)) + ']',
    !!o8566 && !!s24 && Math.abs(o8566.x - s24.x) <= tol,
    '11628566 at ' + (o8566 && o8566.x.toFixed(1)));
}
function checkLabelsClear(tag, w, d) {
  // The capped nudge may leave the tracked triangle covering a
  // station label instead — the tick must hide that label
  // (same rule as harness-uk-line-tri-label-1213: a visible
  // label is never covered deeper than a 2px graze, and the
  // tracked triangle must be fully clear of every visible
  // label).
  const {tris, stationLabels, z} = measure(w, d);
  const tr = tris.find(t => t.tracked);
  const half = 10 * z;
  const box = tr ? {l: tr.x - half, r: tr.x + half,
    t: tr.y - half, b: tr.y + half} : null;
  const bad = [];
  if (box) stationLabels.forEach(lb => {
    if (lb.hidden) return;
    const xd = Math.min(box.r, lb.r) - Math.max(box.l, lb.l);
    const yd = Math.min(box.b, lb.b) - Math.max(box.t, lb.t);
    if (xd > 0 && yd > 0) bad.push('"' + lb.text + '" ('
      + xd.toFixed(1) + 'x' + yd.toFixed(1) + 'px)');
  });
  check(tag + ': tracked triangle fully clear of every visible '
    + 'station label', !!tr && bad.length === 0,
    bad.slice(0, 3).join('; '));
}
function checkNoLabelClipped(tag, w, d) {
  // Every train label whose triangle is in view must lie
  // inside the visible window (the 11612496 clip at Fit).
  // Positioned boxes are checked whether or not the label is
  // currently visible: the 1s tick hides labels that overlap
  // a dot, which would otherwise make this check vacuous.
  const {tris, labels, win} = measure(w, d);
  if (!win) {
    check(tag + ': visible window known', false, 'no transform');
    return;
  }
  const bad = [];
  labels.forEach(l => {
    const tri = tris.find(t => t.sid === l.sid);
    if (!tri || tri.x < win.left || tri.x > win.right) return;
    if (l.l < win.left - 1 || l.r > win.right + 1) {
      bad.push(l.sid + ' "' + l.text + '" l=' + l.l.toFixed(0)
        + ' r=' + l.r.toFixed(0) + ' vs window '
        + win.left.toFixed(0) + '..' + win.right.toFixed(0)
        + (l.hidden ? ' (hidden)' : ''));
    }
  });
  check(tag + ': no in-view train label clipped at the '
    + 'viewport edge [window ' + win.left.toFixed(0) + '..'
    + win.right.toFixed(0) + ']',
    bad.length === 0, bad.slice(0, 3).join('; '));
}
(async () => {
  const dom = loadPage({fetch: makeFetch(), width: 390,
    hash: '#pane=track&mode=train&country=uk'
      + '&serviceId=11615337STPXBOX_&view=line'});
  const w = dom.window, d = w.document;
  mockClock(w);
  await waitFor(() => {
    const inner = d.getElementById('trackLineInner');
    return inner
      && inner.querySelectorAll('.line-train-tracked').length >= 1
      && inner.querySelectorAll('.line-label').length >= 3;
  }, 30000);
  await sleep(1300); // let the 1s tick run (label hiding/clamping)
  checkPosition('default zoom', w, d);
  checkLabelsClear('default zoom', w, d);
  const inner = () => d.getElementById('trackLineInner');
  const scale0 = parseFloat(inner().dataset.zoomScale || '1');
  d.getElementById('lineZoomOutBtn').click();
  await sleep(500);
  d.getElementById('lineZoomOutBtn').click();
  await sleep(1300);
  const scale2 = parseFloat(inner().dataset.zoomScale || '1');
  check('zoom out twice decreases scale',
    scale2 < scale0, scale0 + ' -> ' + scale2);
  checkPosition('zoomed out twice', w, d);
  checkLabelsClear('zoomed out twice', w, d);
  d.getElementById('lineFitBtn').click();
  // Measure the clip 100ms after Fit: the render is done by
  // then, but no 1s tick has had a chance to move or hide the
  // label — on old code the 11612496 label sits at l=358
  // against a window starting at 365 (clipped); on the fix the
  // tracked train is at its true stop, so Fit centres the view
  // further left (window from 254) and the label is fully in
  // view, with the viewport clamp as defence-in-depth.
  await sleep(100);
  checkNoLabelClipped('after Fit (at render)', w, d);
  await sleep(1200);
  check('fit resets near fit scale',
    parseFloat(inner().dataset.zoomScale || '1') <= 1.0,
    inner().dataset.zoomScale + ' vs ' + scale0);
  checkPosition('after Fit', w, d);
  checkLabelsClear('after Fit', w, d);
  summary('line-tri-11615337');
  w.close();
})();
