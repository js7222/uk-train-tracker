const {loadPage, check, summary, sleep} = require('./helper');
// Ancona station view (James 13:36, 6 Dec 2026): board and
// fallback corridor spines render (Milano/Bologna, Roma,
// Pescara, Lecce) but NO train triangles on line or map,
// because board trains were dropped when their route fetch
// failed. Board trains must be placed on the spines by
// scheduled/expected progress; routed geometry enriches them.
const DOTS = [
  {name:'Ancona', country:'it', lat:43.606, lon:13.497, code:'S07113', imp:1, tier:1},
  {name:'Pescara Centrale', country:'it', lat:42.469, lon:14.204, code:'', imp:2, tier:1},
  {name:'Roma Termini', country:'it', lat:41.901, lon:12.501, code:'S08409', imp:1, tier:1},
  {name:'Milano Centrale', country:'it', lat:45.486, lon:9.205, code:'S01700', imp:1, tier:1},
  {name:'Bologna Centrale', country:'it', lat:44.505, lon:11.343, code:'', imp:1, tier:1},
  {name:'Lecce', country:'it', lat:40.346, lon:18.166, code:'', imp:1, tier:1},
];
const hhmm = ms => {
  const d = new Date(ms);
  return String(d.getHours()).padStart(2, '0') + ':'
    + String(d.getMinutes()).padStart(2, '0');
};
function service(uid, origin, destination, offsetMins) {
  const ts = Math.floor((Date.now() + offsetMins * 60000) / 1000);
  return {service_id:'IT:S07113:' + uid + ':1796511600000', uid,
    origin, destination, origin_crs:'', destination_crs:'',
    scheduled:hhmm(ts * 1000), expected:hhmm(ts * 1000),
    scheduled_ts:ts, expected_ts:ts, delay_minutes:0,
    platform:'1', operator:'Trenitalia', country:'it',
    cancelled:false, status:'On time'};
}
// 10 board trains: default tier draws 8, so Showing must read
// 8 of 10 (truthful count of triangles actually drawn).
const DEPS = [
  service('8820', 'Ancona', 'Milano Centrale', -30),
  service('4219', 'Ancona', 'Pescara', 10),
  service('541', 'Ancona', 'ROMA Termini', -8),
  service('607', 'Ancona', 'LECCE', 25),
  service('8824', 'Ancona', 'Milano Centrale', 55),
  service('4221', 'Ancona', 'Pescara', 70),
];
const ARRS = [
  service('8821', 'Milano Centrale', 'Ancona', 20),
  service('4218', 'Pescara', 'Ancona', -12),
  service('540', 'ROMA Termini', 'Ancona', 40),
  service('606', 'LECCE', 'Ancona', 90),
];
const depBoard = {station:'S07113', station_name:'Ancona',
  country:'it', kind:'departure', services:DEPS};
const arrBoard = {station:'S07113', station_name:'Ancona',
  country:'it', kind:'arrival', services:ARRS};

function makeFetch(routesOk, calls) {
  return async url => {
    const u = String(url);
    calls.push(u);
    const json = async v => ({ok:true, status:200,
      json: async () => v, text: async () => JSON.stringify(v)});
    if (u.includes('/api/europe/departures')) { await sleep(20); return json(depBoard); }
    if (u.includes('/api/europe/arrivals')) { await sleep(40); return json(arrBoard); }
    if (u.includes('/api/station-routes')) {
      await sleep(60);
      const ids = decodeURIComponent(
        u.split('ids=')[1].split('&')[0]).split(',');
      const routes = {};
      ids.forEach(id => {
        if (!routesOk || !id.includes(':8820:')) {
          routes[id] = null; return;
        }
        // Routed enrichment for 8820: real calling points via
        // Bologna, currently between Ancona and Bologna.
        const now = Math.floor(Date.now() / 1000);
        routes[id] = {service_id:id, uid:'8820', country:'it',
          origin:'Ancona', destination:'Milano Centrale',
          operator:'Trenitalia', status:'running', delay_minutes:0,
          stations:[
            {name:'Ancona', code:'S07113', lat:43.606, lon:13.497,
             scheduled_ts:now - 1800, expected_ts:now - 1800},
            {name:'Bologna Centrale', code:'', lat:44.505, lon:11.343,
             scheduled_ts:now + 3600, expected_ts:now + 3600},
            {name:'Milano Centrale', code:'S01700', lat:45.486, lon:9.205,
             scheduled_ts:now + 9000, expected_ts:now + 9000}],
          position:{lat:43.9, lon:12.8, progress:0.2,
            source:'estimated'}};
      });
      return json({routes});
    }
    if (u.includes('station-dots')) return json({stations:DOTS});
    if (u.includes('/api/route')) {
      const now = Math.floor(Date.now() / 1000);
      return json({service_id:'IT:S07113:8820:1796511600000',
        uid:'8820', country:'it', origin:'Ancona',
        destination:'Milano Centrale', operator:'Trenitalia',
        status:'running', delay_minutes:0,
        stations:[
          {name:'Ancona', code:'S07113', lat:43.606, lon:13.497,
           scheduled_ts:now - 1800, expected_ts:now - 1800},
          {name:'Milano Centrale', code:'S01700', lat:45.486, lon:9.205,
           scheduled_ts:now + 9000, expected_ts:now + 9000}],
        position:{lat:43.9, lon:12.8, progress:0.2}});
    }
    if (u.includes('/api/nearby')) return json({others:[]});
    if (u.includes('/api/status')) return json({ok:true});
    return json({});
  };
}
const HASH = view => '#pane=track&mode=station&country=it'
  + '&station=S07113&stationName=Ancona&view=' + view;

(async () => {
  // 1. Fallback spines, line view: triangles placed + labelled.
  let calls = [];
  let dom = loadPage({fetch:makeFetch(false, calls),
    hash:HASH('line'), width:390});
  let w = dom.window, d = w.document;
  await sleep(3000);
  let inner = d.getElementById('trackLineInner');
  let triangles = [...inner.querySelectorAll('.line-train')];
  check('fallback line: board train triangles drawn',
    triangles.length === 8, 'triangles=' + triangles.length);
  const labels = [...inner.querySelectorAll('.line-train-label')];
  check('fallback line: train labels relevance-capped (<=8)',
    labels.length >= 4 && labels.length <= 8,
    'labels=' + labels.length);
  const hub = [...inner.querySelectorAll('.station-graph-node')]
    .find(el => el.dataset.name === 'Ancona');
  const hubPos = hub && [parseFloat(hub.style.left),
    parseFloat(hub.style.top)];
  const offHub = triangles.filter(el => hubPos
    && Math.hypot(parseFloat(el.style.left) - hubPos[0],
      parseFloat(el.style.top) - hubPos[1]) > 18);
  check('fallback line: departed/approaching trains off hub on spines',
    offHub.length >= 2, 'offHub=' + offHub.length);
  const hint = d.getElementById('lodHint');
  check('Showing X of Y truthful (8 of 10)',
    /Showing 8 of 10 trains/.test(hint ? hint.textContent : ''),
    hint && hint.textContent);
  // Toggle off hides triangles, on restores them.
  const toggle = d.getElementById('showOthersToggle');
  toggle.checked = false;
  toggle.dispatchEvent(new w.Event('change', {bubbles:true}));
  await sleep(300);
  check('other-trains toggle off hides triangles',
    d.getElementById('trackLineInner')
      .querySelectorAll('.line-train').length === 0);
  toggle.checked = true;
  toggle.dispatchEvent(new w.Event('change', {bubbles:true}));
  await sleep(300);
  triangles = [...d.getElementById('trackLineInner')
    .querySelectorAll('.line-train')];
  check('other-trains toggle on restores triangles',
    triangles.length === 8, 'triangles=' + triangles.length);
  // Clickable: tapping a triangle tracks that train.
  const target = triangles.find(el =>
    (el.dataset.serviceId || '').includes(':8820:')) || triangles[0];
  check('fallback triangle carries service id', !!target
    && !!target.dataset.serviceId, target && target.dataset.serviceId);
  if (target) target.click();
  await sleep(600);
  check('clicking fallback triangle tracks the train',
    calls.some(u => u.includes('/api/route?')
      && decodeURIComponent(u).includes('8820')),
    calls.filter(u => u.includes('/api/route?')).join(' '));
  w.close();

  // 2. Fallback spines, map view: Leaflet train markers drawn.
  calls = [];
  dom = loadPage({fetch:makeFetch(false, calls),
    hash:HASH('map'), width:390});
  w = dom.window; d = w.document;
  await sleep(3000);
  const mapMarkers = d.querySelectorAll(
    '#trackMap .map-train-marker');
  check('fallback map: board train markers drawn',
    mapMarkers.length === 8, 'markers=' + mapMarkers.length);
  const mapHint = d.getElementById('lodHint');
  check('map Showing X of Y truthful (8 of 10)',
    /Showing 8 of 10 trains/.test(mapHint ? mapHint.textContent : ''),
    mapHint && mapHint.textContent);
  w.close();

  // 3. Routed geometry enriches: 8820 via Bologna, others stay.
  calls = [];
  dom = loadPage({fetch:makeFetch(true, calls),
    hash:HASH('line'), width:390});
  w = dom.window; d = w.document;
  await sleep(3000);
  inner = d.getElementById('trackLineInner');
  triangles = [...inner.querySelectorAll('.line-train')];
  check('routed enrich: triangles still drawn',
    triangles.length === 8, 'triangles=' + triangles.length);
  const routed8820 = triangles.find(el =>
    (el.dataset.serviceId || '').includes(':8820:'));
  check('routed enrich: 8820 uses routed geometry, not fallback',
    !!routed8820 && !routed8820.dataset.fallback,
    routed8820 && routed8820.dataset.fallback);
  check('routed enrich: unrouted trains remain on spines',
    triangles.filter(el => el.dataset.fallback).length === 7,
    'fallback=' + triangles.filter(el => el.dataset.fallback).length
      + ' ' + triangles.map(el => el.dataset.serviceId + ':'
        + (el.dataset.fallback || 'routed')).join(','));
  w.close();
  summary('harness-ancona-trains');
  process.exit(process.exitCode || 0);
})();
