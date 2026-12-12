// Labels, Three Bridges station view, live 18:39-18:41 GMT
// 12 Dec 2026 (James's screenshots after the 3d90a64 fix).
// Fixtures are the live TBD boards + routes + dots captured
// 17:28-17:32, plus ONE synthetic service (see below).
//
// (a) Gatwick Airport doubled: at zoomed-in level two
//     "Gatwick Airport" labels sat on top of each other — a
//     white pill in front and a grey one offset up-left behind.
//     The second pill is a TRAIN destination label: a train to
//     Gatwick sitting just north of the station gets its own
//     pill stacked on the station pill. The 17:29 fixtures have
//     no Gatwick-bound train, so the harness adds one
//     (Victoria→Gatwick, calls Three Bridges 17:28, Gatwick
//     17:33, so at 17:29:30 it sits ~40px south of the station
//     marker). Exactly ONE permanent "Gatwick Airport" label
//     may exist; the train's destination must be hover-only.
// (b) Crawley still hidden: the "Crawley" label west of Three
//     Bridges was mostly hidden behind the hub label/marker.
//     The station marker must carry a label (flipped below its
//     marker when the top collides with the hub) and that label
//     must not overlap the hub label box.
// (c) Station pill vs destination pill: a white station pill
//     overlapped an orange destination pill (Brighton vs
//     Horsham at the top edge of a panned view). Same class as
//     (a) — a destination pill repeating a station name — plus
//     a pairwise no-overlap check over every visible label
//     after a pan, which is what caught the stale-box bug:
//     dot labels used to be checked against label boxes from
//     the pre-pan viewport.
// (d) Counter wording: the hint counts triangles drawn on the
//     map layer, including ones off-screen after a pan, so it
//     must say "drawn", not "Showing" (Bedford, 12 Dec 2026:
//     "Showing 10 of 17" with ~6 triangles visible).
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
const ts = hms => Date.parse('2026-12-12T' + hms + 'Z') / 1000;
// Synthetic Gatwick-bound train: Victoria 17:05, Clapham
// Junction 17:11, East Croydon 17:20, Three Bridges 17:28,
// Gatwick Airport 17:33. At 17:29:30 it is between Three
// Bridges and Gatwick Airport, ~40px south of the station
// marker at zoom 11 — close enough that its destination pill
// stacked on the station pill in the live view.
const SYN_ID = '11587701THBDGS__';
function synStation(name, code, lat, lon, sched, next) {
  return {name, code, country: 'uk', lat, lon, mapped: true,
    scheduled: sched, expected: sched,
    scheduled_ts: ts(sched + ':00'),
    expected_ts: ts(sched + ':00'), platform: '',
    cancelled: false, passed: ts(sched + ':00') < ts('17:29:30'),
    is_next: !!next};
}
const SYN_ROUTE = {
  country: 'uk', service_id: SYN_ID, uid: '', operator: 'Southern',
  origin: 'London Victoria', destination: 'Gatwick Airport',
  scheduled: '17:28', expected: '17:28', delay_minutes: 0,
  cancelled: false, status: 'running',
  generated_at: '2026-12-12T17:29:30+00:00',
  as_of_ts: ts('17:29:30'), unmapped_stops: 0,
  position: {lat: 51.129, lon: -0.1631, source: 'estimated',
    between: ['Three Bridges', 'Gatwick Airport'], progress: 0.3,
    at_station: null},
  next_stop: {name: 'Gatwick Airport', scheduled: '17:33',
    expected: '17:33'},
  stations: [
    synStation('London Victoria', 'VIC', 51.495, -0.144, '17:05'),
    synStation('Clapham Junction', 'CLJ', 51.464, -0.17, '17:11'),
    synStation('East Croydon', 'ECR', 51.375, -0.093, '17:20'),
    synStation('Three Bridges', 'TBD', 51.117, -0.164, '17:28'),
    synStation('Gatwick Airport', 'GTW', 51.157, -0.161, '17:33',
      true),
  ],
};
const DEPS2 = JSON.parse(JSON.stringify(DEPS));
DEPS2.services.push({service_id: SYN_ID, uid: '', rsid: '',
  operator: 'Southern', scheduled: '17:28', expected: '17:28',
  platform: '1', status: 'On time', delay_minutes: 0,
  cancelled: false, cancel_reason: '', delay_reason: '',
  destination: 'Gatwick Airport', destination_crs: 'GTW'});
const ROUTES2 = Object.assign({}, ROUTES);
ROUTES2[SYN_ID] = SYN_ROUTE;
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
    if (u.includes('/api/departures')) return json(DEPS2);
    if (u.includes('/api/arrivals')) return json(ARRS);
    if (u.includes('/api/station-routes')) {
      const ids = decodeURIComponent(u.split('ids=')[1].split('&')[0])
        .split(',');
      const out = {};
      ids.forEach(id => { if (ROUTES2[id]) out[id] = ROUTES2[id]; });
      return json({routes: out});
    }
    if (u.includes('/api/station-dots')) return json(DOTS);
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
        const ds = el.dataset || {};
        const pt = map.latLngToContainerPoint(layer.getLatLng());
        out.push({serviceId: ds.serviceId || '',
          cluster: !!el.querySelector('[data-cluster]'),
          x: pt.x, y: pt.y, latLng: layer.getLatLng()});
      }
    }
    if (layer && layer.eachLayer) layer.eachLayer(walk);
  };
  map.eachLayer(walk);
  return out;
}
// Visible permanent labels, with direction-aware boxes
// (station labels flipped below their marker use the bottom
// box, unlike the 1729 harness's top-only estimate).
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
function checkNoLabelOverlap(w, label) {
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
function checkGatwick(w, label) {
  const gat = labelBoxes(w).filter(l => l.text === 'Gatwick Airport');
  check(label + ': exactly one permanent "Gatwick Airport" label',
    gat.length === 1,
    gat.length + ' labels: '
      + JSON.stringify(gat.map(g => g.dir)));
  // The synthetic train must be drawn (otherwise the check is
  // vacuous): its triangle sits south of Gatwick station.
  const syn = trainMarkers(w).find(m =>
    (m.serviceId || '').startsWith('11587701'));
  check(label + ': synthetic Gatwick-bound train is drawn',
    !!syn, 'train 11587701 not among '
      + trainMarkers(w).length + ' markers');
  if (syn) {
    const map = w.ensureTrackMap();
    const gpt = map.latLngToContainerPoint([51.157, -0.161]);
    const d = Math.hypot(syn.x - gpt.x, syn.y - gpt.y);
    check(label + ': Gatwick train sits just south of the station',
      d <= 60, 'train ' + d.toFixed(1) + 'px from the station');
  }
  // Function level: a destination pill repeating a station
  // name within 60px must be hover-only (null direction). Use
  // the rendered triangle's own position — the route.position
  // point sits a few px further out than the interpolated
  // display position.
  const synM = trainMarkers(w).find(m =>
    (m.serviceId || '').startsWith('11587701'));
  const dir = synM
    ? w.trainLabelDirection([synM.latLng.lat, synM.latLng.lng],
        'Gatwick Airport')
    : null;
  check(label + ': trainLabelDirection suppresses the Gatwick pill',
    synM && dir === null,
    'train drawn=' + !!synM + ' returned ' + JSON.stringify(dir));
  const dir2 = synM
    ? w.trainLabelDirection([synM.latLng.lat, synM.latLng.lng],
        'Brighton')
    : null;
  check(label + ': a different destination is not suppressed',
    synM && dir2 !== null, 'returned ' + JSON.stringify(dir2));
}
function checkCrawley(w, label) {
  const map = w.ensureTrackMap();
  const seen = new Set();
  const tips = [];
  const walk = layer => {
    if (layer && layer.getLatLng && layer.getTooltip
        && !seen.has(layer)) {
      seen.add(layer);
      const ll = layer.getLatLng();
      if (Math.abs(ll.lat - 51.112) < 0.002
          && Math.abs(ll.lng + 0.187) < 0.002) {
        const tip = layer.getTooltip();
        tips.push(tip
          ? {permanent: !!tip.options.permanent,
             dir: tip.options.direction,
             text: String(tip.getContent ? tip.getContent() : '')}
          : null);
      }
    }
    if (layer && layer.eachLayer) layer.eachLayer(walk);
  };
  map.eachLayer(walk);
  const station = tips.find(t => t && t.text === 'Crawley');
  check(label + ': Crawley station has a label',
    !!station, 'tooltips near Crawley: ' + JSON.stringify(tips));
  if (station) {
    check(label + ': Crawley label is permanent and flipped below',
      station.permanent && station.dir === 'bottom',
      JSON.stringify(station));
    // Its box must not overlap the hub label box.
    const boxes = labelBoxes(w);
    const hub = boxes.find(b => b.text === 'Three Bridges');
    const cr = boxes.find(b => b.text === 'Crawley');
    check(label + ': Crawley label clears the hub label',
      !!cr && !!hub && !overlap(cr.box, hub.box, 2),
      'crawley=' + JSON.stringify(cr && cr.box)
        + ' hub=' + JSON.stringify(hub && hub.box));
  }
}
function checkCounterWording(w, label) {
  // At the fit tier LOD hides trains, so the hint is shown.
  // (At tier 4 everything fetched is drawn and the hint is
  // legitimately hidden.)
  const el = w.document.getElementById('lodHint');
  const text = (el && el.textContent || '').trim();
  const visible = el && el.style.display !== 'none' && !!text;
  check(label + ': counter hint is visible at fit tier',
    visible, 'hint text: ' + JSON.stringify(text));
  if (visible) {
    check(label + ': counter says "N of M trains drawn"',
      /(\d+) of (\d+) trains drawn/.test(text)
        && !text.includes('Showing'),
      JSON.stringify(text));
  }
}
(async () => {
  const dom = loadPage({fetch: makeFetch(), width: 390,
    hash: '#pane=track&mode=station&country=uk&station=TBD'
      + '&stationName=Three+Bridges&view=map'});
  const w = dom.window;
  mockClock(w);
  const t0 = Date.now();
  while (Date.now() - t0 < 30000) {
    try { if (trainMarkers(w).length >= 4) break; } catch (e) {}
    await sleep(200);
  }
  await sleep(6000);
  check('labels: trains render', trainMarkers(w).length >= 4,
    'only ' + trainMarkers(w).length + ' markers');
  checkCounterWording(w, 'labels fit tier');
  const map = w.ensureTrackMap();
  map.setView([51.117, -0.164], map.getZoom() + 2, {animate: false});
  await sleep(4000);
  check('labels zoomed: tier is 4', w.currentLodTier() === 4,
    'tier ' + w.currentLodTier());
  checkGatwick(w, 'labels zoomed');
  checkCrawley(w, 'labels zoomed');
  checkNoLabelOverlap(w, 'labels zoomed');
  // Pan south to Brighton, let the dots re-render against the
  // new viewport, then re-check: dot labels were the ones
  // landing on graph/train labels after a pan.
  map.setView([50.95, -0.14], map.getZoom(), {animate: false});
  await sleep(4000);
  checkNoLabelOverlap(w, 'labels panned south');
  dom.window.close();
  summary('harness-uk-labels-1841');
})();
