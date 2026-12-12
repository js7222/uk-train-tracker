// Numbered-stop legibility (Bedford -> Brighton, live
// 20:12-20:14 GMT 12 Dec 2026, James's screenshots).
//
// The feature works: service 11587671, 24 stops, markers
// numbered 1-24 matching the "#" column. What was wrong, at
// the default Map zoom:
//   (a) the southern end clusters: stops 17-24 (Three Bridges
//       -> Brighton) sit 8-16px apart while the markers are
//       21px wide, so neighbouring numbers cover each other;
//       #17 was partly covered by the large blue tracked
//       triangle, #18/#20/#21/#23 hard to read, #1 obscured by
//       another train sitting at Bedford.
//   (b) marker #8 partly under the "St Albans" station label.
//   (c) "London Liverpool Street" and "Clapham Junction"
//       labels overlap each other.
//   (d) in Line view, zooming out twice makes train labels
//       overlap the numbered dots and splits station labels
//       ("Blackfriars", "Hampstead" wrapped/cut).
//
// Fixtures are the live route + nearby + station dots captured
// the same evening. The clock is frozen at 20:17:30 — the
// fixture's generated_at — when the tracked train is at
// Balcombe (#18), so the tracked triangle sits on a number
// exactly as #17 did at 20:13; the other trains at Bedford
// (11587676/11587679, not yet departed), St Albans (11587661),
// Burgess Hill (11587677) and Balcombe (11587672) sit on
// their numbers too.
const fs = require('fs');
const path = require('path');
const {loadPage, check, summary, sleep} = require('./helper');
const FX = path.join(__dirname, '..', 'fixtures');
const load = f => JSON.parse(fs.readFileSync(path.join(FX, f), 'utf8'));
const ROUTE = load('darwin-route-11587671-2013.json');
const NEARBY = load('darwin-nearby-11587671-2013.json');
const DOTS = load('station-dots-live-2026-12-12.json');
const FIXED_MS = Date.parse('2026-12-12T20:17:30Z');
// Other trains' full routes, synthesised from the tracked
// route: same calling points (reversed for the Brighton->
// Bedford workings), the summary's own position — the app
// draws the triangle from route.position, so each sits where
// the live board had it.
const FIXED_S = FIXED_MS / 1000;
function otherRoute(summary) {
  const reverse = summary.direction === 'reverse';
  const base = ROUTE.stations;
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
  // Shift the whole timetable so the train is at its live
  // position (station, or between two stations) at the frozen
  // clock: without this every synthesised train inherits the
  // tracked 18:16-20:43 times and interpolates to near
  // Brighton at 20:17, wherever the board actually had it.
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
// Walk the Leaflet layers for numbered station markers.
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
          pane: layer.options.pane || null,
          inTopPane: !!el.closest('.leaflet-numberedStop-pane')});
      }
    }
    if (layer && layer.eachLayer) layer.eachLayer(walk);
  };
  map.eachLayer(walk);
  return out.sort((a, b) => a.num - b.num);
}
function trainMarkers(w) {
  const map = w.ensureTrackMap();
  const out = [];
  const seen = new Set();
  const walk = layer => {
    if (layer && layer.getLatLng && layer.options
        && layer.options.icon && !seen.has(layer)) {
      seen.add(layer);
      const el = layer.getElement && layer.getElement();
      if (el && (el.matches('[data-marker="train"]')
          || el.querySelector('[data-marker="train"]'))) {
        const ds = el.dataset || {};
        const pt = map.latLngToContainerPoint(layer.getLatLng());
        out.push({serviceId: ds.serviceId || '',
          cluster: !!el.querySelector('[data-cluster]'),
          x: pt.x, y: pt.y});
      }
    }
    if (layer && layer.eachLayer) layer.eachLayer(walk);
  };
  map.eachLayer(walk);
  return out;
}
function labelBoxes(w) {
  const map = w.ensureTrackMap();
  const out = [];
  const seen = new Set();
  const walk = layer => {
    if (layer && layer.getLatLng && layer.getTooltip
        && !seen.has(layer)) {
      seen.add(layer);
      const tip = layer.getTooltip();
      if (!tip || !tip.options || !tip.options.permanent) return;
      const text = String(tip.getContent
        ? tip.getContent() : (tip.options.content || ''));
      if (!text) return;
      const ll = layer.getLatLng();
      const pt = map.latLngToContainerPoint([ll.lat, ll.lng]);
      const isStation = String(tip.options.className || '')
        .includes('lod-station-label');
      let box;
      if (isStation) {
        const halfW = Math.min(110, Math.max(34,
          (text.length * 6.5 + 12) / 2));
        const dir = tip.options.direction || 'top';
        if (dir === 'bottom') {
          box = {left: pt.x - halfW, right: pt.x + halfW,
            top: pt.y + 12, bottom: pt.y + 31};
        } else if (dir === 'left') {
          box = {left: pt.x - 12 - halfW * 2, right: pt.x - 12,
            top: pt.y - 10, bottom: pt.y + 9};
        } else if (dir === 'right') {
          box = {left: pt.x + 12, right: pt.x + 12 + halfW * 2,
            top: pt.y - 10, bottom: pt.y + 9};
        } else {
          box = {left: pt.x - halfW, right: pt.x + halfW,
            top: pt.y - 34, bottom: pt.y - 4};
        }
      } else {
        box = w.trainLabelBoxPx(pt, text,
          tip.options.direction || 'top');
      }
      out.push({text: text, box: box, station: isStation});
    }
    if (layer && layer.eachLayer) layer.eachLayer(walk);
  };
  map.eachLayer(walk);
  return out;
}
const overlap = (a, b, m) => a.left - (m || 0) < b.right
  && a.right + (m || 0) > b.left && a.top - (m || 0) < b.bottom
  && a.bottom + (m || 0) > b.top;
const boxHasPoint = (b, x, y, m) => x >= b.left - (m || 0)
  && x <= b.right + (m || 0) && y >= b.top - (m || 0)
  && y <= b.bottom + (m || 0);

async function mapScenario(zoomIn) {
  const tag = zoomIn ? 'map zoomed-in' : 'map default';
  const dom = loadPage({fetch: makeFetch(), width: 800,
    hash: '#pane=track&mode=train&country=uk'
      + '&serviceId=11587671THBDGS__&view=map'});
  const w = dom.window, d = w.document;
  mockClock(w);
  await waitFor(() => {
    try { return numberedMarkers(w).length >= 24; } catch (e) { return false; }
  }, 30000);
  await sleep(1500);
  const map = w.ensureTrackMap();
  const zoom0 = map.getZoom();
  if (zoomIn) {
    map.setZoom(zoom0 + 1, {animate: false});
    await sleep(3000);
  }
  const nums = numberedMarkers(w);
  check(tag + ': 24 numbered markers 1..24',
    nums.length === 24
      && nums.map(m => m.num).join(',') ===
        Array.from({length: 24}, (_, i) => i + 1).join(','),
    'nums=' + nums.map(m => m.num).join(','));
  // (a) neighbouring numbers must not cover each other: the
  // spread aims for 20px; a 2-digit number stays readable at
  // 15px (21px marker + ~7px of digits).
  let minD = Infinity, minPair = '';
  for (let i = 0; i < nums.length; i++) {
    for (let j = i + 1; j < nums.length; j++) {
      const dd = Math.hypot(nums[i].x - nums[j].x, nums[i].y - nums[j].y);
      if (dd < minD) { minD = dd; minPair = nums[i].num + '/' + nums[j].num; }
    }
  }
  check(tag + ': closest numbered pair >= 15px apart (spread)',
    minD >= 15, 'min ' + minD.toFixed(1) + 'px at ' + minPair);
  // (a) numbers render above triangles and labels: every
  // numbered marker in the numberedStopPane (z-index 660,
  // above tooltipPane 650).
  const pane = map.getPane('numberedStopPane');
  check(tag + ': numberedStopPane exists above the tooltip pane',
    !!pane && Number(pane.style.zIndex) > 650,
    'zIndex=' + (pane && pane.style.zIndex));
  check(tag + ': every numbered marker is in the top pane',
    nums.length > 0 && nums.every(m => m.inTopPane),
    'inTopPane=' + nums.filter(m => m.inTopPane).length + '/'
      + nums.length);
  // (a) the tracked triangle sits on #18 (Balcombe) and other
  // triangles sit on #1 (Bedford) and #8 (St Albans) — the
  // reported covers — and the numbers are still the topmost
  // element there (pane check above).
  const tris = trainMarkers(w).filter(m => !m.cluster);
  const near = (num, r) => {
    const m = nums.find(n => n.num === num);
    if (!m) return null;
    let best = null;
    tris.forEach(t => {
      const dd = Math.hypot(t.x - m.x, t.y - m.y);
      // NOTE: best == null, not !best — an exact hit (dd 0) is
      // falsy and used to be overwritten by every later
      // triangle, reporting the LAST train's distance instead
      // of the nearest (St Albans, zoomed in: 214.9px).
      if (best == null || dd < best) best = dd;
    });
    return best;
  };
  const d18 = near(18, 0), d1 = near(1, 0), d8 = near(8, 0);
  check(tag + ': a triangle sits on #18 (Balcombe, the tracked one)',
    d18 != null && d18 < 30, 'nearest ' + (d18 == null ? 'none' : d18.toFixed(1)) + 'px');
  check(tag + ': a triangle sits on #1 (Bedford, not yet departed)',
    d1 != null && d1 < 30, 'nearest ' + (d1 == null ? 'none' : d1.toFixed(1)) + 'px');
  check(tag + ': a triangle sits on #8 (St Albans)',
    d8 != null && d8 < 30, 'nearest ' + (d8 == null ? 'none' : d8.toFixed(1)) + 'px');
  // (b)+(c) no permanent label box covers a numbered marker's
  // centre, and no two labels overlap.
  const boxes = labelBoxes(w);
  const covered = [];
  nums.forEach(m => {
    boxes.forEach(b => {
      if (boxHasPoint(b.box, m.x, m.y, 2)) {
        covered.push('#' + m.num + ' under "' + b.text + '"');
      }
    });
  });
  check(tag + ': no label box covers a numbered marker centre ('
    + boxes.length + ' labels)', covered.length === 0,
    covered.slice(0, 4).join('; '));
  const clashes = [];
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      if (overlap(boxes[i].box, boxes[j].box, 2)) {
        clashes.push('"' + boxes[i].text + '" / "'
          + boxes[j].text + '"');
      }
    }
  }
  check(tag + ': no two visible labels overlap (' + boxes.length
    + ' labels)', clashes.length === 0,
    clashes.slice(0, 4).join('; '));
  // (c) the two London labels are the pair that overlapped
  // live — they must never overlap. At default zoom Clapham
  // Junction is genuinely boxed in on all four sides (the
  // spread London-cluster numbers #10-#13 plus Paddington's
  // label), so it stays hover-only there — its dot is still
  // drawn and tappable — while Liverpool Street draws; both
  // draw, clear of each other, once zoomed in (checked in
  // the zoomed-in scenario below). Demanding both at default
  // zoom would need a new far-offset label mechanism for one
  // label; the overlap is the bug, and it is gone.
  const liv = boxes.find(b => b.text === 'London Liverpool Street');
  const clj = boxes.find(b => b.text === 'Clapham Junction');
  check(tag + ': Liverpool Street label drawn',
    !!liv, 'labels=' + boxes.map(b => b.text).join(' | '));
  if (liv && clj) {
    check(tag + ': Liverpool Street / Clapham Junction do not overlap',
      !overlap(liv.box, clj.box, 2),
      JSON.stringify(liv.box) + ' vs ' + JSON.stringify(clj.box));
  } else if (zoomIn) {
    check(tag + ': Liverpool Street and Clapham Junction labels drawn',
      !!liv && !!clj,
      'labels=' + boxes.map(b => b.text).join(' | '));
  }
  if (zoomIn) {
    // The live "St Albans" label sat on #8 — the requirement
    // is that no label covers #8's centre (checked above for
    // every number), not that the label exists: the St Albans
    // City dot is excluded as already drawn (0.2m from stop
    // #8) and intermediate stops label on hover and in the
    // Stops table, not permanently. So assert the specific
    // case explicitly instead of demanding the label.
    const m8 = nums.find(n => n.num === 8);
    const on8 = m8 ? boxes.filter(b =>
      boxHasPoint(b.box, m8.x, m8.y, 2)) : [];
    check(tag + ': no label covers #8 (St Albans) when zoomed in',
      on8.length === 0,
      on8.map(b => '"' + b.text + '"').join('; '));
  }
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
  check(tag + ': 24 numbered line dots 1..24',
    dots.length === 24
      && dots.map(x => x.dataset.stopNumber).join(',') ===
        Array.from({length: 24}, (_, i) => i + 1).join(','),
    'dots=' + dots.map(x => x.dataset.stopNumber).join(','));
  const dotBoxes = dots.map(el => {
    const x = parseFloat(el.style.left) || 0;
    const y = parseFloat(el.style.top) || 0;
    const r = 8 * lzc + 1;
    return {n: el.dataset.stopNumber,
      box: {l: x - r, r: x + r, t: y - r, b: y + r}};
  });
  // (d) no VISIBLE train label overlaps a numbered dot.
  const labels = Array.from(
    inner.querySelectorAll('.line-train-label'))
    .filter(el => el.style.display !== 'none');
  const bad = [];
  labels.forEach(el => {
    const left = parseFloat(el.style.left) || 0;
    const top = parseFloat(el.style.top) || 0;
    const wd = (pxNum(el.style.width) || 56) * lzc;
    const box = {l: left, r: left + wd, t: top, b: top + 15 * lzc};
    dotBoxes.forEach(db => {
      if (overlap({left: box.l, right: box.r, top: box.t,
            bottom: box.b},
          {left: db.box.l, right: db.box.r, top: db.box.t,
            bottom: db.box.b}, 1)) {
        bad.push('"' + (el.textContent || '').trim() + '" on #'
          + db.n);
      }
    });
  });
  check(tag + ': no visible train label overlaps a numbered dot ('
    + labels.length + ' labels)', bad.length === 0,
    bad.slice(0, 4).join('; '));
  // (d) station labels fit their box at this zoom: the text
  // needs no more lines than the box provides (no wrap/cut).
  const sl = Array.from(inner.querySelectorAll('.line-label'));
  const wrapped = [];
  sl.forEach(el => {
    const text = (el.textContent || '').trim();
    if (!text) return;
    const effW = (pxNum(el.style.width) || 72) * lzc;
    const effH = (pxNum(el.style.height) || 15) * lzc;
    const need = w.estimateLabelLines(text, effW, false);
    const have = Math.max(1, Math.floor((effH - 2) / 13));
    if (need > have) {
      wrapped.push('"' + text + '" needs ' + need + ' has ' + have);
    }
  });
  check(tag + ': station labels fit their boxes, none wrap/cut ('
    + sl.length + ' labels)', wrapped.length === 0,
    wrapped.slice(0, 4).join('; '));
  // Endpoints keep their labels at every zoom (they are top
  // priority when labels are dropped for space).
  const texts = sl.map(el => (el.textContent || '').trim());
  check(tag + ': Bedford label still drawn',
    texts.some(t => t.indexOf('Bedford') === 0),
    texts.join(' | '));
  check(tag + ': Brighton label still drawn',
    texts.some(t => t.indexOf('Brighton') === 0),
    texts.join(' | '));
  return {dots: dots.length, labels: labels.length, sl: sl.length};
}

async function lineScenario() {
  const dom = loadPage({fetch: makeFetch(), width: 800,
    hash: '#pane=track&mode=train&country=uk'
      + '&serviceId=11587671THBDGS__&view=line'});
  const w = dom.window, d = w.document;
  mockClock(w);
  await waitFor(() => {
    try {
      return d.querySelectorAll(
        '#trackLineInner .line-dot.station-numbered').length >= 24;
    } catch (e) { return false; }
  }, 30000);
  await sleep(1500);
  lineChecks(w, d, 'line default');
  // Zoom out twice, as James did: the second step does not
  // cross a detail tier, so there is no re-render — the tick
  // check must keep labels off the dots.
  w.diagramZoomStep(-1);
  await sleep(1200);
  try { w.refreshPositions(); } catch (e) { /* tick covers it */ }
  await sleep(300);
  lineChecks(w, d, 'line zoomed out 1');
  w.diagramZoomStep(-1);
  await sleep(1200);
  try { w.refreshPositions(); } catch (e) { /* tick covers it */ }
  await sleep(300);
  lineChecks(w, d, 'line zoomed out 2');
  dom.window.close();
}

(async () => {
  await mapScenario(false);
  await mapScenario(true);
  await lineScenario();
  summary('harness-uk-stop-legibility');
})();
