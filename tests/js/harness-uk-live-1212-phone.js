// Live-vs-fixture failures, 21:49-21:52 GMT 12 Dec 2026 (James's
// phone). Two fixes from 787df96 passed their harnesses and
// failed live, because the harnesses did not run at phone
// geometry and did not drive the live paths:
//
//   (1) Sutton -> London Bridge still chorded Norwood Junction
//       -> London Bridge. The sutton-2031 harness tested
//       Station view only, never the Train view path, and the
//       dots fetch can fail (deploy restart) or land after the
//       route drew; the old heal only fired for a fetch the
//       dots renderer itself started, and otherwise waited for
//       the poll tick (up to 240s). Here the dots fail for the
//       first 12s (a restarting server) and the line must bend
//       within 30s anyway.
//   (2) Numbered-stop legibility on Bedford -> Brighton
//       11587676, 23 stops. The legibility harness ran at
//       800x600; James's phone map is ~390x420, where the
//       route arc is too short for the spread and stops 21/22/23
//       stacked on one point. At 390px the line-view train
//       labels also drift onto each other on the tick (the
//       tick check only looked at label-vs-dot), and long
//       station names rendered three lines tall by plan.
//
// Fixtures are the live route + nearby + station dots captured
// that evening. The clock is frozen at 21:51:30 (the 11587676
// fixture's generated_at) when the tracked train is at East
// Croydon (#14), and at 22:24 for the Sutton travelled check,
// when 11597500 is between Norwood Junction and London Bridge
// having passed Sydenham.
const fs = require('fs');
const path = require('path');
const {loadPage, check, summary, sleep} = require('./helper');
const FX = path.join(__dirname, '..', 'fixtures');
const load = f => JSON.parse(fs.readFileSync(path.join(FX, f), 'utf8'));
const ROUTE676 = load('darwin-route-11587676-2150.json');
const NEARBY676 = load('darwin-nearby-11587676-2150.json');
const ROUTE500 = load('darwin-route-11597500-2150.json');
const DOTS = load('station-dots-live-2026-12-12-2150.json');
const FIXED676_MS = Date.parse('2026-12-12T21:51:30Z');
const FIXED500_TRAVELLED_MS = Date.parse('2026-12-12T22:24:00Z');
const FIXED500_HEAL_MS = Date.parse('2026-12-12T21:51:30Z');
const SYDENHAM = [51.42646, -0.05315];
const FIXED676_S = FIXED676_MS / 1000;
// Other trains' full routes, synthesised from the tracked
// route: same calling points (reversed for the Brighton->
// Bedford workings), the summary's own position — the app
// draws the triangle from route.position, so each sits where
// the live board had it. (Same construction as
// harness-uk-stop-legibility.)
function otherRoute(summary) {
  const reverse = summary.direction === 'reverse';
  const base = ROUTE676.stations;
  const firstTs = base[0].scheduled_ts;
  const lastTs = base[base.length - 1].scheduled_ts;
  const stations = (reverse ? base.slice().reverse() : base.slice())
    .map((s, i, arr) => {
      const ts = reverse
        ? firstTs + (lastTs - base[base.length - 1 - i].scheduled_ts)
        : s.scheduled_ts;
      return {...s, scheduled_ts: ts, expected_ts: ts,
        scheduled: s.scheduled, expected: s.expected};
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
    anchorTs = at ? at.scheduled_ts : FIXED676_S;
  }
  const shift = FIXED676_S - anchorTs;
  stations.forEach(x => {
    x.scheduled_ts += shift; x.expected_ts += shift;
  });
  return {service_id: summary.service_id,
    uid: summary.service_id.slice(0, 8), country: 'uk',
    origin: summary.origin, destination: summary.destination,
    operator: summary.operator, status: 'running',
    delay_minutes: summary.delay_minutes || 0,
    stations: stations,
    polyline: stations.filter(s => s.lat != null)
      .map(s => [s.lat, s.lon]),
    position: summary.position, next_stop: summary.next_stop,
    generated_at: ROUTE676.generated_at, unmapped_stops: 0};
}
const OTHER_ROUTES = {};
NEARBY676.others.forEach(o => { OTHER_ROUTES[o.service_id] = otherRoute(o); });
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
function makeFetch676() {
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
      if (id.indexOf('11587676') === 0) return json(ROUTE676);
      if (OTHER_ROUTES[id]) return json(OTHER_ROUTES[id]);
      return json({});
    }
    if (u.includes('/api/nearby')) return json(NEARBY676);
    if (u.includes('/api/station-dots')) return json(DOTS);
    if (u.includes('/api/status')) return json({source: 'darwin'});
    return json({});
  };
}
function makeFetch500({dotsFailMs}) {
  // Dots fail while the server is "restarting", then succeed.
  const t0 = Date.now();
  let dotsCalls = 0;
  return url => {
    const u = String(url);
    const json = v => Promise.resolve({ok: true, status: 200,
      json: async () => JSON.parse(JSON.stringify(v)),
      text: async () => JSON.stringify(v)});
    if (u.includes('/api/network')) {
      return json({hubs: [], routes: [], zoom: 6, partial: false,
        trains: []});
    }
    if (u.includes('/api/route')) return json(ROUTE500);
    if (u.includes('/api/nearby')) {
      return json({others: [], total_others: 0,
        generated_at: ROUTE500.generated_at});
    }
    if (u.includes('/api/station-dots')) {
      dotsCalls++;
      if (dotsFailMs && Date.now() - t0 < dotsFailMs) {
        return Promise.resolve({ok: false, status: 502,
          json: async () => ({error: 'bad gateway'}),
          text: async () => '{"error":"bad gateway"}'});
      }
      return json(DOTS);
    }
    if (u.includes('/api/status')) return json({source: 'darwin'});
    return json({});
  };
}
// Walk the Leaflet layers for numbered station markers (map).
function numberedMarkers(w) {
  const map = w.ensureTrackMap();
  const out = [];
  const seen = new Set();
  const walk = layer => {
    if (layer && layer.getLatLng && layer.options
        && layer.options.icon && !seen.has(layer)) {
      seen.add(layer);
      const el = layer.getElement && layer.getElement();
      if (!el) return;
      const m = el.matches('[data-marker="station"]')
        ? el : el.querySelector('[data-marker="station"]');
      if (m && m.dataset && m.dataset.stopNumber) {
        const pt = map.latLngToContainerPoint(layer.getLatLng());
        out.push({num: Number(m.dataset.stopNumber),
          x: pt.x, y: pt.y, el: m,
          inTopPane: !!el.closest('.leaflet-numberedStop-pane')});
      }
    }
    if (layer && layer.eachLayer) layer.eachLayer(walk);
  };
  map.eachLayer(walk);
  return out.sort((a, b) => a.num - b.num);
}
// Every polyline's points, with its weight (the travelled
// overlay is weight 6, the main line weight 4).
function polylines(w) {
  const map = w.ensureTrackMap();
  const out = [];
  const seen = new Set();
  const walk = layer => {
    if (layer && layer.getLatLngs && !seen.has(layer)) {
      seen.add(layer);
      const weight = layer.options && layer.options.weight;
      const lls = layer.getLatLngs();
      const flat = [];
      const push = x => {
        if (Array.isArray(x)) x.forEach(push);
        else if (x && x.lat != null) flat.push([x.lat, x.lng]);
      };
      push(lls);
      if (flat.length) out.push({weight: weight, pts: flat});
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
const overlap = (a, b, m) => a.left - (m || 0) < b.right
  && a.right + (m || 0) > b.left && a.top - (m || 0) < b.bottom
  && a.bottom + (m || 0) > b.top;

async function mapPhoneScenario() {
  const tag = 'map phone 390x420';
  const dom = loadPage({fetch: makeFetch676(), width: 390, height: 420,
    hash: '#pane=track&mode=train&country=uk'
      + '&serviceId=11587676THBDGS__&view=map'});
  const w = dom.window, d = w.document;
  mockClock(w, FIXED676_MS);
  const ok = await waitFor(() => {
    try { return numberedMarkers(w).length >= 23; } catch (e) { return false; }
  }, 30000);
  await sleep(1500);
  const nums = numberedMarkers(w);
  check(tag + ': 23 numbered markers 1..23 (ready=' + ok + ')',
    nums.length === 23
      && nums.map(m => m.num).join(',') ===
        Array.from({length: 23}, (_, i) => i + 1).join(','),
    'nums=' + nums.map(m => m.num).join(','));
  // The live failure: stops 21/22/23 stacked exactly on each
  // other (0.0px) at this height, so #22 was invisible. The
  // spread must separate every neighbouring pair, not just
  // most of them.
  let minD = Infinity, minPair = '';
  for (let i = 0; i < nums.length; i++) {
    for (let j = i + 1; j < nums.length; j++) {
      const dd = Math.hypot(nums[i].x - nums[j].x, nums[i].y - nums[j].y);
      if (dd < minD) { minD = dd; minPair = nums[i].num + '/' + nums[j].num; }
    }
  }
  check(tag + ': closest numbered pair >= 15px apart',
    minD >= 15, 'min ' + minD.toFixed(1) + 'px at ' + minPair);
  const at = n => nums.find(m => m.num === n);
  const d21 = at(21) && at(22)
    ? Math.hypot(at(21).x - at(22).x, at(21).y - at(22).y) : -1;
  const d22 = at(22) && at(23)
    ? Math.hypot(at(22).x - at(23).x, at(22).y - at(23).y) : -1;
  check(tag + ': #21/#22 >= 15px apart (live: 0.0px)',
    d21 >= 15, d21.toFixed(1) + 'px');
  check(tag + ': #22/#23 >= 15px apart (live: 0.0px)',
    d22 >= 15, d22.toFixed(1) + 'px');
  check(tag + ': every numbered marker is in the top pane',
    nums.length > 0 && nums.every(m => m.inTopPane),
    'inTopPane=' + nums.filter(m => m.inTopPane).length + '/'
      + nums.length);
  dom.window.close();
}

function lineChecks(w, d, tag) {
  const pxNum = v => {
    const m = /([\d.]+)px/.exec(String(v || ''));
    return m ? parseFloat(m[1]) : NaN;
  };
  const inner = d.getElementById('trackLineInner');
  const lzc = parseFloat(
    (inner.style.getPropertyValue('--lzc') || '1')) || 1;
  const dots = Array.from(
    inner.querySelectorAll('.line-dot.station-numbered'));
  check(tag + ': 23 numbered line dots 1..23',
    dots.length === 23
      && dots.map(x => x.dataset.stopNumber).join(',') ===
        Array.from({length: 23}, (_, i) => i + 1).join(','),
    'dots=' + dots.map(x => x.dataset.stopNumber).join(','));
  const dotBoxes = dots.map(el => {
    const x = parseFloat(el.style.left) || 0;
    const y = parseFloat(el.style.top) || 0;
    const r = 8 * lzc + 1;
    return {n: el.dataset.stopNumber,
      box: {l: x - r, r: x + r, t: y - r, b: y + r},
      z: Number(el.style.zIndex || 0)};
  });
  // No two VISIBLE train labels overlap: the tick moves labels
  // with their trains and zooming out grows them, so
  // render-time placement alone cannot hold them apart
  // (11587664 over 11587666, 11588441 over 11597438 live).
  const labels = Array.from(
    inner.querySelectorAll('.line-train-label'))
    .filter(el => el.style.display !== 'none')
    .map(el => {
      const left = parseFloat(el.style.left) || 0;
      const top = parseFloat(el.style.top) || 0;
      const wd = (pxNum(el.style.width) || 56) * lzc;
      return {text: (el.textContent || '').trim(),
        box: {left: left, right: left + wd, top: top,
          bottom: top + 15 * lzc}};
    });
  const clashes = [];
  for (let i = 0; i < labels.length; i++) {
    for (let j = i + 1; j < labels.length; j++) {
      if (overlap(labels[i].box, labels[j].box, 1)) {
        clashes.push('"' + labels[i].text + '" / "'
          + labels[j].text + '"');
      }
    }
  }
  check(tag + ': no two visible train labels overlap ('
    + labels.length + ' labels)', clashes.length === 0,
    clashes.slice(0, 4).join('; '));
  const trackedEl = Array.from(
    inner.querySelectorAll('.line-train-label'))
    .find(el => (el.textContent || '').trim() === '11587676');
  // The tracked label may be hidden by the dot rule (it sits on
  // its own stop's number at this zoom — by design, the number
  // wins), but never by another train's label: the tracked
  // label has priority in the tick check, so if it is hidden
  // its box must overlap a numbered dot.
  let trackedOk = false, trackedWhy = 'missing';
  if (trackedEl) {
    if (trackedEl.style.display !== 'none') {
      trackedOk = true; trackedWhy = 'visible';
    } else {
      const left = parseFloat(trackedEl.style.left) || 0;
      const top = parseFloat(trackedEl.style.top) || 0;
      const wd = (pxNum(trackedEl.style.width) || 56) * lzc;
      const box = {left: left, right: left + wd, top: top,
        bottom: top + 15 * lzc};
      const onDot = dotBoxes.some(db => overlap(
        box, {left: db.box.l, right: db.box.r, top: db.box.t,
          bottom: db.box.b}, 1));
      trackedOk = onDot;
      trackedWhy = onDot ? 'hidden by a dot (by design)'
        : 'hidden, not by a dot';
    }
  }
  check(tag + ': tracked train label visible, or hidden only by '
    + 'a numbered dot', trackedOk, trackedWhy);
  // Station labels: no label taller than two lines. "West
  // Hampstead Thameslink" rendered three lines tall by plan
  // live (41px); it must fit on two (28px) or be dropped.
  const sl = Array.from(inner.querySelectorAll('.line-label'));
  const tall = [];
  sl.forEach(el => {
    const text = (el.textContent || '').trim();
    const h = pxNum(el.style.height) || 0;
    if (h > 28) tall.push('"' + text + '" ' + h + 'px');
  });
  check(tag + ': no station label taller than two lines ('
    + sl.length + ' labels)', tall.length === 0,
    tall.slice(0, 4).join('; '));
  const wh = sl.find(el =>
    (el.textContent || '').trim() === 'West Hampstead Thameslink');
  check(tag + ': West Hampstead label drawn and at most two lines',
    !!wh && (pxNum(wh.style.height) || 0) <= 28,
    wh ? 'height=' + wh.style.height : 'missing');
  // Triangles may sit on dots geometrically (a train at its
  // station) — but the number must paint ABOVE the triangle
  // (dot z-index 6 over triangle 5/4/3). Live, the numbers
  // were partly obscured.
  const tris = Array.from(
    inner.querySelectorAll('.line-dot.line-train, '
      + '.line-dot.line-train-tracked'))
    .map(el => {
      const x = parseFloat(el.style.left) || 0;
      const y = parseFloat(el.style.top) || 0;
      const half = (el.classList.contains('line-train-tracked')
        ? 10 : 7.5) * lzc;
      return {box: {left: x - half, right: x + half,
        top: y - half, bottom: y + half},
        z: Number(el.style.zIndex || 0)};
    });
  const covered = [];
  dotBoxes.forEach(db => {
    tris.forEach(t => {
      if (overlap({left: db.box.l, right: db.box.r, top: db.box.t,
            bottom: db.box.b},
          {left: t.box.left, right: t.box.right, top: t.box.top,
            bottom: t.box.bottom}, 0)
          && !(db.z > t.z)) {
        covered.push('#' + db.n + ' under a triangle (z '
          + db.z + ' vs ' + t.z + ')');
      }
    });
  });
  check(tag + ': every numbered dot paints above any triangle '
    + 'covering it (' + tris.length + ' triangles)',
    covered.length === 0, covered.slice(0, 4).join('; '));
  // Triangles must not SIT on the numbered dots either: the
  // z-order above only keeps the number text legible, while
  // the triangle's shape (bigger than the dot) swallows the
  // circle (Bedford->Brighton line view zoomed out twice, 12
  // Dec 2026: triangles on dots 2, 6, 8, 9, 10, 12, 13/14,
  // 16, 17, 19 — 16 overlaps). Triangles are shifted off the
  // line when they would touch a dot, so no triangle box may
  // overlap any dot box at all.
  const geomHits = [];
  tris.forEach(t => {
    dotBoxes.forEach(db => {
      if (overlap({left: db.box.l, right: db.box.r, top: db.box.t,
            bottom: db.box.b},
          {left: t.box.left, right: t.box.right, top: t.box.top,
            bottom: t.box.bottom}, 0)) {
        geomHits.push('#' + db.n + ' under a triangle');
      }
    });
  });
  check(tag + ': no triangle overlaps any numbered dot '
    + 'geometrically (' + tris.length + ' triangles)',
    geomHits.length === 0, geomHits.slice(0, 4).join('; '));
  // Main route label ("Bedford → Brighton") must stay on one
  // line and clear the origin station label: its box was fixed
  // px while the font is counter-scaled (11px*--lzc), so at
  // zoom-out it wrapped to two lines and spilled onto
  // "Bedford 20:16" (same live view). The box now scales with
  // --lzc, so the text fits on the planned one line, and the
  // origin label is dropped rather than drawn on top of it.
  const mainLab = inner.querySelector('.main-line-label');
  let mainOk = false, mainWhy = 'missing';
  if (mainLab) {
    const mW = /calc\(([\d.]+)px/.exec(mainLab.style.width);
    const boxW = mW ? parseFloat(mW[1]) * lzc : pxNum(mainLab.style.width);
    const text = (mainLab.textContent || '').trim();
    const charW = 6.7 * lzc;
    let lines = 1, cur = 0;
    text.split(' ').forEach(word => {
      const ww = word.length * charW;
      if (cur === 0) cur = ww;
      else if (cur + charW + ww <= boxW) cur += charW + ww;
      else { lines++; cur = ww; }
    });
    const mH = /calc\(([\d.]+)px/.exec(mainLab.style.height);
    const boxH = mH ? parseFloat(mH[1]) * lzc : pxNum(mainLab.style.height);
    const mainBox = {left: 2, right: 2 + boxW, top: 4,
      bottom: 4 + boxH};
    const origin = Array.from(inner.querySelectorAll('.line-label'))
      .find(el => /^Bedford /.test((el.textContent || '').trim()));
    let originOk = true;
    if (origin) {
      const oL = pxNum(origin.style.left);
      const oWm = /calc\(([\d.]+)px/.exec(origin.style.width);
      const oW = oWm ? parseFloat(oWm[1]) * lzc : pxNum(origin.style.width);
      const oHm = /calc\(([\d.]+)px/.exec(origin.style.height);
      const oH = oHm ? parseFloat(oHm[1]) * lzc : pxNum(origin.style.height);
      const oBox = {left: oL, right: oL + oW,
        top: pxNum(origin.style.top),
        bottom: pxNum(origin.style.top) + oH};
      originOk = !overlap(mainBox, oBox, 0);
    }
    mainOk = lines === 1 && originOk;
    mainWhy = 'lines=' + lines + (originOk ? '' : ' origin overlaps');
  }
  check(tag + ': main route label on one line, clear of the '
    + 'origin station label', mainOk, mainWhy);
  return {dots: dots.length, labels: labels.length, sl: sl.length};
}

async function linePhoneScenario() {
  const dom = loadPage({fetch: makeFetch676(), width: 390,
    hash: '#pane=track&mode=train&country=uk'
      + '&serviceId=11587676THBDGS__&view=line'});
  const w = dom.window, d = w.document;
  mockClock(w, FIXED676_MS);
  await waitFor(() => {
    try {
      return d.querySelectorAll(
        '#trackLineInner .line-dot.station-numbered').length >= 23;
    } catch (e) { return false; }
  }, 30000);
  await sleep(1500);
  lineChecks(w, d, 'line phone default');
  w.diagramZoomStep(-1);
  await sleep(1200);
  try { w.refreshPositions(); } catch (e) { /* tick covers it */ }
  await sleep(300);
  lineChecks(w, d, 'line phone zoomed out 1');
  w.diagramZoomStep(-1);
  await sleep(1200);
  try { w.refreshPositions(); } catch (e) { /* tick covers it */ }
  await sleep(300);
  lineChecks(w, d, 'line phone zoomed out 2');
  dom.window.close();
}

async function suttonTravelledScenario() {
  const tag = 'sutton travelled';
  const dom = loadPage({fetch: makeFetch500({dotsFailMs: 0}),
    width: 390, height: 420,
    hash: '#pane=track&mode=train&country=uk'
      + '&serviceId=11597500SUTTON__&view=map'});
  const w = dom.window, d = w.document;
  mockClock(w, FIXED500_TRAVELLED_MS);
  const ready = await waitFor(() => {
    try { return numberedMarkers(w).length >= 10; } catch (e) { return false; }
  }, 30000);
  // Replay to 22:24, when the train is past Sydenham on its
  // way to London Bridge. (Live mode draws the travelled line
  // from the server position frozen at generated_at, so the
  // clock alone cannot move it; replay positions the train
  // from the timetable.) The thick travelled line must follow
  // the bent corridor through Sydenham, not the raw Norwood
  // -> London Bridge chord (which passes ~0.025 deg west of
  // Sydenham).
  try {
    w.applyReplay(FIXED500_TRAVELLED_MS, 1, false,
      {forceReplay: true});
  } catch (e) { /* applyReplay missing: the check below fails */ }
  const ok = await waitFor(() => {
    try {
      const lines = polylines(w).filter(l => l.weight === 6);
      return lines.some(l =>
        minDistTo(l.pts, SYDENHAM) < 0.01);
    } catch (e) { return false; }
  }, 30000);
  const lines = polylines(w).filter(l => l.weight === 6);
  const best = lines.length
    ? Math.min(...lines.map(l => minDistTo(l.pts, SYDENHAM))) : Infinity;
  check(tag + ': travelled line passes Sydenham (ready=' + ready
    + ', found=' + ok + ')',
    best < 0.01, 'closest ' + best.toFixed(4) + ' deg');
  dom.window.close();
}

async function suttonDotsHealScenario() {
  const tag = 'sutton dots heal';
  const dom = loadPage({fetch: makeFetch500({dotsFailMs: 12000}),
    width: 390, height: 420,
    hash: '#pane=track&mode=train&country=uk'
      + '&serviceId=11597500SUTTON__&view=map'});
  const w = dom.window, d = w.document;
  mockClock(w, FIXED500_HEAL_MS);
  // The dots endpoint fails for the first 12s (a restarting
  // server), so the route first draws chorded. The line must
  // bend through Sydenham within 30s of load anyway — on the
  // old code nothing re-rendered it until the 60s poll tick.
  const ok = await waitFor(() => {
    try {
      const lines = polylines(w);
      return lines.some(l => minDistTo(l.pts, SYDENHAM) < 0.01);
    } catch (e) { return false; }
  }, 30000);
  const lines = polylines(w);
  const best = lines.length
    ? Math.min(...lines.map(l => minDistTo(l.pts, SYDENHAM))) : Infinity;
  check(tag + ': line bends through Sydenham within 30s '
    + 'despite the dots failing first (ready=' + ok + ')',
    best < 0.01, 'closest ' + best.toFixed(4) + ' deg');
  dom.window.close();
}

async function bareRidScenario() {
  const tag = 'bare RID deep link';
  const dom = loadPage({fetch: makeFetch500({dotsFailMs: 0}),
    width: 390, height: 420,
    hash: '#pane=track&mode=train&country=uk'
      + '&serviceId=11597500&view=map'});
  const w = dom.window, d = w.document;
  mockClock(w, FIXED500_HEAL_MS);
  // The hash carries the bare RID but the payload carries the
  // full service id (11597500SUTTON__): the train must render
  // instead of sitting on "Loading train…" for ever.
  const ok = await waitFor(() => {
    try { return numberedMarkers(w).length >= 10; } catch (e) { return false; }
  }, 30000);
  const nums = numberedMarkers(w);
  check(tag + ': bare-RID link renders the train (ready=' + ok + ')',
    nums.length === 10,
    'markers=' + nums.map(m => m.num).join(','));
  dom.window.close();
}

async function versionBannerScenario() {
  const tag = 'version banner';
  const dom = loadPage({fetch: makeFetch676(), width: 390,
    hash: '#pane=track&mode=train&country=uk'
      + '&serviceId=11587676THBDGS__&view=map'});
  const w = dom.window, d = w.document;
  mockClock(w, FIXED676_MS);
  await sleep(500);
  const b = d.getElementById('versionBanner');
  check(tag + ': banner element exists and starts hidden',
    !!b && b.style.display === 'none',
    b ? 'display=' + b.style.display : 'missing');
  check(tag + ': banner offers a reload',
    !!b && /Reload/.test(b.textContent || ''),
    b ? b.textContent : 'missing');
  dom.window.close();
}

(async () => {
  await mapPhoneScenario();
  await linePhoneScenario();
  await suttonTravelledScenario();
  await suttonDotsHealScenario();
  await bareRidScenario();
  await versionBannerScenario();
  summary('harness-uk-live-1212-phone');
})();
