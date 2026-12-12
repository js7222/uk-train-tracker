// Station-view triangles on their lines + counter truth
// (James, Three Bridges station view, 12 Dec 2026, 16:00 GMT):
// "Showing 14 of 18 trains — zoom in for more", but several
// orange triangles sat OFF any train line — two floating south
// of Crawley/Three Bridges station, one at Horsham next to a
// "Peterborough" destination label. Fixtures are the live
// Three Bridges boards (~16:06) and the /api/station-routes
// payloads for the board trains, captured the same hour.
//
// Invariants:
//  (1) Every drawn train triangle sits on its own route's
//      drawn polyline (within 0.5 km). Board-spine fallback
//      trains (route fetch failed in the capture: 11587635,
//      11595481, 11612541) are exempt — they have no route
//      payload to check against, only a pseudo-spine.
//  (2) The counter equals the triangles actually drawn in the
//      current viewport: parse "Showing N of M" and count the
//      train markers Leaflet really added whose position is
//      inside the map bounds (a collapsed "+n" cluster badge
//      counts as one marker).
const fs = require('fs');
const path = require('path');
const {loadPage, check, summary, sleep} = require('./helper');
const FX = path.join(__dirname, '..', 'fixtures');
const load = f => JSON.parse(fs.readFileSync(path.join(FX, f), 'utf8'));
const loadRoutes = dir => {
  const out = {};
  fs.readdirSync(path.join(FX, dir)).forEach(f => {
    out[f.slice(0, -5)] = load(path.join(dir, f));
  });
  return out;
};
const DEPS = load('darwin-tbd-deps-1606.json');
const ARRS = load('darwin-tbd-arrs-1606.json');
const ROUTES = loadRoutes('darwin-tbd-routes');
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
  if (u.includes('/api/departures')) return json(DEPS);
  if (u.includes('/api/arrivals')) return json(ARRS);
  if (u.includes('/api/station-routes')) {
    const ids = decodeURIComponent(u.split('ids=')[1].split('&')[0])
      .split(',');
    const out = {};
    ids.forEach(id => { if (ROUTES[id]) out[id] = ROUTES[id]; });
    return json({routes: out});
  }
  if (u.includes('/api/station-dots')) return json(DOTS);
  if (u.includes('/api/status')) return json({source: 'darwin'});
  if (u.includes('/api/watchlist')) return json({trains: []});
  return json({});
}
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
          fallback: ds.fallback === 'board-spine',
        });
      }
    }
    if (layer && layer.eachLayer) layer.eachLayer(walk);
  };
  map.eachLayer(walk);
  return out;
}
function drawnPolyline(w, route) {
  const filled = w.filledStationPoints(route.stations, 'uk')
    .filter(p => p && p[0] != null && p[1] != null);
  if (filled.length < 2) return null;
  const expanded = w.expandCorridor(filled);
  return (expanded && expanded.pts && expanded.pts.length >= 2)
    ? expanded.pts : filled;
}

(async () => {
  const dom = loadPage({fetch: fetchStub, width: 390,
    hash: '#pane=track&mode=station&country=uk&station=TBD'
      + '&stationName=Three+Bridges&view=map'});
  const w = dom.window, d = w.document;
  const t0 = Date.now();
  while (Date.now() - t0 < 20000) {
    try { if (trainMarkers(w).length >= 2) break; }
    catch (e) { /* map not ready yet */ }
    await sleep(100);
  }
  await sleep(4000);
  const markers = trainMarkers(w);
  check('station: train triangles appear', markers.length >= 2,
    'only ' + markers.length + ' markers in 20s');
  const hintText = (d.getElementById('lodHint').textContent || '').trim();
  const hm = /(\d+) of (\d+) trains drawn/.exec(hintText);
  const bounds = w.ensureTrackMap().getBounds().pad(0.05);
  const inView = markers.filter(m =>
    bounds.contains(w.L.latLng(m.latLng.lat, m.latLng.lng)));
  check('station: counter equals triangles drawn in view ('
      + hintText + ', drawn ' + markers.length
      + ', in view ' + inView.length + ')',
    hm != null && Number(hm[1]) === inView.length,
    'claimed ' + (hm && hm[1]) + ' but ' + inView.length
      + ' markers in view (' + markers.length + ' drawn)');
  let attributed = 0, skipped = 0;
  const offLine = [];
  markers.forEach(m => {
    if (m.fallback) { skipped++; return; } // board-spine pseudo-route
    const ids = m.serviceId ? [m.serviceId] : m.serviceIds;
    if (!ids.length) {
      offLine.push('(no service id on marker)');
      return;
    }
    const route = ROUTES[ids[0]];
    if (!route) { skipped++; return; } // route not captured live
    const line = drawnPolyline(w, route);
    if (!line) { skipped++; return; }
    attributed++;
    const dist = polyDistKm([m.latLng.lat, m.latLng.lng], line);
    if (dist > 0.5) {
      offLine.push(ids[0] + ' ' + dist.toFixed(2) + ' km off its line');
    }
  });
  check('station: every triangle sits on its route line',
    offLine.length === 0 && attributed >= 3,
    offLine.slice(0, 5).join('; ')
      || ('only ' + attributed + ' attributed, ' + skipped + ' skipped'));
  dom.window.close();
  summary('harness-uk-station-count');
})();
