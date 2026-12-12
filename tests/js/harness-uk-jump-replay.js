// UK Jump-to + replay slider + same-route spread (James, 12 Dec
// 2026, London Victoria -> Portsmouth Harbour screenshots).
//
// (a) Jump-to: exactly ONE date input (the old date+time pair
// looked like a range, and the time box was redundant — the
// replay slider sets the time). The box always shows the
// selected date: today in Live mode. Picking a past date shows
// a plain "Replay is for today only" note instead of silently
// doing nothing.
// (b) Slider: min is 00:00 (start of the zoned day), max is
// now (thumb pinned at now in Live), end label reads "Now".
// (c) Same-route spread: a Victoria -> Portsmouth tracked train
// with several same-route others must show them spread along
// the tracked route — at least 4 same-route triangles, each on
// the tracked route polyline, across at least 3 distinct route
// segments, not clustered at the hub.
const {loadPage, check, summary, sleep} = require('./helper');
const nowS = Math.floor(Date.now() / 1000);
const hhmm = ts => { const d = new Date(ts * 1000);
  return String(d.getHours()).padStart(2, '0') + ':'
    + String(d.getMinutes()).padStart(2, '0'); };
const S = (name, code, lat, lon) => ({name, code, lat, lon});
const ST = {
  VIC: S('London Victoria', 'VIC', 51.495, -0.144),
  CLJ: S('Clapham Junction', 'CLJ', 51.465, -0.17),
  ECR: S('East Croydon', 'ECR', 51.375, -0.093),
  PUR: S('Purley', 'PUR', 51.336, -0.106),
  HOR: S('Horley', 'HOR', 51.1689, -0.1612),
  GTW: S('Gatwick Airport', 'GTW', 51.157, -0.161),
  TBD: S('Three Bridges', 'TBD', 51.117, -0.164),
  CRW: S('Crawley', 'CRW', 51.112, -0.187),
  HRH: S('Horsham', 'HRH', 51.0656, -0.3204),
  CHH: S('Christs Hospital', 'CHH', 51.0508, -0.3639),
  BIG: S('Billingshurst', 'BIG', 51.0152, -0.4503),
  PUL: S('Pulborough', 'PUL', 50.9576, -0.5165),
  AMY: S('Amberley', 'AMY', 50.8964, -0.5420),
  ARU: S('Arundel', 'ARU', 50.8480, -0.5463),
  FOD: S('Ford', 'FOD', 50.8294, -0.5783),
  BAH: S('Barnham', 'BAH', 50.8307, -0.6402),
  CCH: S('Chichester', 'CCH', 50.837, -0.801),
  HAV: S('Havant', 'HAV', 50.854, -0.988),
  FRT: S('Fratton', 'FRT', 50.796, -1.076),
  PMS: S('Portsmouth & Southsea', 'PMS', 50.798, -1.089),
  PMH: S('Portsmouth Harbour', 'PMH', 50.797, -1.108),
  LBG: S('London Bridge', 'LBG', 51.505, -0.121),
  HHE: S('Haywards Heath', 'HHE', 51.006, -0.099),
  BTN: S('Brighton', 'BTN', 50.829, -0.141),
};
const TRACK_STOPS = ['VIC', 'CLJ', 'ECR', 'PUR', 'HOR', 'GTW', 'TBD',
  'CRW', 'HRH', 'CHH', 'BIG', 'PUL', 'AMY', 'ARU', 'FOD', 'BAH',
  'CCH', 'HAV', 'FRT', 'PMS', 'PMH'];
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
// Tracked 14:35 Victoria -> Portsmouth Harbour, 10 min out of
// Victoria (between Clapham Junction and East Croydon, as in
// James's 14:22 screenshot). Times are ~6 min apart per stop.
// Each train sits mid-leg, well outside the client's +/-120 s
// at-station window (positionAt parks a train at a stop within
// 2 min of its expected time), so markers interpolate along
// the leg instead of sitting on a station.
const TRACKED = route('11597348VICTRIC_', 'London Victoria',
  'Portsmouth Harbour', TRACK_STOPS,
  [-720, -540, -300, 300, 540, 780, 1020, 1260, 1560, 1920, 2220,
   2520, 2820, 3120, 3420, 3720, 4020, 4380, 4680, 4860, 5040], 0);
// Same-route others, spread along the whole route in timetable
// order: Purley-Horley (the gap James asked about), Horsham,
// Barnham-Chichester, and two coming the other way.
const OTHERS = [
  route('11597347HORLEY__', 'London Victoria', 'Portsmouth Harbour',
    TRACK_STOPS,
    [-960, -780, -540, -300, 300, 540, 780, 1020, 1320, 1680,
     1980, 2280, 2580, 2880, 3180, 3480, 3780, 4140, 4440,
     4620, 4800], 0),
  route('11597345HORSHAM_', 'London Victoria', 'Portsmouth Harbour',
    TRACK_STOPS,
    [-2460, -2280, -2040, -1800, -1560, -1320, -1080, -840, -300,
     300, 660, 960, 1260, 1560, 1860, 2160, 2460, 2820, 3120,
     3300, 3480], 0),
  route('11597344HAVANT__', 'London Victoria', 'Portsmouth Harbour',
    TRACK_STOPS,
    [-4200, -4020, -3780, -3540, -3300, -3060, -2820, -2580,
     -2040, -1680, -1320, -1020, -720, -540, -420, -300, 300,
     660, 960, 1140, 1320], 0),
  route('11597352FRATTON_', 'Portsmouth Harbour', 'London Victoria',
    [...TRACK_STOPS].reverse(),
    [-1920, -1740, -1500, -300, 300, 660, 960, 1260, 1560,
     1860, 2160, 2520, 2880, 3240, 3480, 3720, 3960, 4200,
     4440, 4680, 4860], 0),
  route('11595515FRATTON_', 'Portsmouth Harbour', 'London Victoria',
    [...TRACK_STOPS].reverse(),
    [-300, 300, 540, 780, 1080, 1380, 1680, 1980, 2280, 2580,
     2880, 3180, 3480, 3780, 4080, 4380, 4620, 4860, 5100,
     5340, 5520], 0),
  // Corridor train (Brighton line): shares ECR/GTW/TBD only.
  route('11587633ECROYDN_', 'Bedford', 'Brighton',
    ['LBG', 'ECR', 'GTW', 'TBD', 'CRW', 'HHE', 'BTN'],
    [-2460, -300, 300, 600, 840, 1380, 2580], 0, 'Thameslink'),
];
const SAME_ROUTE = ['11597347HORLEY__', '11597345HORSHAM_',
  '11597344HAVANT__', '11597352FRATTON_', '11595515FRATTON_'];
const DOTS = Object.values(ST).map(s => ({name: s.name, country: 'uk',
  lat: s.lat, lon: s.lon, code: s.code, tier: 2, imp: 3}));
function otherPayload(r) {
  return {service_id: r.service_id, uid: r.service_id, country: 'uk',
    origin: r.origin, destination: r.destination,
    operator: r.operator, status: r.status,
    delay_minutes: r.delay_minutes, position: r.position,
    stations: r.stations, polyline: r.polyline,
    next_stop: r.next_stop};
}
function fetchStub(url) {
  const u = String(url);
  const json = v => Promise.resolve({ok: true, status: 200,
    json: async () => JSON.parse(JSON.stringify(v)),
    text: async () => JSON.stringify(v)});
  if (u.includes('/api/network')) {
    return json({hubs: [], routes: [], zoom: 6, partial: false,
      trains: []});
  }
  if (u.includes('/api/route')) {
    // Each other train's route is fetched individually for the
    // map (trackBranches); returning the tracked route for every
    // id would dedupe them all away as the main train.
    const m = u.match(/serviceId=([^&]*)/);
    const id = m ? decodeURIComponent(m[1]) : '';
    const all = [TRACKED].concat(OTHERS);
    const hit = all.find(r => r.service_id === id);
    return json(hit || TRACKED);
  }
  if (u.includes('/api/nearby')) {
    return json({tracked: TRACKED,
      others: OTHERS.map(otherPayload),
      total_others: OTHERS.length, partial: false, note: null});
  }
  if (u.includes('/api/station-dots')) return json({stations: DOTS});
  if (u.includes('/api/status')) return json({ok: true});
  return json({});
}
function trainMarkers(d) {
  return [...d.querySelectorAll('[data-marker="train"]')];
}
function mapTrainMarkers(w) {
  // Train-mode nearby triangles carry no service id on the
  // element (unlike station-mode board triangles, which are
  // wrapped); the marker span itself has data-marker="train",
  // so match the element itself as well as descendants. Trains
  // are identified by position against the fixture positions.
  const map = w.ensureTrackMap();
  const out = [];
  const seen = new Set();
  const walk = layer => {
    if (layer && layer.getLatLng && layer.options && layer.options.icon
        && !seen.has(layer)) {
      seen.add(layer);
      const el = layer.getElement && layer.getElement();
      if (el && (el.matches('[data-marker="train"]')
          || el.querySelector('[data-marker="train"]'))) {
        const m = el.matches('[data-marker="train"]') ? el
          : el.querySelector('[data-marker="train"]');
        out.push({latLng: layer.getLatLng(),
          tracked: m.classList.contains('train-marker-tracked')
            || m.classList.contains('line-train-tracked'),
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
function distKm(p, q) {
  const kx = Math.cos(p[0] * Math.PI / 180) * 111.32;
  return Math.hypot((p[1] - q[1]) * kx, (p[0] - q[0]) * 111.32);
}

(async () => {
  const dom = loadPage({fetch: fetchStub, width: 800,
    hash: '#pane=track&mode=train&country=uk'
      + '&serviceId=11597348VICTRIC_&view=map'});
  const w = dom.window, d = w.document;
  await waitFor(() => trainMarkers(d).length >= 6, 20000);
  check('tracked train plus 6 others drawn as triangles',
    trainMarkers(d).length >= 7,
    'drawn=' + trainMarkers(d).length);

  // (a) Jump-to: exactly one date box, showing today.
  const jumpInputs = [...d.querySelectorAll('.jump-to input')];
  check('Jump-to has exactly one input box',
    jumpInputs.length === 1, 'inputs=' + jumpInputs.length);
  check('no separate time input remains',
    !d.getElementById('replayTime'));
  const dateEl = d.getElementById('replayDate');
  check('Jump-to date input exists', !!dateEl);
  const tz = 'Europe/London';
  const parts = w.zonedParts(Date.now(), tz);
  const pad = n => String(n).padStart(2, '0');
  const today = parts.year + '-' + pad(parts.month) + '-'
    + pad(parts.day);
  check('Jump-to box shows today in Live mode',
    !!dateEl && dateEl.value === today,
    'value=' + (dateEl && dateEl.value) + ' today=' + today);
  // Past date: plain note, view stays live.
  const yesterday = new Date(Date.now() - 86400000);
  const yParts = w.zonedParts(yesterday.getTime(), tz);
  const yStr = yParts.year + '-' + pad(yParts.month) + '-'
    + pad(yParts.day);
  dateEl.value = yStr;
  dateEl.dispatchEvent(new w.Event('change', {bubbles: true}));
  await sleep(150);
  const note = d.getElementById('replayDateNote');
  check('past date shows the today-only note',
    !!note && note.style.display !== 'none'
    && /today only/i.test(note.textContent || ''),
    'note=' + (note && note.textContent));
  check('past date leaves the view live',
    (d.getElementById('replayClock').textContent || '')
      .indexOf('Live') === 0,
    'clock=' + d.getElementById('replayClock').textContent);
  check('date box resets to today after the past-date note',
    dateEl.value === today,
    'value=' + dateEl.value);
  // Picking today while live stays live and clears the note.
  dateEl.value = today;
  dateEl.dispatchEvent(new w.Event('change', {bubbles: true}));
  await sleep(150);
  check('picking today clears the today-only note',
    !note || note.style.display === 'none');

  // (b) Slider bounds: midnight to now, end label "Now".
  const slider = d.getElementById('replaySlider');
  check('replay slider exists', !!slider);
  const startMs = w.startOfZonedDayMs(Date.now(), tz);
  const minS = Math.floor(startMs / 1000);
  const nowNow = Math.floor(Date.now() / 1000);
  check('slider min is 00:00 (start of the zoned day)',
    slider && Math.abs(Number(slider.min) - minS) <= 2,
    'min=' + (slider && slider.min) + ' expected=' + minS);
  check('slider max is now (never beyond now)',
    slider && Number(slider.max) <= nowNow + 1
    && Number(slider.max) >= nowNow - 5,
    'max=' + (slider && slider.max) + ' now=' + nowNow);
  check('slider thumb is pinned at now in Live mode',
    slider && Math.abs(Number(slider.value) - nowNow) <= 5,
    'value=' + (slider && slider.value) + ' now=' + nowNow);
  check('slider start label reads 00:00',
    (d.getElementById('replayStartLabel').textContent || '')
      === '00:00',
    'label=' + d.getElementById('replayStartLabel').textContent);
  check('slider end label reads Now',
    (d.getElementById('replayEndLabel').textContent || '') === 'Now',
    'label=' + d.getElementById('replayEndLabel').textContent);
  // The max tracks now: it advances as time passes.
  const maxBefore = Number(slider.max);
  await sleep(2100);
  check('slider max advances with now',
    Number(slider.max) >= maxBefore + 1,
    'before=' + maxBefore + ' after=' + slider.max);

  // (c) Same-route spread, judged at a readable zoom (the
  // pixel-space spread ring is 22 px, kilometres at fit zoom
  // and ~1 km at zoom 11). Markers are identified by position:
  // each same-route fixture train has a distinct timetable
  // position, so a drawn triangle within 3 km of it is that
  // train; the tracked triangle is excluded by class.
  const map = w.ensureTrackMap();
  map.setZoom(11);
  await waitFor(() => trainMarkers(d).length >= 7, 15000);
  const firstPos = () => {
    const ms = mapTrainMarkers(w).filter(m => !m.tracked);
    return ms.length ? [ms[0].latLng.lat, ms[0].latLng.lng] : null;
  };
  let settled = false;
  for (let i = 0; i < 10 && !settled; i++) {
    const a = firstPos();
    await sleep(400);
    const b = firstPos();
    settled = !!a && !!b && distKm(a, b) < 0.05;
  }
  check('markers settle after zooming in', settled);
  const markers = mapTrainMarkers(w).filter(m => !m.tracked);
  check('6 other-train triangles drawn on the map (tracked excluded)',
    markers.length === 6, 'drawn=' + markers.length);
  const polyline = TRACKED.polyline;
  const legsSeen = new Set();
  let onRoute = 0;
  const byId = {};
  OTHERS.forEach(r => { byId[r.service_id] = r; });
  SAME_ROUTE.forEach(id => {
    const r = byId[id];
    const expected = [r.position.lat, r.position.lon];
    let best = null, bestD = Infinity;
    markers.forEach(m => {
      const p = [m.latLng.lat, m.latLng.lng];
      const dd = distKm(p, expected);
      if (dd < bestD) { bestD = dd; best = p; }
    });
    check('same-route triangle drawn for ' + id, bestD <= 3,
      'nearest=' + bestD.toFixed(2) + ' km');
    if (bestD > 3) return;
    const near = nearestLegKm(best, polyline);
    check(id + ' sits on the tracked route polyline (<= 1.5 km)',
      near.dist <= 1.5,
      'dist=' + near.dist.toFixed(2) + ' km leg=' + near.leg);
    if (near.dist <= 1.5) { onRoute++; legsSeen.add(near.leg); }
  });
  check('at least 4 same-route triangles on the route',
    onRoute >= 4, 'onRoute=' + onRoute);
  check('same-route triangles spread across >= 3 route segments',
    legsSeen.size >= 3,
    'legs=' + JSON.stringify([...legsSeen].sort((a, b) => a - b)));
  // The Purley-Horley gap James asked about has a train on it.
  const gapR = byId['11597347HORLEY__'];
  const gapPos = [gapR.position.lat, gapR.position.lon];
  let gapBest = null, gapD = Infinity;
  markers.forEach(m => {
    const p = [m.latLng.lat, m.latLng.lng];
    const dd = distKm(p, gapPos);
    if (dd < gapD) { gapD = dd; gapBest = p; }
  });
  if (gapBest && gapD <= 3) {
    const near = nearestLegKm(gapBest, polyline);
    check('a same-route train is on the Purley-Horley stretch',
      near.leg === 3 || near.leg === 4,
      'leg=' + near.leg);
  } else {
    check('a same-route train is on the Purley-Horley stretch',
      false, 'nearest=' + gapD.toFixed(2) + ' km');
  }
  // The Brighton-line corridor train is drawn on its shared
  // stretch too (East Croydon -> Gatwick), not only in the list.
  const btnR = byId['11587633ECROYDN_'];
  const btnPos = [btnR.position.lat, btnR.position.lon];
  let btnD = Infinity;
  markers.forEach(m => {
    btnD = Math.min(btnD,
      distKm([m.latLng.lat, m.latLng.lng], btnPos));
  });
  check('Brighton-line corridor train is drawn on the shared stretch',
    btnD <= 3, 'nearest=' + btnD.toFixed(2) + ' km');
  summary('harness-uk-jump-replay');
  // The page runs a 1 s clock interval (and polling timers in
  // track mode), which would keep the node process alive after
  // the checks finish; closing the jsdom window clears them.
  dom.window.close();
})();
