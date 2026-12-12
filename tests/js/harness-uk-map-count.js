// Train-view map counter truth + triangles on their lines
// (James, 12 Dec 2026): on the 16:05 London Victoria ->
// Portsmouth Harbour train (11597353), checked live in Map
// view 15:58-16:01 before departure, the "Other trains nearby"
// panel listed 14-17 trains but the map showed ONE other-train
// triangle while the counter claimed "Showing 10 of 16" then
// "11 of 17". Fixtures are the live-captured payloads: the
// /api/nearby response (~16:03) and the /api/route payload for
// the tracked train + all 13 others.
//
// Invariants:
//  (1) The counter equals the triangles actually drawn: parse
//      "Showing N of M" and count the train markers Leaflet
//      really added (a collapsed "+n" cluster badge counts as
//      one marker — it shows its train count itself).
//  (2) Every drawn triangle sits on its own route's drawn
//      polyline (within 0.5 km), spread/nudge offsets included.
// Both are checked in live mode and in replay at 11:04:12
// (60x) — the replay clock is what the 16:00 check inherited,
// and it is where the mismatch reproduced in jsdom (4 markers
// drawn, hint claiming 8).
const fs = require('fs');
const path = require('path');
const {loadPage, check, summary, sleep} = require('./helper');
const FX = path.join(__dirname, '..', 'fixtures');
const load = f => JSON.parse(fs.readFileSync(path.join(FX, f), 'utf8'));
const loadRoutes = dir => {
  const out = {};
  fs.readdirSync(path.join(FX, dir)).forEach(f => {
    out[f.slice(6, -5)] = load(path.join(dir, f));
  });
  return out;
};
const NEARBY = load('darwin-11597353-nearby-1605.json');
const ROUTES = loadRoutes('darwin-1605-routes');
const DOTS = load('station-dots-live-2026-12-12.json');

function fetchStub(url) {
  const u = String(url);
  const json = v => Promise.resolve({ok: true, status: 200,
    json: async () => JSON.parse(JSON.stringify(v)),
    text: async () => JSON.stringify(v)});
  if (u.includes('/api/network')) {
    return json({hubs: [], routes: [], zoom: 6, partial: false,
      trains: []});
  }
  if (u.includes('/api/nearby')) return json(NEARBY);
  if (u.includes('/api/route')) {
    const m = u.match(/serviceId=([^&]*)/);
    const id = m ? decodeURIComponent(m[1]) : '';
    return json(ROUTES[id] || {error: 'not found'});
  }
  if (u.includes('/api/station-dots')) return json(DOTS);
  if (u.includes('/api/status')) return json({source: 'darwin'});
  return json({});
}
// Distance from a point to a polyline (km), equirectangular.
function polyDistKm(p, pts) {
  const kx = Math.cos(p[0] * Math.PI / 180) * 111.32;
  const px = p[1] * kx, py = p[0] * 111.32;
  let best = Infinity;
  for (let i = 1; i < pts.length; i++) {
    const ax = pts[i - 1][1] * kx, ay = pts[i - 1][0] * 111.32,
      bx = pts[i][1] * kx, by = pts[i][0] * 111.32;
    const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
    let t = len2 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    best = Math.min(best,
      Math.hypot(px - (ax + t * dx), py - (ay + t * dy)));
  }
  return best;
}
// Train markers actually added to the Leaflet map: walk the
// layer tree for [data-marker="train"] elements. A cluster
// badge ([data-cluster]) is one marker.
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
        const m = el.matches('[data-marker="train"]')
          ? el : el.querySelector('[data-marker="train"]');
        // dataset.serviceId is set on the outer marker element
        // (marker.getElement()); the inner triangle div may not
        // carry it.
        const ds = el.dataset || {};
        out.push({
          latLng: layer.getLatLng(),
          serviceId: ds.serviceId || m.dataset.serviceId || '',
          serviceIds: ((ds.serviceIds || m.dataset.serviceIds || ''))
            .split(',').filter(Boolean),
          cluster: !!el.querySelector('[data-cluster]'),
        });
      }
    }
    if (layer && layer.eachLayer) layer.eachLayer(walk);
  };
  map.eachLayer(walk);
  return out;
}
function hintClaimed(d) {
  const text = (d.getElementById('lodHint').textContent || '').trim();
  const m = /(\d+) of (\d+) trains drawn/.exec(text);
  return m ? {shown: Number(m[1]), total: Number(m[2]), text}
    : {shown: null, total: null, text};
}
async function waitForMarkers(w, min, timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < (timeoutMs || 20000)) {
    try { if (trainMarkers(w).length >= min) return true; }
    catch (e) { /* map not ready yet */ }
    await sleep(100);
  }
  return false;
}
// The drawn polyline of a route, via the page's own geometry:
// filled calling points + corridor expansion.
function drawnPolyline(w, route) {
  const filled = w.filledStationPoints(route.stations, 'uk')
    .filter(p => p && p[0] != null && p[1] != null);
  if (filled.length < 2) return null;
  const expanded = w.expandCorridor(filled);
  return (expanded && expanded.pts && expanded.pts.length >= 2)
    ? expanded.pts : filled;
}
function checkMarkers(w, label) {
  const d = w.document;
  const markers = trainMarkers(w);
  const hint = hintClaimed(d);
  check(label + ': counter claims the triangles drawn ('
      + hint.text + ', drawn ' + markers.length + ')',
    hint.shown != null && hint.shown === markers.length,
    'claimed ' + hint.shown + ' but ' + markers.length
      + ' markers on the map');
  check(label + ': counter total covers the tracked train + others',
    hint.total != null && hint.total >= markers.length,
    'total ' + hint.total);
  let attributed = 0, offLine = [];
  markers.forEach(m => {
    const ids = m.serviceId ? [m.serviceId] : m.serviceIds;
    if (!ids.length) {
      offLine.push('(no service id on marker)');
      return;
    }
    // A cluster stands at one station shared by its members:
    // it must sit on the first member's line.
    const route = ROUTES[ids[0]];
    if (!route) { offLine.push(ids[0] + ' (no route fixture)'); return; }
    const line = drawnPolyline(w, route);
    if (!line) return;
    attributed++;
    const dist = polyDistKm([m.latLng.lat, m.latLng.lng], line);
    if (dist > 0.5) {
      offLine.push(ids[0] + ' ' + dist.toFixed(2) + ' km off its line');
    }
  });
  check(label + ': every drawn triangle sits on its route line',
    offLine.length === 0,
    offLine.slice(0, 4).join('; ') || 'all ' + attributed + ' on line');
  return markers.length;
}

(async () => {
  // Live mode (train departed 16:05; the harness clock is real
  // time, so this runs as a departed train).
  const dom = loadPage({fetch: fetchStub, width: 390,
    hash: '#pane=track&mode=train&country=uk'
      + '&serviceId=11597353VICTRIC_&view=map&others=on'
      + '&branches=off&stations=on&labels=on'});
  const w = dom.window;
  check('live: other-train triangles appear',
    await waitForMarkers(w, 2), 'fewer than 2 markers in 20s');
  await sleep(3000);
  checkMarkers(w, 'live');
  dom.window.close();

  // Replay mode at 11:04:12, 60x — the mismatch as first
  // reproduced: 4 markers drawn, hint claiming 8.
  const dom2 = loadPage({fetch: fetchStub, width: 390,
    hash: '#pane=track&mode=train&country=uk'
      + '&serviceId=11597353VICTRIC_&view=map&others=on'
      + '&branches=off&stations=on&labels=on'
      + '&replay=2026-12-12T11:04:12&speed=60'});
  const w2 = dom2.window;
  check('replay: other-train triangles appear',
    await waitForMarkers(w2, 2), 'fewer than 2 markers in 20s');
  await sleep(3000);
  checkMarkers(w2, 'replay');
  dom2.window.close();

  summary('harness-uk-map-count');
})();
