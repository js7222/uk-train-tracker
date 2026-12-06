// RJ 84 Venezia -> Muenchen train MAP fit (James screenshot
// 17:31 6 Dec 2026): map zoomed on Verona-Vicenza, straight
// chords, train near Muenchen Ost out of frame. Default fit
// must frame the whole route (or centre the tracked train on
// a huge route) with the tracked train ALWAYS in frame, and
// the route must corridor-expand through its hubs
// (Mestre/Padova/Vicenza, Rovereto/Trento/Bolzano/Bressanone)
// even when intermediate stops arrive unmapped and the
// station-dots dataset lands after the first route render.
const {loadPage, check, summary, sleep} = require('./helper');
const nowS = Math.floor(Date.now() / 1000);
const hhmm = ts => { const d = new Date(ts * 1000);
  return String(d.getHours()).padStart(2, '0') + ':'
    + String(d.getMinutes()).padStart(2, '0'); };
// Sparse payload: only Venezia, Verona, Innsbruck, Muenchen
// mapped; every intermediate stop unmapped (lat/lon null), as
// a cross-border payload can arrive before geocoding fills in.
const RAW = [
  ['Venezia S.lucia', 45.441, 12.320], ['Venezia Mestre', null, null],
  ['Padova', null, null], ['Vicenza', null, null],
  ['Verona Porta Nuova', 45.429, 10.983], ['Rovereto', null, null],
  ['Trento', null, null], ['Bolzano', null, null],
  ['Bressanone', null, null], ['Fortezza', null, null],
  ['Brennero', null, null], ['Innsbruck Hbf', 47.263, 11.401],
  ['Woergl Hbf', null, null], ['Kufstein', null, null],
  ['Rosenheim', null, null], ['Muenchen Ost', null, null],
  ['Muenchen Hbf', 48.140, 11.559]];
const stations = RAW.map((s, i) => ({
  name: s[0], code: '', country: i < 11 ? 'it' : 'at',
  lat: s[1], lon: s[2], mapped: s[1] != null,
  scheduled: hhmm(nowS - 7200 + i * 600),
  expected: hhmm(nowS - 7200 + i * 600),
  scheduled_ts: nowS - 7200 + i * 600,
  expected_ts: nowS - 7200 + i * 600,
  platform: '1', cancelled: false,
  passed: i < 15, is_next: i === 15}));
const TRAIN_POS = [48.127, 11.605];  // near Muenchen Ost
const route = {country: 'at', service_id: 'AT:84:20261206:8300094:1135',
  uid: 'RJ 84', origin: 'Venezia S.lucia',
  destination: 'Muenchen Hbf', operator: 'OEBB',
  scheduled: hhmm(nowS - 7200), expected: hhmm(nowS - 7200),
  delay_minutes: 4, cancelled: false, status: 'running',
  generated_at: new Date(nowS * 1000).toISOString(),
  as_of_ts: nowS, unmapped_stops: 13, stations: stations,
  polyline: stations.filter(s => s.lat != null)
    .map(s => [s.lat, s.lon]),
  position: {lat: TRAIN_POS[0], lon: TRAIN_POS[1],
    source: 'live', between: ['Rosenheim', 'Muenchen Ost'],
    at_station: null, progress: 0.97},
  next_stop: {name: 'Muenchen Ost',
    scheduled: hhmm(nowS + 300), expected: hhmm(nowS + 300)}};
const dot = (name, country, lat, lon, imp) =>
  ({name: name, country: country, lat: lat, lon: lon, code: '',
    tier: imp <= 2 ? 1 : 3, imp: imp});
const DOTS = [
  dot('Venezia Mestre', 'it', 45.4819, 12.2319, 2),
  dot('Padova', 'it', 45.4178, 11.8806, 2),
  dot('Vicenza', 'it', 45.5415, 11.5408, 2),
  dot('Rovereto', 'it', 45.8910, 11.0336, 3),
  dot('Trento', 'it', 46.0723, 11.1189, 2),
  dot('Bolzano', 'it', 46.4964, 11.3588, 2),
  dot('Bressanone', 'it', 46.7099, 11.6498, 3),
  dot('Fortezza', 'it', 46.7887, 11.6101, 3),
  dot('Brennero', 'it', 47.0023, 11.5054, 3),
  dot('Woergl Hbf', 'at', 47.4915, 12.0606, 2),
  dot('Kufstein', 'at', 47.5830, 12.1657, 2),
  dot('Rosenheim', 'de', 47.8503, 12.1195, 3),
  dot('Muenchen Ost', 'de', 48.1274, 11.6050, 2)];
function fetchStub(url) {
  const u = String(url);
  const json = o => Promise.resolve({ok: true, status: 200,
    json: async () => JSON.parse(JSON.stringify(o)),
    text: async () => '{}'});
  // Dots land AFTER the first route render (slow cold fetch):
  // the first draw has no corridor hubs available.
  if (u.includes('/api/station-dots')) {
    return sleep(1200).then(() => json({stations: DOTS}));
  }
  if (u.includes('/api/nearby')) return json({tracked: route,
    others: [], total_others: 0});
  if (u.includes('/api/route')) return json(route);
  if (u.includes('/api/status')) return json({source: 'demo'});
  return json({});
}
(async () => {
  const dom = loadPage({fetch: fetchStub, width: 390,
    hash: '#pane=track&mode=train&country=at&serviceId='
      + encodeURIComponent(route.service_id) + '&view=map'});
  const w = dom.window, d = w.document;
  await sleep(4000);
  const info = w.eval(`(() => {
    const b = trackMap.getBounds();
    const lines = [];
    trackLayerGroup.eachLayer(l => {
      if (l.getLatLngs) {
        const pts = l.getLatLngs().flat(Infinity)
          .filter(p => p && typeof p.lat === 'number')
          .map(p => [p.lat, p.lng]);
        if (pts.length >= 2) lines.push(pts);
      }
    });
    return {north: b.getNorth(), south: b.getSouth(),
      east: b.getEast(), west: b.getWest(),
      zoom: trackMap.getZoom(), lines: lines};
  })()`);
  const inFrame = p => p[0] <= info.north && p[0] >= info.south
    && p[1] <= info.east && p[1] >= info.west;
  check('tracked train (Muenchen Ost) in frame',
    inFrame(TRAIN_POS),
    'bounds N' + info.north.toFixed(2) + ' S'
      + info.south.toFixed(2) + ' E' + info.east.toFixed(2)
      + ' W' + info.west.toFixed(2) + ' zoom ' + info.zoom);
  check('whole route in frame (Venezia + Muenchen Hbf)',
    inFrame([45.441, 12.320]) && inFrame([48.140, 11.559]),
    'bounds N' + info.north.toFixed(2) + ' S'
      + info.south.toFixed(2) + ' E' + info.east.toFixed(2)
      + ' W' + info.west.toFixed(2));
  const allPts = info.lines.flat();
  const near = (lat, lon) => allPts.some(p =>
    Math.abs(p[0] - lat) < 0.03 && Math.abs(p[1] - lon) < 0.03);
  check('route via Mestre/Padova/Vicenza',
    near(45.4819, 12.2319) && near(45.4178, 11.8806)
      && near(45.5415, 11.5408),
    'pts=' + allPts.length);
  check('route via Trento/Bolzano/Bressanone',
    near(46.0723, 11.1189) && near(46.4964, 11.3588)
      && near(46.7099, 11.6498),
    'pts=' + allPts.length);
  const segKm = (a, b) => Math.hypot((b[0] - a[0]) * 110.57,
    (b[1] - a[1]) * 111.32 * Math.cos(a[0] * Math.PI / 180));
  let maxSeg = 0;
  info.lines.forEach(pts => {
    for (let i = 1; i < pts.length; i++) {
      maxSeg = Math.max(maxSeg, segKm(pts[i - 1], pts[i]));
    }
  });
  check('max drawn segment bounded (<70km, no long chord)',
    maxSeg < 70, 'maxSeg=' + maxSeg.toFixed(1) + 'km');
  dom.window.close(); summary('rj84-map');
})().catch(e => { console.error(e); process.exitCode = 1; });
