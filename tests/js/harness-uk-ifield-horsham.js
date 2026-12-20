// Ifield station view, James's phone screenshot 14:26 GMT
// 20 Dec 2026: heading "Ifield / Routes in and out", map zoomed
// to Horsham town centre, ONE straight dark-blue line, Horsham
// label/dot overlapped by the orange Bedford triangle + label,
// counter "4 of 4 trains drawn", one triangle visible.
// James: "I can't select Horsham and my lines aren't drawn".
//
// Captured live that minute (National Rail public board, no
// Darwin key): Ifield Sunday service is hourly Thameslink
// Horsham <-> Bedford only — 4 board services, one corridor
// Horsham-Littlehaven-Ifield-Crawley-Three Bridges-Gatwick-...
// -Bedford. Fixture below is that captured board + routes.
//
// Invariants at phone width (390x420):
//  (1) default fit frames the Ifield hub and draws multiple
//      route edge polylines through Horsham/Crawley/Three
//      Bridges (shared corridor merged, not doubled);
//  (2) zooming deep in (past the top LOD tier) and panning to
//      Horsham still draws the Horsham-Littlehaven line, and
//      panning on to Crawley/Three Bridges draws their lines
//      too — edges must not stay clipped to the viewport they
//      were first rendered in;
//  (3) Horsham station marker has a phone-sized hit area and
//      sits above the coincident Bedford train triangle, its
//      label is tappable, and clicking dot or label selects
//      Horsham station view; the train triangle remains
//      selectable (offset clear of the dot);
//  (4) counter equals triangles drawn.
const {loadPage, check, summary, sleep} = require('./helper');

const FIXED_MS = Date.parse('2026-12-20T14:26:40Z');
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

// Captured calling points (name, CRS, lat, lon) Horsham->Bedford.
const STOPS = [
  ['Horsham', 'HRH', 51.0656, -0.3204],
  ['Littlehaven', 'LVN', 51.0793356, -0.3086034],
  ['Ifield', 'IFI', 51.1155376, -0.2144647],
  ['Crawley', 'CRW', 51.112, -0.187],
  ['Three Bridges', 'TBD', 51.117, -0.164],
  ['Gatwick Airport', 'GTW', 51.157, -0.161],
  ['Horley', 'HOR', 51.1689868, -0.1609289],
  ['Salfords', 'SAF', 51.2017863, -0.1622843],
  ['Purley', 'PUR', 51.3377236, -0.1141517],
  ['East Croydon', 'ECR', 51.375, -0.093],
  ['London Blackfriars', 'BFR', 51.512, -0.103],
  ['Farringdon', 'ZFD', 51.519964, -0.104555],
  ['London St Pancras (Intl)', 'STP', 51.532, -0.126],
  ['West Hampstead Thameslink', 'WHP', 51.5484242, -0.192322],
  ['St Albans', 'SAC', 51.7506024, -0.3268051],
  ['Harpenden', 'HPD', 51.8150249, -0.3533894],
  ['Luton Airport Parkway', 'LTN', 51.873, -0.396],
  ['Luton', 'LUT', 51.8825271, -0.4140848],
  ['Leagrave', 'LEA', 51.9075061, -0.4577614],
  ['Harlington', 'HLN', 51.9614072, -0.4953396],
  ['Flitwick', 'FLT', 52.0037912, -0.4949825],
  ['Bedford', 'BDM', 52.135, -0.468],
];
// Minutes from origin, captured pattern (Horsham dep :36).
const MINS = [0, 4, 10, 13, 18, 26, 29, 33, 49, 55, 81, 85, 90, 98,
  112, 116, 123, 128, 133, 138, 141, 154];
function route(id, originDepMs, southbound) {
  const stops = southbound ? STOPS.slice().reverse() : STOPS;
  const mins = southbound
    ? MINS.map(m => MINS[MINS.length - 1] - m).reverse() : MINS;
  const stations = stops.map((s, i) => {
    const ts = Math.round((originDepMs + mins[i] * 60000) / 1000);
    return {name: s[0], code: s[1], country: 'uk', lat: s[2], lon: s[3],
      mapped: true, cancelled: false, platform: '1',
      scheduled: '', expected: '', scheduled_ts: ts, expected_ts: ts,
      passed: ts * 1000 < FIXED_MS, is_next: false};
  });
  const first = stations[0], last = stations[stations.length - 1];
  const notDeparted = originDepMs > FIXED_MS;
  return {_slim: true, country: 'uk', service_id: id, uid: id.slice(8),
    operator: 'Thameslink', origin: first.name, destination: last.name,
    cancelled: false, delay_minutes: 0,
    status: notDeparted ? 'not yet departed' : 'running',
    stations, polyline: stations.map(s => [s.lat, s.lon]),
    position: notDeparted
      ? {lat: first.lat, lon: first.lon, progress: 0, source: 'station',
         at_station: first.name, between: null}
      : {lat: 51.27, lon: -0.139, progress: 0.64, source: 'estimated',
         at_station: null, between: ['Purley', 'Salfords']},
    as_of_ts: Math.round(FIXED_MS / 1000)};
}
const T = h => Date.parse('2026-12-20T' + h + ':00Z');
const ROUTES = {
  // 14:46 Ifield -> Bedford (dep Horsham 14:36, waiting there)
  '202612208095281': route('202612208095281', T('14:36'), false),
  // 14:56 Ifield -> Horsham (dep Bedford 12:32, near Salfords)
  '202612208094584': route('202612208094584', T('12:32'), true),
  // 15:46 Ifield -> Bedford (dep Horsham 15:36)
  '202612208095292': route('202612208095292', T('15:36'), false),
  // 15:56 Ifield -> Horsham (dep Bedford 13:32)
  '202612208094593': route('202612208094593', T('13:32'), true),
};
function svc(id, time, dest, destCrs, origin, originCrs, plat) {
  return {service_id: id, uid: id.slice(8), scheduled: time,
    expected: time, destination: dest, destination_crs: destCrs,
    origin, origin_crs: originCrs, operator: 'Thameslink',
    platform: plat, cancelled: false, status: 'On time',
    delay_minutes: 0, delay_reason: '', cancel_reason: '', rsid: ''};
}
const DEPS = {country: 'uk', kind: 'departure', station: 'IFI',
  station_name: 'Ifield', source: 'national-rail', messages: [],
  services: [
    svc('202612208095281', '14:46', 'Bedford', 'BDM', 'Horsham', 'HRH', '1'),
    svc('202612208094584', '14:56', 'Horsham', 'HRH', 'Bedford', 'BDM', '2'),
    svc('202612208095292', '15:46', 'Bedford', 'BDM', 'Horsham', 'HRH', '1'),
    svc('202612208094593', '15:56', 'Horsham', 'HRH', 'Bedford', 'BDM', '2'),
  ]};
const ARRS = {...DEPS, kind: 'arrival'};
// Dots around Horsham/Ifield incl. the Dorking + Arun Valley
// lines (other-station dots James sees at Horsham zoom).
const DOTS = [
  ['Horsham', 51.0656, -0.3204, 2], ['Littlehaven', 51.0793356, -0.3086034, 4],
  ['Faygate', 51.0959458, -0.2630067, 4], ['Ifield', 51.1155376, -0.2144647, 3],
  ['Crawley', 51.112, -0.187, 2], ['Three Bridges', 51.117, -0.164, 1],
  ['Warnham', 51.0903, -0.3426, 4], ['Holmwood', 51.1759, -0.3265, 4],
  ['Ockley', 51.1503, -0.3347, 4], ['Dorking', 51.2395, -0.3303, 2],
  ['Christ\'s Hospital', 51.0563, -0.3797, 3],
  ['Billingshurst', 51.0243, -0.4497, 3],
].map(d => ({name: d[0], lat: d[1], lon: d[2], country: 'uk',
  tier: d[3] <= 2 ? 1 : 3, imp: d[3]}));

function fetchStub(url) {
  const u = String(url);
  const json = v => Promise.resolve({ok: true, status: 200,
    json: async () => JSON.parse(JSON.stringify(v)),
    text: async () => JSON.stringify(v)});
  if (u.includes('/api/network')) {
    return json({hubs: [], routes: [], zoom: 6, partial: false, trains: []});
  }
  if (u.includes('/api/departures')) return json(DEPS);
  if (u.includes('/api/arrivals')) return json(ARRS);
  if (u.includes('/api/station-routes')) {
    const ids = decodeURIComponent(u.split('ids=')[1].split('&')[0]).split(',');
    const out = {};
    ids.forEach(id => { if (ROUTES[id]) out[id] = ROUTES[id]; });
    return json({routes: out});
  }
  if (u.includes('/api/station-dots')) return json({stations: DOTS});
  if (u.includes('/api/status')) return json({source: 'national-rail'});
  if (u.includes('/api/watchlist')) return json({trains: []});
  if (u.includes('/api/stations')) {
    return json({stations: [{name: 'Horsham', crs: 'HRH'}]});
  }
  return json({});
}

function layers(w) {
  const map = w.ensureTrackMap();
  const out = {edges: [], trains: [], stations: [], others: []};
  const seen = new Set();
  const walk = layer => {
    if (!layer || seen.has(layer)) return;
    seen.add(layer);
    const el = layer.getElement && layer.getElement();
    if (layer.getLatLngs && layer.options
        && String(layer.options.className || '').includes('station-graph-edge')) {
      out.edges.push(layer);
    } else if (layer.getLatLng && el) {
      if (el.querySelector('[data-marker="train"]')) out.trains.push(layer);
      else if (el.querySelector('[data-marker="station"]')) out.stations.push(layer);
      else if (el.querySelector('[data-marker="other-station"]')) out.others.push(layer);
    }
    if (layer.eachLayer) layer.eachLayer(walk);
  };
  map.eachLayer(walk);
  return out;
}
function edgePtsNear(edges, lat, lon, tol) {
  let n = 0;
  edges.forEach(e => {
    const flat = [];
    (function rec(x) {
      if (Array.isArray(x)) x.forEach(rec);
      else if (x && x.lat != null) flat.push(x);
    })(e.getLatLngs());
    if (flat.some(p => Math.abs(p.lat - lat) < tol
        && Math.abs(p.lng - lon) < tol)) n++;
  });
  return n;
}
async function waitFor(fn, t) {
  const t0 = Date.now();
  while (Date.now() - t0 < (t || 20000)) {
    try { if (fn()) return true; } catch (e) { /* retry */ }
    await sleep(200);
  }
  return false;
}

(async () => {
  const dom = loadPage({fetch: fetchStub, width: 390, height: 420,
    hash: '#pane=track&mode=station&country=uk&station=IFI'
      + '&stationName=Ifield&view=map'});
  const w = dom.window, d = w.document;
  mockClock(w);
  const ready = await waitFor(() => {
    const l = layers(w);
    return l.edges.length >= 2 && l.trains.length >= 1;
  });
  check('station graph renders edges + trains', ready,
    JSON.stringify({e: layers(w).edges.length, t: layers(w).trains.length}));
  await sleep(600);
  const map = w.ensureTrackMap();
  let l = layers(w);
  const bounds = map.getBounds();
  check('hub Ifield in frame at default fit',
    bounds.contains([51.1155376, -0.2144647]),
    'bounds ' + bounds.toBBoxString() + ' zoom ' + map.getZoom());
  check('multiple route edges drawn', l.edges.length >= 2,
    'edges=' + l.edges.length);
  check('edge through Horsham drawn',
    edgePtsNear(l.edges, 51.0656, -0.3204, 0.01) >= 1);
  check('edge through Crawley drawn',
    edgePtsNear(l.edges, 51.112, -0.187, 0.01) >= 1);
  check('edge through Three Bridges drawn',
    edgePtsNear(l.edges, 51.117, -0.164, 0.01) >= 1);
  const hint = (d.getElementById('lodHint').textContent || '').trim();
  const m = /(\d+) of (\d+) trains drawn/.exec(hint);
  check('counter equals triangles drawn',
    !!m && Number(m[1]) === l.trains.length,
    'hint="' + hint + '" triangles=' + l.trains.length);

  // James's move: zoom deep into Horsham (past top LOD tier),
  // pan around. Lines must follow the viewport.
  map.setView([51.1155376, -0.2144647], 15, {animate: false});
  await sleep(900);
  map.panTo([51.0656, -0.3204], {animate: false});
  await sleep(900);
  l = layers(w);
  check('Horsham-Littlehaven line drawn at street zoom',
    edgePtsNear(l.edges, 51.0656, -0.3204, 0.005) >= 1,
    'edges=' + l.edges.length);
  // Pan (no zoom change) to Crawley, then Three Bridges: the
  // corridor line must be drawn there too, not clipped away
  // by the Horsham viewport.
  map.panTo([51.112, -0.187], {animate: false});
  await sleep(900);
  l = layers(w);
  check('line drawn at Crawley after pan',
    edgePtsNear(l.edges, 51.112, -0.187, 0.005) >= 1,
    'edges=' + l.edges.length);
  map.panTo([51.117, -0.164], {animate: false});
  await sleep(900);
  l = layers(w);
  check('line drawn at Three Bridges after pan',
    edgePtsNear(l.edges, 51.117, -0.164, 0.005) >= 1,
    'edges=' + l.edges.length);
  // Back to Horsham street zoom for the selection checks.
  map.panTo([51.0656, -0.3204], {animate: false});
  await sleep(900);
  l = layers(w);
  const horsham = l.stations.find(s => {
    const p = s.getLatLng();
    return Math.abs(p.lat - 51.0656) < 0.002
      && Math.abs(p.lng - (-0.3204)) < 0.002;
  });
  check('Horsham station marker present', !!horsham,
    'stations=' + l.stations.length);
  if (horsham) {
    const el = horsham.getElement();
    const size = horsham.options.icon.options.iconSize;
    check('Horsham hit area phone-sized (>=30px)',
      size && size[0] >= 30 && size[1] >= 30, 'iconSize=' + size);
    const trainAtHorsham = l.trains.filter(t => {
      const p = t.getLatLng();
      const a = map.latLngToContainerPoint(p);
      const b = map.latLngToContainerPoint([51.0656, -0.3204]);
      return Math.hypot(a.x - b.x, a.y - b.y) < 26;
    });
    check('Bedford train triangle clear of Horsham dot centre',
      trainAtHorsham.every(t => {
        const a = map.latLngToContainerPoint(t.getLatLng());
        const b = map.latLngToContainerPoint([51.0656, -0.3204]);
        return Math.hypot(a.x - b.x, a.y - b.y) >= 18;
      }), 'trainsNear=' + trainAtHorsham.length);
    check('station marker above train markers',
      (horsham.options.zIndexOffset || 0)
        > Math.max(0, ...l.trains.map(t => t.options.zIndexOffset || 0)),
      'station z=' + horsham.options.zIndexOffset
        + ' train z=' + l.trains.map(t => t.options.zIndexOffset));
    const tt = horsham.getTooltip && horsham.getTooltip();
    check('Horsham label tappable (interactive tooltip)',
      !!tt && tt.options && tt.options.interactive === true,
      'tooltip=' + JSON.stringify(tt && tt.options));
    // Click the LABEL element (real DOM event): selects
    // Horsham. The mock clock freezes Date.now, so the
    // post-pan click suppression would never expire here.
    w.eval('suppressMarkerClickUntil = 0');
    const labelEl = tt.getElement && tt.getElement();
    if (labelEl) {
      labelEl.dispatchEvent(new w.MouseEvent('click', {bubbles: true}));
    } else {
      horsham.fire('click');
    }
    const selected = await waitFor(() =>
      /Horsham/.test(d.querySelector('#trackDetails h3, h3')?.textContent || '')
      || /station=HRH|stationName=Horsham/.test(w.location.hash), 8000);
    check('tapping Horsham label selects Horsham', selected,
      'hash=' + w.location.hash);
  }
  summary('harness-uk-ifield-horsham');
  dom.window.close();
})().catch(e => { console.error(e); process.exitCode = 1; });
