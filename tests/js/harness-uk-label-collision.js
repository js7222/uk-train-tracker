// UK map train-label collision + destination labels
// (James, Three Bridges 14:20 12 Dec 2026).
//
// The screenshot: a Thameslink train (rsid TL444000) sitting at
// East Croydon has its permanent map label "TL444000" straight
// over the station name "East Croydon" — only "E...n" shows
// behind it — and the other trains show bare RID digits
// ("11587639", "11597347").
// (a) Collision: a UK train label must not overlap a station
// label at the East Croydon geometry — the train at the station
// gets its label flipped below its triangle, and the flipped
// box clears the station-name box (which the unflipped box
// would have overlapped, i.e. the screenshot geometry).
// (b) Destination labels: a UK service with rsid TL444000 and a
// known destination is labelled with the destination
// ("Brighton"), not TL444000; a service with no destination
// falls back to RID digits; non-UK labels are untouched.
// The Labels toggle must still hide the (flipped) labels.
const fs = require('fs');
const path = require('path');
const {loadPage, check, summary, sleep} = require('./helper');
const nowS = Math.floor(Date.now() / 1000);
const hhmm = ts => { const d = new Date(ts * 1000);
  return String(d.getHours()).padStart(2, '0') + ':'
    + String(d.getMinutes()).padStart(2, '0'); };
const S = (name, code, lat, lon) => ({name, code, lat, lon});
const ST = {
  BOG: S('Bognor Regis', 'BOG', 50.783, -0.673),
  HRH: S('Horsham', 'HRH', 51.0656, -0.3204),
  CRW: S('Crawley', 'CRW', 51.112, -0.187),
  TBD: S('Three Bridges', 'TBD', 51.117, -0.164),
  GTW: S('Gatwick Airport', 'GTW', 51.157, -0.161),
  ECR: S('East Croydon', 'ECR', 51.375, -0.093),
  CLJ: S('Clapham Junction', 'CLJ', 51.465, -0.17),
  VIC: S('London Victoria', 'VIC', 51.495, -0.144),
  LBG: S('London Bridge', 'LBG', 51.505, -0.121),
  HHE: S('Haywards Heath', 'HHE', 51.006, -0.099),
  BTN: S('Brighton', 'BTN', 50.829, -0.141),
};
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
const ROUTES = {
  // The screenshot train: Thameslink, rsid TL444000, at East
  // Croydon right now (ECR expected == now, inside the 120s
  // at-station window, so its position is ECR exactly).
  '11544400THBDGS__': route('11544400THBDGS__', 'London Bridge',
    'Brighton',
    ['LBG', 'ECR', 'GTW', 'TBD', 'HHE', 'BTN'],
    [-1800, 0, 1800, 2700, 4500, 6300], 0, 'Thameslink'),
  // Another Brighton train, elsewhere on the corridor, so the
  // destination label is not unique to one train.
  '11587629THBDGS__': route('11587629THBDGS__', 'London Bridge',
    'Brighton',
    ['LBG', 'ECR', 'GTW', 'TBD', 'CRW', 'HHE', 'BTN'],
    [-5400, -3600, -1800, -900, -540, 900, 3600], 0, 'Thameslink'),
  '11595475THBDGS__': route('11595475THBDGS__', 'Bognor Regis',
    'London Victoria',
    ['BOG', 'HRH', 'CRW', 'TBD', 'GTW', 'ECR', 'CLJ', 'VIC'],
    [-4500, -540, 360, 900, 1440, 3600, 5040, 5940], 240),
  // No destination anywhere (service or route): must fall back
  // to RID digits, never an invented destination. Sitting at
  // Gatwick, clear of East Croydon.
  '11587777THBDGS__': route('11587777THBDGS__', 'Three Bridges',
    '',
    ['TBD', 'GTW', 'ECR', 'LBG'],
    [-1800, 0, 1800, 3600], 0),
};
const DOTS = Object.values(ST).map(s => ({name: s.name, country: 'uk',
  lat: s.lat, lon: s.lon, code: s.code, tier: 2, imp: 3}));
DOTS.find(d => d.code === 'TBD').tier = 1;
DOTS.find(d => d.code === 'TBD').imp = 1;
function boardService(id, rsid) {
  const r = ROUTES[id];
  const hubStop = r.stations.find(s => s.code === 'TBD')
    || r.stations[0];
  return {service_id: id, uid: id, rsid: rsid || '',
    operator: r.operator, scheduled: hubStop.scheduled,
    expected: hubStop.expected, platform: '1',
    status: r.status, delay_minutes: r.delay_minutes,
    cancelled: false, origin: r.origin, destination: r.destination,
    origin_crs: r.stations[0].code,
    destination_crs: r.stations[r.stations.length - 1].code};
}
const BOARD = {station: 'TBD', station_name: 'Three Bridges',
  country: 'uk', generated_at: new Date().toISOString(),
  services: [
    boardService('11544400THBDGS__', 'TL444000'),
    boardService('11587629THBDGS__'),
    boardService('11595475THBDGS__'),
    boardService('11587777THBDGS__')]};
function fetchStub(url) {
  const u = String(url);
  const json = v => Promise.resolve({ok: true, status: 200,
    json: async () => JSON.parse(JSON.stringify(v)),
    text: async () => JSON.stringify(v)});
  if (u.includes('/api/network')) {
    return json({hubs: [], routes: [], zoom: 6, partial: false,
      trains: []});
  }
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
async function waitFor(fn, t) {
  const t0 = Date.now();
  while (Date.now() - t0 < (t || 15000)) {
    try { if (fn()) return true; } catch (e) { /* retry */ }
    await sleep(50);
  }
  return false;
}
function distKm(p, q) {
  const kx = Math.cos(p[0] * Math.PI / 180) * 111.32;
  return Math.hypot((p[1] - q[1]) * kx, (p[0] - q[0]) * 111.32);
}
// Walk every map layer; return {layer, el, tooltip} for the
// train marker carrying this service id.
function trainLayer(w, serviceId) {
  const map = w.ensureTrackMap();
  let found = null;
  const walk = layer => {
    if (found) return;
    if (layer && layer.getLatLng && layer.options && layer.options.icon) {
      const el = layer.getElement && layer.getElement();
      if (el && el.dataset && el.dataset.serviceId === serviceId) {
        const tt = layer.getTooltip && layer.getTooltip();
        found = {layer, el, tooltip: tt,
          tooltipEl: tt && tt.getElement ? tt.getElement() : null};
        return;
      }
    }
    if (layer && layer.eachLayer) layer.eachLayer(walk);
  };
  map.eachLayer(walk);
  return found;
}
// The permanent station tooltip for a station name.
function stationTooltipEl(w, name) {
  const map = w.ensureTrackMap();
  let found = null;
  const walk = layer => {
    if (found) return;
    if (layer && layer.getTooltip) {
      const tt = layer.getTooltip();
      if (tt && tt.options && tt.options.permanent
          && tt.getContent && tt.getContent() === name
          && tt.getElement) found = tt.getElement();
    }
    if (layer && layer.eachLayer) layer.eachLayer(walk);
  };
  map.eachLayer(walk);
  return found;
}
// Label boxes in container px, same estimates as dashboard.js:
// train label 11px bold ~6.5px/char + 10px, 19px tall, top
// direction bottom edge 12px above the marker, bottom direction
// top edge 12px below it; station label ~6.5px/char + 12px,
// 30px tall above the station point.
function trainLabelBox(pt, text, dir) {
  const wpx = Math.min(260, Math.max(30, text.length * 6.5 + 10));
  return dir === 'bottom'
    ? {left: pt.x - wpx / 2, right: pt.x + wpx / 2,
       top: pt.y + 12, bottom: pt.y + 31}
    : {left: pt.x - wpx / 2, right: pt.x + wpx / 2,
       top: pt.y - 31, bottom: pt.y - 12};
}
function stationLabelBox(pt, name) {
  const halfW = Math.min(110, Math.max(34,
    (name.length * 6.5 + 12) / 2));
  return {left: pt.x - halfW, right: pt.x + halfW,
    top: pt.y - 34, bottom: pt.y - 4};
}
function overlaps(a, b, m) {
  return a.left - m < b.right && a.right + m > b.left
    && a.top - m < b.bottom && a.bottom + m > b.top;
}

(async () => {
  const dom = loadPage({fetch: fetchStub, width: 800,
    hash: '#pane=track&mode=station&country=uk&station=TBD'
      + '&stationName=Three%20Bridges&view=map'});
  const w = dom.window, d = w.document;
  await waitFor(() => w.ensureTrackMap && trainMarkers(d).length >= 4,
    20000);
  check('all 4 board trains drawn as triangles',
    trainMarkers(d).length >= 4,
    'drawn=' + trainMarkers(d).length);
  // Permanent labels appear at tier 3+: zoom in like James did.
  const map = w.ensureTrackMap();
  map.setZoom(11);
  await waitFor(() => trainMarkers(d).length >= 4, 15000);
  const tl = trainLayer(w, '11544400THBDGS__');
  let settled = false;
  for (let i = 0; i < 10 && !settled; i++) {
    const a = tl && tl.layer.getLatLng();
    await sleep(400);
    const b = tl && tl.layer.getLatLng();
    settled = !!a && !!b && distKm([a.lat, a.lng], [b.lat, b.lng]) < 0.05;
  }
  check('TL444000 marker settles after zooming in', settled);
  check('map is at tier 3+ (permanent labels)',
    w.currentLodTier() >= 3, 'tier=' + w.currentLodTier());
  // (b) Destination label, rendered: the TL444000 service is
  // labelled with its destination, not its rsid.
  const tlNow = trainLayer(w, '11544400THBDGS__');
  check('TL444000 train is drawn', !!tlNow);
  const tip = tlNow && tlNow.tooltip;
  check('TL444000 train has a permanent tooltip',
    !!tip && !!tip.options && tip.options.permanent === true,
    'permanent=' + (tip && tip.options && tip.options.permanent));
  const tipText = tlNow && tlNow.tooltipEl
    ? (tlNow.tooltipEl.textContent || '') : '';
  check('TL444000 train label shows the destination, not the rsid',
    tipText === 'Brighton',
    'label=' + JSON.stringify(tipText));
  check('no rendered label shows TL444000 or a raw serviceID',
    ![...d.querySelectorAll('.lod-label')]
      .some(el => /TL444000|THBDGS_/.test(el.textContent || '')),
    'labels=' + JSON.stringify([...d.querySelectorAll('.lod-label')]
      .map(el => el.textContent)));
  // (b) Fallback, rendered: the no-destination train shows RID
  // digits, not a blank or invented destination.
  const fb = trainLayer(w, '11587777THBDGS__');
  const fbText = fb && fb.tooltipEl
    ? (fb.tooltipEl.textContent || '') : '';
  check('no-destination train falls back to RID digits',
    fbText === '11587777', 'label=' + JSON.stringify(fbText));
  // (b) Unit level: mapTrainLabel itself.
  check('mapTrainLabel: UK + destination -> destination',
    w.mapTrainLabel({route: {country: 'uk', destination: 'Brighton'},
      service: {rsid: 'TL444000', destination: 'Brighton'},
      label: 'TL444000'}) === 'Brighton');
  check('mapTrainLabel: UK, no destination -> old label (RID)',
    w.mapTrainLabel({route: {country: 'uk', destination: ''},
      service: {rsid: '', destination: ''},
      label: '11587777'}) === '11587777');
  check('mapTrainLabel: non-UK keeps its train number',
    w.mapTrainLabel({route: {country: 'it', destination: 'Trieste'},
      label: '3876'}) === '3876');
  check('mapTrainLabel: UK arrival uses service destination',
    w.mapTrainLabel({route: {country: 'uk', destination: ''},
      service: {destination: 'London Victoria'},
      label: '11597347'}) === 'London Victoria');
  // (a) Collision, rendered: the East Croydon station label
  // exists, and the TL444000 label is flipped below its
  // triangle — the direction Leaflet actually bound.
  const ecrTip = stationTooltipEl(w, 'East Croydon');
  check('East Croydon has a permanent station label',
    !!ecrTip, 'found=' + !!ecrTip);
  const dir = tip && tip.options && tip.options.direction;
  check('train-at-station label is flipped below its triangle',
    dir === 'bottom', 'direction=' + dir);
  check('flipped label still carries the lod-label class'
    + ' (Labels toggle hides it)',
    !!tlNow.tooltipEl
      && tlNow.tooltipEl.classList.contains('lod-label'));
  // (a) Geometry: at the screenshot geometry the unflipped
  // label WOULD have overlapped the station name, and the
  // flipped one clears it.
  const map2 = w.ensureTrackMap();
  const trainPt = map2.latLngToContainerPoint(
    tlNow.layer.getLatLng());
  const stPt = map2.latLngToContainerPoint([51.375, -0.093]);
  const stBox = stationLabelBox(stPt, 'East Croydon');
  check('unflipped label would have overlapped East Croydon'
    + ' (the screenshot bug)',
    overlaps(trainLabelBox(trainPt, 'Brighton', 'top'), stBox, 2));
  check('flipped label clears the East Croydon station label',
    !overlaps(trainLabelBox(trainPt, 'Brighton', dir), stBox, 2));
  check('trainLabelDirection flips at the station, not mid-leg',
    w.trainLabelDirection([51.375, -0.093], 'Brighton') === 'bottom'
    && w.trainLabelDirection([51.30, -0.13], 'Brighton') === 'top',
    'atECR=' + w.trainLabelDirection([51.375, -0.093], 'Brighton')
    + ' midLeg=' + w.trainLabelDirection([51.30, -0.13], 'Brighton'));
  // Labels toggle still hides the flipped labels.
  const toggle = d.getElementById('showLabelsToggle');
  toggle.checked = false;
  toggle.dispatchEvent(new w.Event('change', {bubbles: true}));
  await sleep(100);
  check('Labels off adds .hide-labels to the diagram',
    d.getElementById('trackDiagram')
      .classList.contains('hide-labels'));
  toggle.checked = true;
  toggle.dispatchEvent(new w.Event('change', {bubbles: true}));
  await sleep(100);
  check('Labels back on removes .hide-labels',
    !d.getElementById('trackDiagram')
      .classList.contains('hide-labels'));
  dom.window.close();
  summary('harness-uk-label-collision');
})();
