// Numbered stops (James, 12 Dec 2026): "Maybe you could colour
// code all the stops on the map and put it in the table so I can
// see what each stop is on the map".
//
// Every stop on the tracked train gets a number in calling order
// (1, 2, 3...), inside its marker on the map and the line diagram
// and in a "#" column in the Stops table. Passed stops are muted,
// the next stop is filled blue, and an unmapped stop still gets
// its number in the table (it has no map marker, and the header
// keeps saying it is not shown on the map).
//
// Fixture: 11597350 London Victoria -> Portsmouth Harbour, live
// 12 Dec 2026, mid-journey (departed 10 min ago, next stop East
// Croydon) — the same shape as harness-uk-live-position, with
// Gatwick Airport unmapped to exercise the unmapped case.
const {loadPage, check, summary, sleep} = require('./helper');
const nowS = Math.floor(Date.now() / 1000);
const nowMs = nowS * 1000;
const hhmm = ts => { const d = new Date(ts * 1000);
  return String(d.getHours()).padStart(2, '0') + ':'
    + String(d.getMinutes()).padStart(2, '0'); };
const ST = {
  VIC: {name: 'London Victoria', code: 'VIC', lat: 51.495, lon: -0.144},
  ECR: {name: 'East Croydon', code: 'ECR', lat: 51.375, lon: -0.093},
  GTW: {name: 'Gatwick Airport', code: 'GTW', lat: null, lon: null},
  TBD: {name: 'Three Bridges', code: 'TBD', lat: 51.117, lon: -0.164},
  HRH: {name: 'Horsham', code: 'HRH', lat: 51.0656, lon: -0.3204},
  PMH: {name: 'Portsmouth Harbour', code: 'PMH', lat: 50.797, lon: -1.108},
};
const CODES = ['VIC', 'ECR', 'GTW', 'TBD', 'HRH', 'PMH'];
const NAMES = CODES.map(c => ST[c].name);
// Departed 10 min ago; East Croydon in 7 min; Harbour in ~2 h.
const OFFSETS = [-600, 420, 1200, 1800, 2700, 6300];
function trackedRoute() {
  const stations = CODES.map((code, k) => {
    const s = ST[code];
    const sched = nowS + OFFSETS[k];
    const mapped = s.lat != null;
    return {...s, scheduled: hhmm(sched), expected: hhmm(sched),
      scheduled_ts: sched, expected_ts: sched,
      delay_minutes: 0, platform: '17', mapped};
  });
  return {service_id: '11597350VICTRIC_', uid: '11597350VICTRIC_',
    country: 'uk', origin: 'London Victoria',
    destination: 'Portsmouth Harbour', operator: 'Southern',
    status: 'running', delay_minutes: 0, stations,
    unmapped_stops: 1,
    polyline: stations.filter(s => s.lat != null)
      .map(s => [s.lat, s.lon]),
    position: {lat: ST.VIC.lat, lon: ST.VIC.lon,
      source: 'estimated', between: null,
      at_station: 'London Victoria'},
    next_stop: stations[1],
    generated_at: new Date(nowS * 1000).toISOString()};
}
const TRACKED = trackedRoute();
const DOTS = Object.values(ST).filter(s => s.lat != null)
  .map(s => ({name: s.name, country: 'uk', lat: s.lat, lon: s.lon,
    code: s.code, tier: 2, imp: 3}));
function fetchStub(url) {
  const u = String(url);
  const json = v => Promise.resolve({ok: true, status: 200,
    json: async () => JSON.parse(JSON.stringify(v)),
    text: async () => JSON.stringify(v)});
  if (u.includes('/api/network')) {
    return json({hubs: [], routes: [], zoom: 6, partial: false,
      trains: []});
  }
  if (u.includes('/api/route')) return json(TRACKED);
  if (u.includes('/api/nearby')) {
    return json({tracked: TRACKED, others: [], total_others: 0,
      partial: false, note: null});
  }
  if (u.includes('/api/station-dots')) return json({stations: DOTS});
  if (u.includes('/api/status')) return json({source: 'darwin'});
  return json({});
}
async function waitFor(fn, t) {
  const t0 = Date.now();
  while (Date.now() - t0 < (t || 20000)) {
    try { if (fn()) return true; } catch (e) { /* retry */ }
    await sleep(50);
  }
  return false;
}
// Station markers actually on the Leaflet map: walk the layer
// tree for [data-marker="station"] elements (same walk as the
// train-triangle counter harness, for stations).
function stationMarkers(w) {
  const map = w.ensureTrackMap();
  const out = [];
  const seen = new Set();
  const walk = layer => {
    if (layer && layer.getLatLng && layer.options
        && layer.options.icon && !seen.has(layer)) {
      seen.add(layer);
      const el = layer.getElement && layer.getElement();
      if (el) {
        const m = el.matches('[data-marker="station"]')
          ? el : el.querySelector('[data-marker="station"]');
        if (m) {
          let tip = '';
          try {
            const t = layer.getTooltip && layer.getTooltip();
            tip = t ? String(t.getContent() || '') : '';
          } catch (e) { /* no tooltip */ }
          out.push({el: m, tip,
            num: m.dataset ? m.dataset.stopNumber || null : null,
            text: (m.textContent || '').trim()});
        }
      }
    }
    if (layer && layer.eachLayer) layer.eachLayer(walk);
  };
  map.eachLayer(walk);
  return out;
}
function tableRows(d) {
  return Array.from(d.querySelectorAll('#stopsList .stop-row'));
}
function rowNum(row) {
  const c = row.querySelector('.stop-num');
  return c ? (c.textContent || '').trim() : null;
}
function rowName(row) {
  const c = row.querySelector('.stop-name');
  return c ? (c.textContent || '').trim() : '';
}

(async () => {
  // ---- Map view ----
  const dom = loadPage({fetch: fetchStub, width: 800,
    hash: '#pane=track&mode=train&country=uk'
      + '&serviceId=11597350VICTRIC_&view=map'});
  const w = dom.window, d = w.document;
  await waitFor(() => /Train is/.test(
    (d.getElementById('trackInfo') || {}).innerHTML || ''), 20000);
  await sleep(300);

  // 1. The Stops table has a "#" first column, 1..6 in order.
  const rows = tableRows(d);
  check('stops table has 6 rows', rows.length === 6,
    'rows=' + rows.length);
  const headCells = Array.from(
    d.querySelectorAll('#stopsList .stops-table tr th'))
    .map(th => (th.textContent || '').trim());
  check('stops table header starts with "#"',
    headCells[0] === '#', 'head=' + headCells.join(','));
  check('stops table row numbers are 1..6 in calling order',
    rows.map(rowNum).join(',') === '1,2,3,4,5,6',
    'nums=' + rows.map(rowNum).join(','));
  check('stops table row names are in calling order',
    rows.map(rowName).join('|') === NAMES.join('|'),
    'names=' + rows.map(rowName).join('|'));

  // 2. Map markers carry the same numbers — every mapped stop,
  // and only mapped stops (Gatwick, stop 3, is unmapped).
  await waitFor(() => stationMarkers(w).length >= 5, 10000);
  const markers = stationMarkers(w);
  const nums = markers.map(m => m.num).filter(Boolean).sort();
  check('5 numbered map markers (6 stops minus unmapped Gatwick)',
    markers.filter(m => m.num).length === 5,
    'markers=' + JSON.stringify(markers.map(m => m.num)));
  check('map marker numbers are 1,2,4,5,6 (3 has no marker)',
    nums.join(',') === '1,2,4,5,6', 'nums=' + nums.join(','));
  check('map marker text equals its data-stop-number',
    markers.filter(m => m.num).every(m => m.text === m.num),
    'markers=' + JSON.stringify(markers.map(m => m.num + '=' + m.text)));

  // 3. Map number and table number name the same stop.
  const byNum = {};
  markers.filter(m => m.num).forEach(m => { byNum[m.num] = m; });
  check('each map number names the same stop as its table row',
    ['1', '2', '4', '5', '6'].every(n =>
      byNum[n] && byNum[n].tip.indexOf(NAMES[Number(n) - 1]) === 0
      && rowName(rows[Number(n) - 1]) === NAMES[Number(n) - 1]),
    'tips=' + JSON.stringify(Object.entries(byNum)
      .map(([n, m]) => n + ':' + m.tip.slice(0, 30))));

  // 4. Passed/next states agree between map and table.
  const m1 = byNum['1'], m2 = byNum['2'];
  check('passed stop 1 marker is muted on the map',
    !!m1 && m1.el.classList.contains('line-station-passed'),
    m1 && m1.el.className);
  check('passed stop 1 table row is muted',
    rows[0].classList.contains('stop-passed'),
    rows[0].className);
  check('next stop 2 marker is filled blue on the map',
    !!m2 && m2.el.classList.contains('map-station-next'),
    m2 && m2.el.className);
  check('next stop 2 table row is highlighted',
    rows[1].classList.contains('stop-next'),
    rows[1].className);

  // 5. The unmapped stop still has its number in the table,
  // and the header honestly says it is not on the map.
  check('unmapped stop 3 is numbered in the table',
    rowNum(rows[2]) === '3', 'num=' + rowNum(rows[2]));
  check('header says 1 stop not shown on the map',
    /1 stop not shown on the map/.test(
      (d.getElementById('trackInfo') || {}).innerHTML || ''),
    (d.getElementById('trackInfo') || {}).textContent);

  // 6. Numbers survive a zoom change on the map.
  const map = w.ensureTrackMap();
  const z0 = map.getZoom();
  map.setZoom(z0 + 1);
  await sleep(300);
  const afterZoom = stationMarkers(w)
    .map(m => m.num).filter(Boolean).sort();
  check('numbers survive a map zoom change',
    afterZoom.join(',') === '1,2,4,5,6',
    'nums=' + afterZoom.join(','));

  // 7. Numbers survive a replay scrub, and the next-stop
  // highlight moves with the replay clock: 30 min earlier the
  // train has not left Victoria, so stop 1 becomes next.
  w.applyReplay(nowMs - 1800000, 1, false);
  await sleep(500);
  const rowsR = tableRows(d);
  check('numbers survive a replay scrub (still 1..6)',
    rowsR.map(rowNum).join(',') === '1,2,3,4,5,6',
    'nums=' + rowsR.map(rowNum).join(','));
  check('in replay 30 min earlier, stop 1 is the next stop',
    rowsR[0].classList.contains('stop-next')
      && !rowsR[0].classList.contains('stop-passed'),
    rowsR[0].className);
  const markersR = stationMarkers(w);
  const r1 = markersR.find(m => m.num === '1');
  check('in replay 30 min earlier, stop 1 marker is next (blue)',
    !!r1 && r1.el.classList.contains('map-station-next')
      && !r1.el.classList.contains('line-station-passed'),
    r1 && r1.el.className);
  w.goLive();
  await sleep(300);

  // 8. The icon builder itself: a numbered icon carries the
  // number and the next-stop class; an unnumbered one stays a
  // plain hollow circle with no number anywhere.
  const numbered = w.mapStationIcon({passed: false}, false, false,
    false, 3, true);
  check('mapStationIcon(3, next) html carries data-stop-number=3',
    /data-stop-number="3"/.test(numbered.options.html)
      && />3</.test(numbered.options.html),
    numbered.options.html);
  check('mapStationIcon(3, next) html has the next-stop class',
    /map-station-next/.test(numbered.options.html),
    numbered.options.html);
  const plain = w.mapStationIcon({passed: false}, false, false, false);
  check('mapStationIcon() with no number has no number in html',
    !/stop-number/.test(plain.options.html)
      && !/map-station-numbered/.test(plain.options.html),
    plain.options.html);
  dom.window.close();

  // ---- Line view ----
  const dom2 = loadPage({fetch: fetchStub, width: 800,
    hash: '#pane=track&mode=train&country=uk'
      + '&serviceId=11597350VICTRIC_&view=line'});
  const w2 = dom2.window, d2 = w2.document;
  await waitFor(() => /Train is/.test(
    (d2.getElementById('trackInfo') || {}).innerHTML || ''), 20000);
  await sleep(300);
  // Line dots are index-based, so the unmapped stop gets a dot
  // here too — all six, in calling order left to right.
  const dots = Array.from(
    d2.querySelectorAll('#trackLineInner .line-dot.station-numbered'));
  check('line view has 6 numbered station dots (incl. unmapped)',
    dots.length === 6, 'dots=' + dots.length);
  check('line dots are numbered 1..6 in calling order',
    dots.map(x => x.dataset.stopNumber).join(',') === '1,2,3,4,5,6',
    'nums=' + dots.map(x => x.dataset.stopNumber).join(','));
  check('line dot text equals its number',
    dots.every(x => (x.textContent || '').trim()
      === x.dataset.stopNumber),
    'texts=' + dots.map(x => x.textContent).join(','));
  check('line dot 1 is muted (passed)',
    !!dots[0] && dots[0].classList.contains('line-station-passed'),
    dots[0] && dots[0].className);
  check('line dot 2 is the next stop (blue)',
    !!dots[1] && dots[1].classList.contains('line-station-next'),
    dots[1] && dots[1].className);
  const rows2 = tableRows(d2);
  check('line view table numbers match the dots',
    rows2.map(rowNum).join(',') === '1,2,3,4,5,6',
    'nums=' + rows2.map(rowNum).join(','));
  // Replay scrub in Line view: next moves to stop 1, numbers stay.
  w2.applyReplay(nowMs - 1800000, 1, false);
  await sleep(500);
  const dotsR = Array.from(
    d2.querySelectorAll('#trackLineInner .line-dot.station-numbered'));
  check('line numbers survive a replay scrub',
    dotsR.map(x => x.dataset.stopNumber).join(',') === '1,2,3,4,5,6',
    'nums=' + dotsR.map(x => x.dataset.stopNumber).join(','));
  check('line dot 1 is next in replay 30 min earlier',
    !!dotsR[0] && dotsR[0].classList.contains('line-station-next'),
    dotsR[0] && dotsR[0].className);
  w2.goLive();
  dom2.window.close();

  summary('harness-uk-stop-numbers');
})();
