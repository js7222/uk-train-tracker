// Train Line default simplification (James 13:09 6 Dec 2026,
// 3886 at Udine "still a mess") + drag/pan (13:10 "I can't
// drag the position round properly").
// Default: main line + stops + same-route trains only, NO
// branch lines (branches opt-in via toggle / branches=on).
// Branches on: short fork stubs (<=90px), no full-height
// verticals, endpoint label at stub end. Station labels
// adjacent to nodes, clamped inside the diagram.
// Drag pans at fit zoom; a tap still selects a station.
const {loadPage, check, summary, sleep} = require('./helper');
const nowS = Math.floor(Date.now() / 1000);
const hhmm = ts => { const d = new Date(ts * 1000);
  return String(d.getHours()).padStart(2, '0') + ':'
    + String(d.getMinutes()).padStart(2, '0'); };
const stop = (n, c, la, lo, ts) => ({name: n, code: c, country: 'it',
  lat: la, lon: lo, mapped: true, scheduled: hhmm(ts),
  expected: hhmm(ts), scheduled_ts: ts, expected_ts: ts,
  platform: '1', cancelled: false, passed: ts < nowS, is_next: false});
const NAMES = ['Venezia S.lucia', 'Venezia Mestre', 'Quarto d Altino',
  'San Dona di Piave', 'Portogruaro Caorle', 'Latisana Lignano',
  'Cervignano Aquileia', 'Monfalcone', 'Trieste Centrale'];
const mainStops = NAMES.map((n, i) => stop(n, 'S0259' + i,
  45.44 + i * 0.03, 12.32 + i * 0.16, nowS - 3600 + i * 900));
function mkRoute(id, uid, origin, dest, stations, pos) {
  return {country: 'it', service_id: id, uid: uid, origin: origin,
    destination: dest, operator: 'Trenitalia',
    scheduled: hhmm(nowS - 3600), expected: hhmm(nowS - 3600),
    delay_minutes: 0, cancelled: false, status: 'running',
    generated_at: new Date(nowS * 1000).toISOString(),
    as_of_ts: nowS, unmapped_stops: 0, stations: stations,
    polyline: stations.map(s => [s.lat, s.lon]),
    position: pos || {lat: 45.6, lon: 13.2, source: 'estimated',
      between: ['Cervignano Aquileia', 'Monfalcone'],
      at_station: null, progress: 0.7},
    next_stop: {name: 'Monfalcone', scheduled: hhmm(nowS + 900),
      expected: hhmm(nowS + 900)}};
}
const tracked = mkRoute('IT:S02593:3886:1', '3886',
  'Venezia S.lucia', 'Trieste Centrale', mainStops);
const sameRoute = mkRoute('IT:S02593:3888:1', '3888',
  'Venezia S.lucia', 'Trieste Centrale',
  mainStops.map(s => ({...s})));
// Partial: shares Venezia..Portogruaro, diverges to Udine via
// Codroipo/Pordenone-style intermediate stops, train on branch.
const partialStops = mainStops.slice(0, 5).map((s, i) =>
  stop(s.name, s.code, s.lat, s.lon, nowS - 7200 + i * 900))
  .concat([
    stop('Codroipo', 'S03100', 45.96, 12.98, nowS - 1800),
    stop('Pordenone', 'S03101', 45.96, 12.66, nowS - 600),
    stop('Udine', 'S03300', 46.06, 13.24, nowS + 1800)]);
const partial = mkRoute('IT:S02593:17362:1', '17362',
  'Venezia S.lucia', 'Udine', partialStops,
  {lat: 46.0, lon: 12.9, source: 'estimated',
   between: ['Pordenone', 'Udine'], at_station: null, progress: 0.8});
const routes = {[tracked.service_id]: tracked,
  [sameRoute.service_id]: sameRoute, [partial.service_id]: partial};
const summaryOf = (r, match) => ({service_id: r.service_id,
  match: match, direction: 'same', shared_stations: 5,
  label: r.uid, country: 'it', operator: r.operator,
  origin: r.origin, destination: r.destination,
  scheduled: r.scheduled, expected: r.expected, delay_minutes: 0,
  cancelled: false, status: 'running', position: r.position,
  next_stop: r.next_stop, stations_count: r.stations.length});
const calls = [];
function fetchStub(url) {
  const u = String(url);
  calls.push(u);
  const json = o => Promise.resolve({ok: true, status: 200,
    json: async () => JSON.parse(JSON.stringify(o)),
    text: async () => '{}'});
  if (u.includes('/api/station-dots')) return json({stations: []});
  if (u.includes('/api/nearby')) return json({tracked: tracked,
    others: [summaryOf(sameRoute, 'same-route'),
      summaryOf(partial, 'nearby')], total_others: 2});
  if (u.includes('/api/route')) {
    const id = decodeURIComponent(
      (u.split('serviceId=')[1] || '').split('&')[0]);
    return json(routes[id] || tracked);
  }
  if (u.includes('/api/europe/departures')
      || u.includes('/api/europe/arrivals')) {
    return json({station_name: 'Monfalcone', country: 'it',
      services: []});
  }
  if (u.includes('/api/status')) return json({source: 'demo'});
  return json({});
}
function pointer(w, type, x, y) {
  const e = new w.Event(type, {bubbles: true, cancelable: true});
  e.pointerId = 1; e.clientX = x; e.clientY = y;
  e.pointerType = 'touch'; e.isPrimary = true;
  return e;
}
async function scenario(extraHash) {
  const dom = loadPage({fetch: fetchStub, width: 390,
    hash: '#pane=track&mode=train&country=it&serviceId='
      + encodeURIComponent(tracked.service_id)
      + '&view=line' + (extraHash || '')});
  await sleep(2500);
  return dom;
}
(async () => {
  // ---- default: no branches ----
  let dom = await scenario('');
  let w = dom.window, d = w.document;
  const inner = () => d.getElementById('trackLineInner');
  check('branches toggle unchecked by default',
    d.getElementById('showBranchesToggle').checked === false);
  check('no branch lines by default',
    inner().querySelectorAll('.branch-line').length === 0);
  check('no branch connectors by default',
    inner().querySelectorAll('.branch-connector').length === 0);
  check('same-route train shown by default',
    /3888/.test(inner().textContent));
  check('branch train hidden by default',
    !/17362/.test(inner().textContent),
    inner().textContent.slice(0, 200));
  // Labels adjacent + clamped. Widths are calc(Npx*var(--lzc,1))
  // since the legibility fix (12 Dec 2026: the box must track
  // live zoom or text wraps/cuts at zoom-out), so parseFloat
  // reads NaN off a calc() string — extract the px number
  // (at default zoom --lzc is 1, so it is the effective width).
  const effW = el => {
    const m = /([\d.]+)px/.exec(el.style.width || '');
    return m ? parseFloat(m[1]) : parseFloat(el.style.width);
  };
  const innerW = parseFloat(inner().style.width);
  const labels = [...inner().querySelectorAll('.line-label')];
  check('station labels present', labels.length >= 3,
    'labels=' + labels.length);
  check('labels clamped inside diagram', labels.every(el => {
    const l = parseFloat(el.style.left), wd = effW(el);
    return l >= 0 && l + wd <= innerW + 1;
  }), labels.map(el => el.style.left + '+' + el.style.width).join(' '));
  const dotXs = [...inner().querySelectorAll(
    '.line-dot[data-marker="station"]')]
    .map(el => parseFloat(el.style.left));
  const dotTop = Math.min(...[...inner().querySelectorAll(
    '.line-dot[data-marker="station"]')]
    .map(el => parseFloat(el.style.top)));
  check('labels adjacent to a node (centre within 75px, '
    + 'vertically within 95px of line)', labels.every(el => {
    const cx = parseFloat(el.style.left) + effW(el) / 2;
    const top = parseFloat(el.style.top);
    return dotXs.some(x => Math.abs(x - cx) <= 75)
      && Math.abs(top - dotTop) <= 95;
  }), 'dotTop=' + dotTop);
  // ---- drag pans at fit zoom ----
  const container = d.getElementById('trackLine');
  const before = inner().style.transform;
  container.dispatchEvent(pointer(w, 'pointerdown', 200, 200));
  container.dispatchEvent(pointer(w, 'pointermove', 170, 185));
  container.dispatchEvent(pointer(w, 'pointermove', 140, 170));
  container.dispatchEvent(pointer(w, 'pointerup', 140, 170));
  await sleep(200);
  const after = inner().style.transform;
  check('drag at fit zoom moves transform',
    before !== after && /translate\(-?\d/.test(after),
    before + ' -> ' + after);
  const tx = parseFloat((after.match(/translate\((-?[\d.]+)px/) || [])[1]);
  const tx0 = parseFloat((before.match(/translate\((-?[\d.]+)px/) || [])[1]);
  check('drag direction follows pointer (left 60px)',
    tx < tx0 - 20, tx0 + '->' + tx);
  // ---- tap still selects a station ----
  await sleep(500);  // click suppression window after drag
  calls.length = 0;
  const dot = [...inner().querySelectorAll(
    '.line-dot[data-marker="station"]')]
    .find(el => el.dataset.name === 'Monfalcone');
  check('station dot found for tap', !!dot);
  if (dot) {
    dot.dispatchEvent(pointer(w, 'pointerdown', 100, 100));
    dot.dispatchEvent(pointer(w, 'pointerup', 100, 100));
    dot.dispatchEvent(pointer(w, 'click', 100, 100));
    await sleep(800);
    check('tap selects station (board fetched / station mode)',
      calls.some(u => u.includes('/api/europe/departures'))
        || /mode=station/.test(w.location.hash),
      calls.join(' | ') + ' hash=' + w.location.hash);
  }
  w.close();
  // ---- branches=on: short stubs only ----
  dom = await scenario('&branches=on');
  w = dom.window; d = w.document;
  const stubLines = [...inner().querySelectorAll('.branch-line')];
  check('branch stub drawn when on', stubLines.length > 0);
  check('stub width <= 92px', stubLines.every(el =>
    parseFloat(el.style.width) <= 92),
    stubLines.map(el => el.style.width).join(','));
  const verticals = [...inner().querySelectorAll(
    '.branch-connector-vertical')];
  check('no full-height verticals (<=110px)', verticals.every(el =>
    parseFloat(el.style.height) <= 110),
    verticals.map(el => el.style.height).join(','));
  const branchLabels = [...inner().querySelectorAll('.branch-label')];
  check('endpoint label at stub end, clamped', branchLabels.length > 0
    && branchLabels.every(el => {
      const l = parseFloat(el.style.left);
      const wd = parseFloat(el.style.width);
      return l >= 0 && l + wd <= parseFloat(inner().style.width) + 1;
    }), branchLabels.map(el => el.textContent).join(' | '));
  check('no intermediate branch station labels floating',
    ![...inner().querySelectorAll('.line-label')]
      .some(el => /Codroipo|Pordenone/.test(el.textContent)),
    [...inner().querySelectorAll('.line-label')]
      .map(el => el.textContent).join(' | '));
  summary('harness-train-line-default');
  w.close();
  process.exit(process.exitCode || 0);
})().catch(e => { console.error(e); process.exitCode = 1; });
