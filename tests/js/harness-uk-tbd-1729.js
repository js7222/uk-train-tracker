// Three Bridges station view, live 17:29 GMT 12 Dec 2026
// (James: "Better but what's this"). Fixtures are the live TBD
// boards + station-routes + station-dots captured 17:28-17:32
// the same hour, so the render reproduces his screenshot.
//
// (a) Arun Valley doubled line: exactly ONE line for the
//     Horsham→Barnham corridor — the fast Portsmouth trains
//     call Horsham→Barnham with nothing between, the Bognor
//     stopper calls at Christs Hospital, Billingshurst,
//     Pulborough, Amberley, Arundel, Ford. The screenshot shows
//     TWO lines forming a loop: the chain plus a straight
//     Horsham→Barnham chord. The chord must not appear, at the
//     fit tier or zoomed in (tier 4), with dots loaded or with
//     the dots fetch failed (cold service: dots had not landed
//     when the graph first drew).
// (b) Label pile-ups: "Three Bridges" half-hidden behind
//     "Crawley", "Gatwick Airport" over a label ending "rt",
//     "Cambridge" and "Bedford" stacked at Brighton. No two
//     visible permanent labels may overlap.
// (c) Overlapping triangles: 11595485 (Bognor→Victoria) and
//     11597354 (Victoria→Portsmouth) sit on top of each other
//     just south-west of Three Bridges/Crawley. No two train
//     triangles may share a screen position.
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
const HRH = [51.0656, -0.3204];
const BAH = [50.8307449, -0.6402044];
const CHORD_MID = [(HRH[0] + BAH[0]) / 2, (HRH[1] + BAH[1]) / 2];
const VIA = [
  [51.0508094, -0.3638616], // Christs Hospital
  [51.0151815, -0.4503274], // Billingshurst
  [50.9575905, -0.5164713], // Pulborough
  [50.8480121, -0.5462656], // Arundel
];
const km = (a, b) => {
  const kx = Math.cos(a[0] * Math.PI / 180) * 111.32;
  return Math.hypot((a[1] - b[1]) * kx, (a[0] - b[0]) * 111.32);
};
const distPtSegKm = (p, a, b) => {
  const kx = Math.cos(p[0] * Math.PI / 180) * 111.32;
  const px = p[1] * kx, py = p[0] * 111.32;
  const ax = a[1] * kx, ay = a[0] * 111.32,
    bx = b[1] * kx, by = b[0] * 111.32;
  const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
  let t = l2 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
};
function mockClock(w) {
  // Freeze the app clock at the screenshot time: the fixtures
  // are 17:28-17:32, so positions/labels must be computed then,
  // not at the (much later) harness run time.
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
function makeFetch(dotsFail) {
  return url => {
    const u = String(url);
    const json = v => Promise.resolve({ok: true, status: 200,
      json: async () => JSON.parse(JSON.stringify(v)),
      text: async () => JSON.stringify(v)});
    if (u.includes('/api/network')) {
      return json({hubs: [], routes: [], zoom: 6, partial: false,
        trains: []});
    }
    if (u.includes('/api/departures')) return json(DEPS);
    if (u.includes('/api/arrivals')) return json(ARRS);
    if (u.includes('/api/station-routes')) {
      const ids = decodeURIComponent(u.split('ids=')[1].split('&')[0])
        .split(',');
      const out = {};
      ids.forEach(id => { if (ROUTES[id]) out[id] = ROUTES[id]; });
      return json({routes: out});
    }
    if (u.includes('/api/station-dots')) {
      if (dotsFail) {
        return Promise.resolve({ok: false, status: 500,
          json: async () => ({}), text: async () => ''});
      }
      return json(DOTS);
    }
    if (u.includes('/api/status')) return json({source: 'darwin'});
    if (u.includes('/api/watchlist')) return json({trains: []});
    return json({});
  };
}
function polylines(w) {
  const map = w.ensureTrackMap();
  const out = [];
  const walk = layer => {
    if (layer && layer.getLatLngs && !layer.getLatLng) {
      const ll = layer.getLatLngs();
      const flat = (Array.isArray(ll[0]) ? ll.flat() : ll);
      out.push({
        pts: flat.map(p => [p.lat, p.lng]),
        cls: (layer.options && layer.options.className) || '',
      });
    }
    if (layer && layer.eachLayer) layer.eachLayer(walk);
  };
  map.eachLayer(walk);
  return out;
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
        out.push({
          serviceId: ds.serviceId || '',
          cluster: !!el.querySelector('[data-cluster]'),
          x: pt.x, y: pt.y,
        });
      }
    }
    if (layer && layer.eachLayer) layer.eachLayer(walk);
  };
  map.eachLayer(walk);
  return out;
}
function labelBoxes(w) {
  // Every visible permanent label, with the app's own box
  // estimates: station/dot labels use the station estimate
  // with the label's REAL direction (a label flipped below
  // its marker uses the bottom box — measuring it as top
  // invents an overlap with the hub, e.g. Crawley at Three
  // Bridges, 12 Dec 2026), train labels use trainLabelBoxPx.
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
        box = (tip.options.direction || 'top') === 'bottom'
          ? {left: pt.x - halfW, right: pt.x + halfW,
             top: pt.y + 12, bottom: pt.y + 31}
          : {left: pt.x - halfW, right: pt.x + halfW,
             top: pt.y - 34, bottom: pt.y - 4};
      } else {
        box = w.trainLabelBoxPx(pt, text,
          tip.options.direction || 'top');
      }
      out.push({text, box, dir: tip.options.direction || 'top'});
    }
    if (layer && layer.eachLayer) layer.eachLayer(walk);
  };
  map.eachLayer(walk);
  return out;
}
const overlap = (a, b, m) => a.left - m < b.right
  && a.right + m > b.left && a.top - m < b.bottom
  && a.bottom + m > b.top;
function checkCorridor(w, label) {
  const lines = polylines(w);
  const chordSegs = [];
  lines.forEach(L => {
    for (let i = 1; i < L.pts.length; i++) {
      const a = L.pts[i - 1], b = L.pts[i];
      const len = km(a, b);
      if (len < 15) continue;
      // Direct Horsham->Barnham chord (either direction).
      if ((km(a, HRH) < 2 && km(b, BAH) < 2)
          || (km(a, BAH) < 2 && km(b, HRH) < 2)) {
        chordSegs.push(L.cls + ' ' + JSON.stringify(a) + '->'
          + JSON.stringify(b) + ' ' + len.toFixed(1) + 'km');
        continue;
      }
      // Any long segment running down the chord's middle while
      // skipping the Arun Valley intermediates (e.g. a
      // Horsham->Arundel chord).
      const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      if (km(mid, CHORD_MID) < 3
          && !VIA.some(v => distPtSegKm(v, a, b) < 1.5)) {
        chordSegs.push(L.cls + ' chord-like ' + JSON.stringify(a)
          + '->' + JSON.stringify(b) + ' ' + len.toFixed(1) + 'km');
      }
    }
  });
  check(label + ': no Horsham→Barnham chord drawn',
    chordSegs.length === 0, chordSegs.slice(0, 3).join('; '));
  // The real line is still there, through the intermediates.
  const viaHit = VIA.every(v => lines.some(L =>
    L.pts.some(p => km(p, v) < 1.5)));
  check(label + ': Arun Valley chain drawn through intermediates',
    viaHit, 'a via stop has no drawn vertex within 1.5km');
}
// Tier-4 chord, function level: at tier 4 the fast Portsmouth
// train alone creates the Horsham↔Barnham edge (via=[]) while
// the Bognor stopper's chain edges run alongside it. The edge
// is drawn with expandCorridor over its stations, so with dots
// not yet loaded it draws a straight chord. This reproduces
// the screenshot's doubled line at the exact geometry the map
// draws (the map viewport at tier 4 is too tight to hold the
// whole 35km corridor in a phone-width jsdom, and the app
// pans back to the hub, so a render-level check cannot see
// the chord there). Fails on old code in the dots-failed run,
// passes once the edge carries the stopper's calling points.
function checkCorridorTier4(w, label) {
  let edge = null, graph = null;
  try {
    graph = w.stationGraphForTier(4).graph;
    graph.edges.forEach(e => {
      const a = graph.nodeById.get(e.a), b = graph.nodeById.get(e.b);
      if (!a || !b) return;
      if ((a.name === 'Horsham' && b.name === 'Barnham')
          || (a.name === 'Barnham' && b.name === 'Horsham')) {
        edge = e;
      }
    });
  } catch (e) { /* graph not ready */ }
  check(label + ': tier-4 Horsham↔Barnham edge exists',
    !!edge, 'no such edge in the tier-4 graph');
  if (!edge) return;
  const a = graph.nodeById.get(edge.a), b = graph.nodeById.get(edge.b);
  const stations = [{name: a.name, code: a.code, lat: a.lat, lon: a.lon}]
    .concat(edge.via || [])
    .concat([{name: b.name, code: b.code, lat: b.lat, lon: b.lon}]);
  const filled = w.filledStationPoints(stations, 'uk')
    .filter(p => p && p[0] != null);
  const expanded = w.expandCorridor(filled);
  const pts = (expanded && expanded.pts) || filled;
  const viaHit = VIA.every(v => pts.some(p => km(p, v) < 1.5));
  check(label + ': tier-4 edge draws through the intermediates',
    viaHit, 'drawn pts: ' + JSON.stringify(pts));
  const chord = pts.some((p, i) => i > 0
    && km(pts[i - 1], p) > 15
    && ((km(pts[i - 1], HRH) < 2 && km(p, BAH) < 2)
      || (km(pts[i - 1], BAH) < 2 && km(p, HRH) < 2)));
  check(label + ': tier-4 edge has no straight chord segment',
    !chord, 'chord in drawn pts: ' + JSON.stringify(pts));
}
function checkTriangles(w, label) {
  const ms = trainMarkers(w).filter(m => !m.cluster);
  const close = [];
  for (let i = 0; i < ms.length; i++) {
    for (let j = i + 1; j < ms.length; j++) {
      const d = Math.hypot(ms[i].x - ms[j].x, ms[i].y - ms[j].y);
      if (d < 10) {
        close.push((ms[i].serviceId || '?') + '/'
          + (ms[j].serviceId || '?') + ' ' + d.toFixed(1) + 'px');
      }
    }
  }
  check(label + ': no two triangles share a screen position ('
    + ms.length + ' drawn)', close.length === 0,
    close.slice(0, 3).join('; '));
  const a = ms.find(m => (m.serviceId || '').startsWith('11595485'));
  const b = ms.find(m => (m.serviceId || '').startsWith('11597354'));
  if (a && b) {
    const d = Math.hypot(a.x - b.x, a.y - b.y);
    check(label + ': Crawley pair 11595485/11597354 separated',
      d >= 18, 'only ' + d.toFixed(1) + 'px apart');
  } else {
    check(label + ': Crawley pair 11595485/11597354 separated',
      false, 'pair not drawn (a=' + !!a + ' b=' + !!b + ')');
  }
}
function checkLabels(w, label) {
  const boxes = labelBoxes(w);
  const clashes = [];
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      if (overlap(boxes[i].box, boxes[j].box, 2)) {
        clashes.push('"' + boxes[i].text + '" / "'
          + boxes[j].text + '"');
      }
    }
  }
  check(label + ': no two visible labels overlap ('
    + boxes.length + ' labels)', clashes.length === 0,
    clashes.slice(0, 4).join('; '));
}
async function runScenario(dotsFail) {
  const tag = dotsFail ? 'dots-failed' : 'dots-ok';
  const dom = loadPage({fetch: makeFetch(dotsFail), width: 390,
    hash: '#pane=track&mode=station&country=uk&station=TBD'
      + '&stationName=Three+Bridges&view=map'});
  const w = dom.window, d = w.document;
  mockClock(w);
  const t0 = Date.now();
  while (Date.now() - t0 < 30000) {
    try { if (trainMarkers(w).length >= 4) break; } catch (e) {}
    await sleep(200);
  }
  await sleep(6000);
  check(tag + ': trains render', trainMarkers(w).length >= 4,
    'only ' + trainMarkers(w).length + ' markers');
  checkCorridor(w, tag + ' fit-tier');
  checkTriangles(w, tag + ' fit-tier');
  // Zoom in two steps, as James had (tier 4): labels appear and
  // the chord edge (fast-train pair) exists at this tier. Keep
  // the view centred on the hub so the corridor stays in view
  // (a bare setZoom recentres on the map centre and pans the
  // corridor out of the viewport, which clips the polylines).
  const map = w.ensureTrackMap();
  map.setView([51.117, -0.164], map.getZoom() + 2, {animate: false});
  await sleep(4000);
  check(tag + ' zoomed: tier is 4', w.currentLodTier() === 4,
    'tier ' + w.currentLodTier());
  checkCorridorTier4(w, tag + ' zoomed');
  checkTriangles(w, tag + ' zoomed');
  checkLabels(w, tag + ' zoomed');
  dom.window.close();
}
(async () => {
  await runScenario(false);
  await runScenario(true);
  summary('harness-uk-tbd-1729');
})();
