// UK other-train placement + raw serviceID labels + Labels
// toggle + faded lines (James, Three Bridges 12 Dec 2026).
//
// (a) Placement: a Darwin other-train's marker must sit ON its
// own route polyline (within ~1.5 km, not kilometres away at
// Tilgate/Maidenbower) and on the leg the timetable puts it on.
// The fixture routes carry source:'estimated' positions on the
// straight chord, so a marker that trusted the server position
// or a straight origin->destination chord would still be near
// the leg here — the leg-index check is what pins it: the
// Bognor->Victoria train must be on the Christs Hospital ->
// Horsham leg, not the Portsmouth portion or a chord.
// (b) Labels: no rendered label may show a raw Darwin
// serviceID ("11612583THBDGS_"); triangles show the RID
// digits ("11612583") instead. (c) Labels toggle off hides
// the text labels (diagram gains .hide-labels, hash gains
// labels=off) while markers stay, and back on restores them.
// (d) Faded lines: a train whose route shares no station pair
// with any drawn graph edge (the synthetic Eastbourne ->
// Hastings service, whose route never touches the hub) gets
// exactly one faded line (light blue #60a5fa, 0.4 opacity);
// trains on drawn routes get none.
const fs = require('fs');
const path = require('path');
const {loadPage, check, summary, sleep} = require('./helper');
const nowS = Math.floor(Date.now() / 1000);
const hhmm = ts => { const d = new Date(ts * 1000);
  return String(d.getHours()).padStart(2, '0') + ':'
    + String(d.getMinutes()).padStart(2, '0'); };
const S = (name, code, lat, lon) => ({name, code, lat, lon});
// Corrected seeds (12 Dec 2026): East Croydon was (51.075,
// -0.099) — 33 km south of the real station — and Gatwick
// Airport was the airport, not the station.
const ST = {
  BOG: S('Bognor Regis', 'BOG', 50.783, -0.673),
  BAH: S('Barnham', 'BAH', 50.8307, -0.6402),
  FOD: S('Ford', 'FOD', 50.8294, -0.5783),
  ARU: S('Arundel', 'ARU', 50.8480, -0.5463),
  AMY: S('Amberley', 'AMY', 50.8964, -0.5420),
  PUL: S('Pulborough', 'PUL', 50.9576, -0.5165),
  BIG: S('Billingshurst', 'BIG', 51.0152, -0.4503),
  CHH: S('Christs Hospital', 'CHH', 51.0508, -0.3639),
  HRH: S('Horsham', 'HRH', 51.0656, -0.3204),
  CRW: S('Crawley', 'CRW', 51.112, -0.187),
  TBD: S('Three Bridges', 'TBD', 51.117, -0.164),
  GTW: S('Gatwick Airport', 'GTW', 51.157, -0.161),
  HOR: S('Horley', 'HOR', 51.1689, -0.1612),
  ECR: S('East Croydon', 'ECR', 51.375, -0.093),
  CLJ: S('Clapham Junction', 'CLJ', 51.465, -0.17),
  VIC: S('London Victoria', 'VIC', 51.495, -0.144),
  LBG: S('London Bridge', 'LBG', 51.505, -0.121),
  BFR: S('London Blackfriars', 'BFR', 51.512, -0.101),
  ZFD: S('Farringdon', 'ZFD', 51.520, -0.105),
  STP: S('London St Pancras International', 'STP', 51.532, -0.126),
  FPK: S('Finsbury Park', 'FPK', 51.565, -0.106),
  SVG: S('Stevenage', 'SVG', 51.902, -0.203),
  HIT: S('Hitchin', 'HIT', 51.953, -0.268),
  LET: S('Letchworth Garden City', 'LET', 51.980, -0.240),
  BDK: S('Baldock', 'BDK', 51.993, -0.251),
  RYS: S('Royston', 'RYS', 52.053, -0.027),
  CBG: S('Cambridge', 'CBG', 52.194, 0.135),
  HHE: S('Haywards Heath', 'HHE', 51.006, -0.099),
  BUG: S('Burgess Hill', 'BUG', 50.954, -0.126),
  HSK: S('Hassocks', 'HSK', 50.924, -0.127),
  PRP: S('Preston Park', 'PRP', 50.846, -0.155),
  BTN: S('Brighton', 'BTN', 50.829, -0.141),
  CCH: S('Chichester', 'CCH', 50.837, -0.801),
  HAV: S('Havant', 'HAV', 50.854, -0.988),
  FRT: S('Fratton', 'FRT', 50.796, -1.076),
  PMS: S('Portsmouth & Southsea', 'PMS', 50.798, -1.089),
  PMH: S('Portsmouth Harbour', 'PMH', 50.797, -1.108),
  EBN: S('Eastbourne', 'EBN', 50.769, 0.276),
  BEX: S('Bexhill', 'BEX', 50.845, 0.467),
  HGS: S('Hastings', 'HGS', 50.869, 0.576),
};
// offsets are seconds from now; expected = scheduled + delay.
function route(id, origin, dest, stops, offsets, delay, operator) {
  const stations = stops.map((code, k) => {
    const s = ST[code];
    const sched = nowS + offsets[k];
    const exp = sched + (delay || 0);
    return {...s, scheduled: hhmm(sched), expected: hhmm(exp),
      scheduled_ts: sched, expected_ts: exp,
      delay_minutes: delay || 0,
      passed: exp <= nowS, is_next: false, platform: '1',
      mapped: true};
  });
  // The leg the timetable puts the train on right now.
  let leg = -1, frac = 0;
  for (let k = 1; k < stations.length; k++) {
    if (stations[k - 1].expected_ts <= nowS
        && stations[k].expected_ts >= nowS) {
      leg = k - 1;
      frac = (nowS - stations[k - 1].expected_ts)
        / (stations[k].expected_ts - stations[k - 1].expected_ts);
      break;
    }
  }
  const notDeparted = leg === -1 && stations[0].expected_ts > nowS;
  const a = notDeparted ? stations[0] : stations[Math.max(0, leg)];
  const b = notDeparted ? stations[0]
    : stations[Math.min(stations.length - 1, leg + 1)];
  const pos = {
    lat: a.lat + (b.lat - a.lat) * frac,
    lon: a.lon + (b.lon - a.lon) * frac,
    source: 'estimated',
    between: notDeparted ? null : [a.name, b.name],
    at_station: notDeparted ? a.name : null};
  stations.forEach((s, k) => { s.is_next = (leg >= 0 && k === leg + 1); });
  return {service_id: id, uid: id, country: 'uk',
    origin, destination: dest, operator: operator || 'Southern',
    status: notDeparted ? 'not yet departed' : 'running',
    delay_minutes: delay || 0, stations,
    polyline: stations.map(s => [s.lat, s.lon]),
    position: pos, next_stop: leg >= 0 ? stations[leg + 1] : stations[0],
    _leg: leg, _frac: frac, _notDeparted: notDeparted};
}
const ROUTES = {
  '11595475THBDGS__': route('11595475THBDGS__', 'Bognor Regis',
    'London Victoria',
    ['BOG', 'BAH', 'FOD', 'ARU', 'AMY', 'PUL', 'BIG', 'CHH', 'HRH',
     'CRW', 'TBD', 'GTW', 'HOR', 'ECR', 'CLJ', 'VIC'],
    [-4500, -3960, -3780, -3420, -3060, -2700, -2160, -1260, -540,
     360, 900, 1440, 1800, 3600, 5040, 5940], 240),
  '11597344THBDGS__': route('11597344THBDGS__', 'London Victoria',
    'Portsmouth Harbour',
    ['VIC', 'CLJ', 'ECR', 'GTW', 'TBD', 'CRW', 'HRH', 'CHH', 'BIG',
     'PUL', 'AMY', 'ARU', 'FOD', 'BAH', 'CCH', 'HAV', 'FRT', 'PMS',
     'PMH'],
    [-4680, -4140, -3420, -1440, -720, -180, 180, 720, 1260, 1800,
     2160, 2520, 2880, 3240, 3600, 4320, 4860, 5220, 5580], 0),
  '11587629THBDGS__': route('11587629THBDGS__', 'London Bridge',
    'Brighton',
    ['LBG', 'ECR', 'GTW', 'TBD', 'CRW', 'HHE', 'BUG', 'HSK', 'PRP',
     'BTN'],
    [-5400, -3600, -1800, -900, -540, 900, 1800, 2340, 3060, 3600], 0,
    'Thameslink'),
  '11612583THBDGS__': route('11612583THBDGS__', 'Three Bridges',
    'Cambridge',
    ['TBD', 'GTW', 'ECR', 'LBG', 'BFR', 'ZFD', 'STP', 'FPK', 'SVG',
     'HIT', 'LET', 'BDK', 'RYS', 'CBG'],
    [2700, 3240, 4500, 6300, 6840, 7200, 7560, 8100, 9900, 10800,
     11700, 12600, 13500, 16200], 0, 'Thameslink'),
  // Synthetic route-less train: its route never touches the
  // hub, so the graph has no edge for it and the faded line
  // must appear. In real boards every train calls at the hub,
  // so this exercises the safety net, not the common case.
  '11998877EBRNE__': route('11998877EBRNE__', 'Eastbourne',
    'Hastings', ['EBN', 'BEX', 'HGS'], [-900, 900, 2700], 0),
  '11595476THBDGS__': route('11595476THBDGS__', 'Bognor Regis',
    'London Victoria',
    ['BOG', 'BAH', 'FOD', 'ARU', 'AMY', 'PUL', 'BIG', 'CHH', 'HRH',
     'CRW', 'TBD', 'GTW', 'HOR', 'ECR', 'CLJ', 'VIC'],
    [900, 1440, 1620, 1980, 2340, 2700, 3240, 4140, 4860, 5760,
     6300, 6840, 7200, 9000, 10440, 11340], 0),
};
const DOTS = Object.values(ST).map(s => ({name: s.name, country: 'uk',
  lat: s.lat, lon: s.lon, code: s.code, tier: 2, imp: 3}));
DOTS.find(d => d.code === 'TBD').tier = 1;
DOTS.find(d => d.code === 'TBD').imp = 1;
function boardService(id) {
  const r = ROUTES[id];
  const hubStop = r.stations.find(s => s.code === 'TBD')
    || r.stations[0];
  return {service_id: id, uid: id, rsid: '',
    operator: r.operator, scheduled: hubStop.scheduled,
    expected: hubStop.expected, platform: '1',
    status: r.status, delay_minutes: r.delay_minutes,
    cancelled: false, origin: r.origin, destination: r.destination,
    origin_crs: r.stations[0].code,
    destination_crs: r.stations[r.stations.length - 1].code};
}
const BOARD = {station: 'TBD', station_name: 'Three Bridges',
  country: 'uk', generated_at: new Date().toISOString(),
  services: Object.keys(ROUTES).map(boardService)};
function fetchStub(url) {
  const u = String(url);
  const json = v => Promise.resolve({ok: true, status: 200,
    json: async () => JSON.parse(JSON.stringify(v)),
    text: async () => JSON.stringify(v)});
  if (u.includes('/api/network')) {
    return json({hubs: [], routes: [], zoom: 6, partial: false,
      trains: []});
  }
  // UK boards come from the legacy endpoints (the Track tab
  // asks /api/departures?station=TBD&rows=30), not the Europe
  // ones — the old Board tab asks the same with rows=10.
  if (u.includes('/api/departures') || u.includes('/api/arrivals')) {
    return json(BOARD);
  }
  if (u.includes('/api/station-routes')) {
    const ids = decodeURIComponent(u.split('ids=')[1].split('&')[0])
      .split(',');
    const routes = {};
    ids.forEach(id => { if (ROUTES[id]) routes[id] = ROUTES[id]; });
    return json({routes});
  }
  if (u.includes('/api/station-dots')) return json({stations: DOTS});
  if (u.includes('/api/status')) return json({ok: true});
  return json({});
}
function trainMarkers(d) {
  return [...d.querySelectorAll('[data-marker="train"]')];
}
function mapTrainMarkers(w) {
  const map = w.ensureTrackMap();
  const out = [];
  const seen = new Set();
  const walk = layer => {
    if (layer && layer.getLatLng && layer.options && layer.options.icon
        && !seen.has(layer)) {
      seen.add(layer);
      const el = layer.getElement && layer.getElement();
      if (el && el.querySelector('[data-marker="train"]')) {
        out.push({serviceId: el.dataset ? el.dataset.serviceId : null,
          latLng: layer.getLatLng(),
          cluster: !!el.querySelector('[data-cluster]')});
      }
    }
    if (layer && layer.eachLayer) layer.eachLayer(walk);
  };
  map.eachLayer(walk);
  return out;
}
async function waitFor(fn, t) {
  const t0 = Date.now();
  while (Date.now() - t0 < (t || 15000)) {
    try { if (fn()) return true; } catch (e) { /* retry */ }
    await sleep(50);
  }
  return false;
}
// Equirectangular point-to-segment distance in km.
function segDistKm(p, a, b) {
  const kx = Math.cos(p[0] * Math.PI / 180) * 111.32;
  const px = p[1] * kx, py = p[0] * 111.32;
  const ax = a[1] * kx, ay = a[0] * 111.32;
  const bx = b[1] * kx, by = b[0] * 111.32;
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  return {dist: Math.hypot(px - (ax + t * dx), py - (ay + t * dy)),
    legT: t};
}
function nearestLegKm(p, pts) {
  let best = {dist: Infinity, leg: -1};
  for (let i = 1; i < pts.length; i++) {
    const r = segDistKm(p, pts[i - 1], pts[i]);
    if (r.dist < best.dist) best = {dist: r.dist, leg: i - 1};
  }
  return best;
}
function interpPos(r) {
  if (r._notDeparted) return [r.stations[0].lat, r.stations[0].lon];
  const a = r.stations[r._leg], b = r.stations[r._leg + 1];
  return [a.lat + (b.lat - a.lat) * r._frac,
    a.lon + (b.lon - a.lon) * r._frac];
}
function distKm(p, q) {
  const kx = Math.cos(p[0] * Math.PI / 180) * 111.32;
  return Math.hypot((p[1] - q[1]) * kx, (p[0] - q[0]) * 111.32);
}

(async () => {
  const dom = loadPage({fetch: fetchStub, width: 800,
    hash: '#pane=track&mode=station&country=uk&station=TBD'
      + '&stationName=Three%20Bridges&view=map'});
  const w = dom.window, d = w.document;
  await waitFor(() => w.ensureTrackMap && trainMarkers(d).length >= 6,
    20000);
  check('all 6 board trains drawn as triangles',
    trainMarkers(d).length >= 6,
    'drawn=' + trainMarkers(d).length);
  // (d) Faded lines: one for the route-less train, none for
  // trains on drawn routes. Checked at the FIT zoom: at zoom
  // 11 the Eastbourne->Hastings route is outside the viewport
  // and its faded line is legitimately clipped away. jsdom
  // uses the SVG renderer, so the faded polylines are <path>
  // elements in the DOM.
  const faded = [...d.querySelectorAll('path.other-train-faded-line')];
  check('exactly one faded line is drawn (route-less train only)',
    faded.length === 1, 'faded=' + faded.length);
  if (faded.length === 1) {
    check('faded line is light blue at 0.4 opacity',
      faded[0].getAttribute('stroke') === '#60a5fa'
      && faded[0].getAttribute('stroke-opacity') === '0.4',
      'stroke=' + faded[0].getAttribute('stroke')
      + ' opacity=' + faded[0].getAttribute('stroke-opacity'));
  }
  // Placement is judged at a readable zoom, not the wide fit:
  // the pixel-space spread ring is 22 px, which is kilometres
  // at fit zoom (~7-8 for this span) and ~1 km at zoom 11 —
  // James's screenshots are at the readable zoom, and the
  // spread is designed to separate markers, not to shove them
  // kilometres sideways off their line.
  const map = w.ensureTrackMap();
  const fitZoom = map.getZoom();
  check('initial fit zoom is wide (span covers Cambridge..Portsmouth)',
    fitZoom <= 9, 'fitZoom=' + fitZoom);
  map.setZoom(11);
  await waitFor(() => trainMarkers(d).length >= 6, 15000);
  // Let the zoom-end re-render settle: marker positions are
  // recomputed (spread is pixel-space, so it changes with
  // zoom) — poll until the Bognor train's marker stops moving.
  const posOf = id => {
    const m = mapTrainMarkers(w).find(x => x.serviceId === id);
    return m ? [m.latLng.lat, m.latLng.lng] : null;
  };
  let settled = false;
  for (let i = 0; i < 10 && !settled; i++) {
    const a = posOf('11595475THBDGS__');
    await sleep(400);
    const b = posOf('11595475THBDGS__');
    settled = !!a && !!b && distKm(a, b) < 0.05;
  }
  check('markers settle after zooming in', settled);
  const markers = mapTrainMarkers(w);
  const byId = {};
  markers.forEach(m => { if (m.serviceId) byId[m.serviceId] = m; });
  // (a) Placement: on the route polyline, on the right leg.
  const expectedLegs = {
    '11595475THBDGS__': {legs: [7, 8, 9], maxKm: 1.5},
    '11597344THBDGS__': {legs: [4, 5, 6], maxKm: 1.5},
    '11587629THBDGS__': {legs: [3, 4, 5], maxKm: 1.5},
    '11612583THBDGS__': {legs: [0, 1], maxKm: 2.5},
    '11998877EBRNE__': {legs: [0, 1], maxKm: 1.5},
    '11595476THBDGS__': {legs: [0, 1], maxKm: 2.5},
  };
  Object.entries(expectedLegs).forEach(([id, exp]) => {
    const m = byId[id];
    check('marker drawn for ' + id, !!m,
      'drawn=' + JSON.stringify(Object.keys(byId)));
    if (!m) return;
    const r = ROUTES[id];
    const p = [m.latLng.lat, m.latLng.lng];
    const near = nearestLegKm(p, r.polyline);
    check(id + ' sits on its route polyline (<= '
      + exp.maxKm + ' km)',
      near.dist <= exp.maxKm, 'dist=' + near.dist.toFixed(2)
        + ' km leg=' + near.leg);
    check(id + ' is on the timetable leg ' + exp.legs.join('/')
      + ' (not a chord/portion)',
      exp.legs.includes(near.leg),
      'leg=' + near.leg + ' expected leg=' + r._leg);
    if (!r._notDeparted) {
      check(id + ' within 3 km of the timetable position',
        distKm(p, interpPos(r)) <= 3,
        'dist=' + distKm(p, interpPos(r)).toFixed(2) + ' km');
    }
    // No Portsmouth stop on the Bognor portion, no Bognor stop
    // on the Portsmouth portion: the fan is gone at the data
    // level (server test covers it too) — the polyline itself
    // must not pass near Portsmouth for the joining train.
    if (id === '11595475THBDGS__') {
      const pmh = [ST.PMH.lat, ST.PMH.lon];
      const nearPmh = nearestLegKm(pmh, r.polyline);
      check('Bognor->Victoria polyline stays away from Portsmouth',
        nearPmh.dist > 5, 'dist=' + nearPmh.dist.toFixed(1) + ' km');
    }
  });
  // (b) Labels: no raw Darwin serviceID anywhere rendered.
  const labelTexts = [...d.querySelectorAll(
    '.lod-label, .station-graph-label, .line-train-label,'
    + ' .line-row-label, #stationDepartures td,'
    + ' #stationArrivals td')]
    .map(el => el.textContent || '');
  const rawShown = labelTexts.filter(t => /THBDGS_|EBRNE__/.test(t));
  check('no rendered label shows a raw Darwin serviceID',
    rawShown.length === 0, 'raw=' + JSON.stringify(rawShown));
  const ridShown = labelTexts.some(t => /\b11595475\b/.test(t))
    || labelTexts.some(t => /\b11612583\b/.test(t));
  check('a triangle/board label shows the RID digits instead',
    ridShown, 'labels=' + JSON.stringify(labelTexts.slice(0, 12)));
  // (c) Labels toggle.
  const toggle = d.getElementById('showLabelsToggle');
  check('Labels toggle exists next to the other toggles', !!toggle,
    'toggle=' + !!toggle);
  check('Labels toggle defaults ON', !!toggle && toggle.checked);
  const before = trainMarkers(d).length;
  toggle.checked = false;
  toggle.dispatchEvent(new w.Event('change', {bubbles: true}));
  await sleep(100);
  check('Labels off adds .hide-labels to the diagram',
    d.getElementById('trackDiagram')
      .classList.contains('hide-labels'));
  check('Labels off puts labels=off in the hash',
    (w.location.hash || '').includes('labels=off'),
    'hash=' + w.location.hash);
  check('Labels off keeps the train markers',
    trainMarkers(d).length === before,
    'before=' + before + ' after=' + trainMarkers(d).length);
  const css = fs.readFileSync(path.join(__dirname, '..', '..',
    'static', 'dashboard.css'), 'utf8');
  check('CSS hides map + line labels under .hide-labels',
    css.includes('#trackDiagram.hide-labels .leaflet-tooltip.lod-label')
    && css.includes('#trackDiagram.hide-labels .station-graph-label')
    && css.includes('#trackDiagram.hide-labels .line-train-label'),
    'rule present=' + css.includes('hide-labels'));
  toggle.checked = true;
  toggle.dispatchEvent(new w.Event('change', {bubbles: true}));
  await sleep(100);
  check('Labels back on removes .hide-labels',
    !d.getElementById('trackDiagram')
      .classList.contains('hide-labels'));
  dom.window.close();
  summary('harness-uk-labels-position');
})();
