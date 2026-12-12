// Counter that vanishes + train-label pills that overlap
// (Bedford, browser verification 19:37-19:40 GMT 12 Dec 2026,
// deployed a85158d):
//
// (1) COUNTER: "8 of 13 trains drawn" at Bedford, then after
// zooming in twice and back out the counter text was gone
// entirely — only "Overlapping trains spread apart." remained.
// Same as Three Bridges 17:11. Root cause: setLodHint hid
// the hint whenever every train was drawn, and zooming in one
// step reveals them all (tier 3 cap 14 covers a 13-train
// board) — a pinch landing half a step above the fit zoom
// still draws them all while the view looks unchanged, so the
// missing counter reads as a bug. Fix: in station view the
// counter is always visible; all-drawn reads
// "13 of 13 trains drawn." with no "zoom in for more".
// Fixture: Three Bridges boards sliced to 10 departures
// (9 trains land, tier 2 cap 8 -> "8 of 9", tier 3 cap 14
// draws all 9), so the all-drawn hide reproduces at tier 3.
//
// (2) TRAIN-LABEL PILLS: "London St Pancras (Intl)" over
// "Brighton" south of Bedford. The bind-time pairwise check
// is NOT missing — every permanent train label goes through
// trainLabelDirection — but in Train view the 1 s tick keeps
// moving the triangles under their labels, so two trains
// closing on the same line drift into an overlap no bind-time
// check can foresee. Fix: updateTrainLabelOverlap, run on
// every position tick, hides the later label until the pair
// separates again (no repositioning, no flipping).
const fs = require('fs');
const path = require('path');
const {loadPage, check, summary, sleep} = require('./helper');
const FX = path.join(__dirname, '..', 'fixtures');
const load = f => JSON.parse(fs.readFileSync(path.join(FX, f), 'utf8'));
const DEPS = load('darwin-tbd-deps-1729.json');
const ARRS = load('darwin-tbd-arrs-1729.json');
const ROUTES = load('darwin-tbd-routes-1729.json').routes;
const DOTS = load('station-dots-1729.json');
const FIXED_MS = Date.parse('2026-12-12T17:29:30Z');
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
function makeFetch(sliceDeps) {
  return function fetchStub(url) {
    const u = String(url);
    const json = v => Promise.resolve({ok: true, status: 200,
      json: async () => JSON.parse(JSON.stringify(v)),
      text: async () => JSON.stringify(v)});
    if (u.includes('/api/network')) {
      return json({hubs: [], routes: [], zoom: 6, partial: false,
        trains: []});
    }
    if (u.includes('/api/departures')) {
      return json(sliceDeps
        ? {...DEPS, services: DEPS.services.slice(0, 10)}
        : DEPS);
    }
    if (u.includes('/api/arrivals')) {
      return json(sliceDeps ? {...ARRS, services: []} : ARRS);
    }
    if (u.includes('/api/station-routes')) {
      const ids = decodeURIComponent(u.split('ids=')[1].split('&')[0])
        .split(',');
      const out = {};
      ids.forEach(id => { if (ROUTES[id]) out[id] = ROUTES[id]; });
      return json({routes: out});
    }
    if (u.includes('/api/station-dots')) return json({stations: DOTS});
    if (u.includes('/api/status')) return json({source: 'darwin'});
    if (u.includes('/api/watchlist')) return json({trains: []});
    return json({});
  };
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
        out.push(layer.getLatLng());
      }
    }
    if (layer && layer.eachLayer) layer.eachLayer(walk);
  };
  map.eachLayer(walk);
  return out;
}
// Permanent train-destination pills on the map: the tooltip
// element plus its marker, for the overlap fix.
function trainLabelTips(w) {
  const map = w.ensureTrackMap();
  const out = [];
  const seen = new Set();
  const walk = layer => {
    if (layer && layer.getLatLng && layer.options
        && layer.options.icon && !seen.has(layer)) {
      seen.add(layer);
      let tt = null;
      try { tt = layer.getTooltip && layer.getTooltip(); } catch (e) {}
      if (tt && tt.options && tt.options.permanent
          && tt.options.className === 'lod-label') {
        const el = tt.getElement && tt.getElement();
        if (el) out.push({layer, tt, el,
          text: String(tt.getContent() || '')});
      }
    }
    if (layer && layer.eachLayer) layer.eachLayer(walk);
  };
  map.eachLayer(walk);
  return out;
}
function hint(d) {
  const el = d.getElementById('lodHint');
  return {text: (el.textContent || '').trim(),
    visible: el.style.display !== 'none'};
}
function hintCount(text) {
  const m = /(\d+) of (\d+) trains drawn/.exec(text || '');
  return m ? {shown: Number(m[1]), total: Number(m[2])} : null;
}
async function waitFor(fn, t) {
  const t0 = Date.now();
  while (Date.now() - t0 < (t || 30000)) {
    try { if (fn()) return true; } catch (e) { /* retry */ }
    await sleep(200);
  }
  return false;
}
const HUB = [51.117, -0.164]; // Three Bridges

async function counterScenario() {
  const dom = loadPage({fetch: makeFetch(true), width: 390,
    hash: '#pane=track&mode=station&country=uk&station=TBD'
      + '&stationName=Three+Bridges&view=map'});
  const w = dom.window, d = w.document;
  mockClock(w);
  await waitFor(() => trainMarkers(w).length >= 4, 30000);
  await sleep(6000);
  const map = w.ensureTrackMap();
  // Fit tier: fewer drawn than total, counter visible.
  let h = hint(d);
  let c = hintCount(h.text);
  check('counter: fit tier shows "N of M trains drawn"',
    h.visible && c != null && c.shown < c.total,
    'hint=' + JSON.stringify(h));
  const total = c ? c.total : 0;
  check('counter: fit tier draws fewer than the total',
    trainMarkers(w).length === (c ? c.shown : -1),
    'markers=' + trainMarkers(w).length + ' hint=' + h.text);
  // One zoom step in: tier 3 cap (14) covers the whole board,
  // so every train is drawn. Old code hid the counter here;
  // the fix keeps it as "M of M trains drawn."
  map.setView(HUB, map.getZoom() + 1, {animate: false});
  await sleep(4000);
  h = hint(d);
  c = hintCount(h.text);
  check('counter: zoomed-in tier draws all ' + total + ' trains',
    trainMarkers(w).length === total,
    'markers=' + trainMarkers(w).length + ' total=' + total);
  check('counter: still visible when all trains are drawn',
    h.visible && c != null && c.shown === total && c.total === total,
    'hint=' + JSON.stringify(h));
  check('counter: all-drawn text has no "zoom in for more"',
    h.visible && !/zoom in for more/.test(h.text),
    'hint=' + JSON.stringify(h));
  // Back to the fit zoom: the counter is back to "N of M".
  map.setView(HUB, map.getZoom() - 1, {animate: false});
  await sleep(4000);
  h = hint(d);
  c = hintCount(h.text);
  check('counter: back at fit zoom it reads "N of M" again',
    h.visible && c != null && c.shown < c.total
      && c.total === total,
    'hint=' + JSON.stringify(h));
  dom.window.close();
}

async function labelScenario() {
  const dom = loadPage({fetch: makeFetch(false), width: 390,
    hash: '#pane=track&mode=station&country=uk&station=TBD'
      + '&stationName=Three+Bridges&view=map'});
  const w = dom.window, d = w.document;
  mockClock(w);
  await waitFor(() => trainMarkers(w).length >= 4, 30000);
  await sleep(6000);
  const map = w.ensureTrackMap();
  // Tier 3, where permanent train pills exist.
  map.setView(HUB, map.getZoom() + 1, {animate: false});
  await sleep(4000);
  check('labels: updateTrainLabelOverlap exists',
    typeof w.updateTrainLabelOverlap === 'function');
  if (typeof w.updateTrainLabelOverlap !== 'function') {
    dom.window.close();
    return;
  }
  let tips = trainLabelTips(w);
  check('labels: at least two permanent train pills at tier 3',
    tips.length >= 2, 'pills=' + tips.length);
  if (tips.length < 2) { dom.window.close(); return; }
  // Control: with the trains where the render put them, the
  // tick hides nothing.
  w.updateTrainLabelOverlap();
  check('labels: no pill hidden when trains are apart',
    tips.every(t => t.el.style.display !== 'none'),
    'hidden=' + tips.filter(t => t.el.style.display === 'none')
      .map(t => t.text).join(','));
  // Move the second pill's train onto the first one's spot —
  // the Bedford convergence — and run the tick: exactly one
  // of the pair must hide, the other stays visible.
  const a = tips[0], b = tips[1];
  const bOrig = b.layer.getLatLng();
  b.layer.setLatLng(a.layer.getLatLng());
  w.updateTrainLabelOverlap();
  const hidden = [a, b].filter(t => t.el.style.display === 'none');
  check('labels: exactly one pill hides when two trains coincide',
    hidden.length === 1,
    'a=' + a.text + '/' + (a.el.style.display || 'shown')
      + ' b=' + b.text + '/' + (b.el.style.display || 'shown'));
  check('labels: the surviving pill stays visible',
    [a, b].some(t => t.el.style.display !== 'none'));
  // Move them apart again: both pills come back.
  b.layer.setLatLng(bOrig);
  w.updateTrainLabelOverlap();
  check('labels: both pills visible again once trains separate',
    a.el.style.display !== 'none'
      && b.el.style.display !== 'none',
    'a=' + (a.el.style.display || 'shown')
      + ' b=' + (b.el.style.display || 'shown'));
  // Wiring: the position tick calls the overlap check.
  let calls = 0;
  const orig = w.updateTrainLabelOverlap;
  w.updateTrainLabelOverlap = () => { calls++; };
  let tickErr = null;
  try { w.refreshPositions(); } catch (e) { tickErr = e; }
  w.updateTrainLabelOverlap = orig;
  check('labels: refreshPositions calls updateTrainLabelOverlap',
    tickErr == null && calls >= 1,
    tickErr ? String(tickErr) : 'calls=' + calls);
  dom.window.close();
}

(async () => {
  await counterScenario();
  await labelScenario();
  summary('harness-uk-counter-labels-1940');
})();
