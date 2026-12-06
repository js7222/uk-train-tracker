const {loadPage, check, summary, sleep} = require('./helper');
// Trieste 14:40 screenshot: route line straight across the Gulf
// of Trieste, triangles in the sea SW of the station. Coastal
// stops (Sistiana/Monfalcone/Cervignano/Latisana/Portogruaro/
// San Dona) are all imp 5 in the dots dataset, so corridor
// waypoint inference (imp<=3) excluded every one of them and
// the spine chorded the bay; hub overlap spread was a ring, so
// clustered triangles landed SW in the water.
async function fetchStub(url) {
  const json = async v => ({ok: true, status: 200,
    json: async () => v, text: async () => JSON.stringify(v)});
  if (String(url).includes('/api/status')) return json({ok: true});
  return json({});
}
(async () => {
  const dom = loadPage({fetch: fetchStub, width: 390,
    hash: '#pane=track&mode=train&view=map'});
  const w = dom.window;
  await sleep(600);
  const out = w.eval(`(() => {
    stationDotsData = [
      {name:'Trieste Centrale',country:'it',code:'S03317',lat:45.658,lon:13.772,imp:1},
      {name:'Sistiana Visogliano',country:'it',code:'',lat:45.775,lon:13.646,imp:5},
      {name:'Monfalcone',country:'it',code:'',lat:45.808,lon:13.543,imp:5},
      {name:'Trieste Airport',country:'it',code:'',lat:45.817,lon:13.486,imp:3},
      {name:'Gorizia Centrale',country:'it',code:'',lat:45.933,lon:13.607,imp:3},
      {name:'Cervignano Aquileia Grado',country:'it',code:'',lat:45.824,lon:13.343,imp:5},
      {name:'Latisana Lignano Bibione',country:'it',code:'',lat:45.778,lon:13.001,imp:5},
      {name:'Portogruaro Caorle',country:'it',code:'',lat:45.781,lon:12.832,imp:5},
      {name:'s Dona di Piave Jesolo',country:'it',code:'',lat:45.640,lon:12.560,imp:5},
      {name:'Venezia Mestre',country:'it',code:'S02589',lat:45.482,lon:12.232,imp:1},
      {name:'Venezia S.lucia',country:'it',code:'S02593',lat:45.441,lon:12.321,imp:1}];
    const hub = {name:'Trieste Centrale',code:'S03317',
      lat:45.658,lon:13.772,mapped:true};
    const end = {name:'Venezia S.lucia',code:'S02593',
      lat:45.441,lon:12.321,mapped:true};
    const sts = spineStations('it', hub, end, false);
    // Short coastal segment Trieste->Monfalcone must bend via
    // Sistiana instead of chording the gulf.
    const seg = expandCorridor([[45.658,13.772],[45.808,13.543]]);
    // Hub cluster spread: NW-bound trains at Trieste must spread
    // ALONG the NW-SE route axis, never ring into the sea SW.
    const trains = Array.from({length: 5}, () => ({
      position: {lat: 45.658, lon: 13.772}, bearingDeg: -140}));
    const spanLat = 0.12;  // screenshot-ish viewport
    const spread = spreadTrainPositions(trains, spanLat / 60);
    const pxPerDeg = 600 / spanLat;
    const offs = spread.positions.map(p => ({
      dLat: p[0] - 45.658, dLon: p[1] - 13.772,
      px: Math.hypot(p[0] - 45.658, p[1] - 13.772) * pxPerDeg}));
    // Perpendicular distance from the NW-SE axis. Bearing is
    // CSS degrees from east: unit lon=cos, lat=-sin.
    const rad = -140 * Math.PI / 180;
    const ux = Math.cos(rad), uy = -Math.sin(rad);  // lon, lat
    const perpPx = offs.map(o => Math.abs(
      o.dLon * uy - o.dLat * ux) * pxPerDeg);
    // Messina ferry: Reggio -> Messina Centrale crosses the
    // strait legitimately (traghetto); Trieste must not.
    const ferry = expandCorridor([[38.104,15.636],[38.185,15.561]]);
    const ferrySpine = spineStations('it',
      {name:'Reggio Calabria Centrale',code:'S11781',lat:38.104,lon:15.636,mapped:true},
      {name:'Messina Centrale',code:'S12301',lat:38.185,lon:15.561,mapped:true},
      false);
    let maxSegDeg = 0;
    for (let i = 1; i < sts.length; i++) {
      maxSegDeg = Math.max(maxSegDeg, Math.hypot(
        sts[i].lat - sts[i-1].lat, sts[i].lon - sts[i-1].lon));
    }
    const routed = expandCorridor(sts.map(s => [s.lat, s.lon]));
    return {ferry: ferry, ferrySpine: ferrySpine.map(s => s.name),
      segCount: sts.length - 1, maxSegDeg: maxSegDeg,
      routedPts: routed.pts.length,
      names: sts.map(s => s.name),
      firstLat: sts.length > 1 ? sts[1].lat : null,
      segPts: seg.pts, offs: offs, perpPx: perpPx};
  })()`);
  console.log('spine:', out.names.join(' > '));
  console.log('segment pts:', JSON.stringify(out.segPts));
  console.log('spread offs:', JSON.stringify(out.offs),
    'perpPx:', JSON.stringify(out.perpPx));
  check('spine includes Monfalcone-ish coastal waypoint',
    out.names.some(n => /Monfalcone|Sistiana/.test(n)),
    out.names.join('>'));
  check('spine includes >=3 coastal intermediates',
    out.names.filter(n => /Monfalcone|Sistiana|Cervignano|Latisana|Portogruaro|Dona/.test(n)).length >= 3,
    out.names.join('>'));
  check('first waypoint landward (north of Trieste)',
    out.firstLat != null && out.firstLat > 45.72,
    'firstLat=' + out.firstLat);
  check('spine does not detour via Gorizia branch',
    !out.names.some(n => /Gorizia/.test(n)), out.names.join('>'));
  check('Trieste-Monfalcone segment bends via Sistiana',
    out.segPts.length >= 3
    && out.segPts.some(p => Math.abs(p[0] - 45.775) < 0.01),
    JSON.stringify(out.segPts));
  check('hub spread along route axis (perp <=12px)',
    Math.max(...out.perpPx) <= 12,
    'perpPx=' + JSON.stringify(out.perpPx));
  check('no triangle in SW sea quadrant',
    !out.offs.some(o => o.dLat < -0.0005 && o.dLon < -0.0005),
    JSON.stringify(out.offs));
  const ferrySeg = (out.ferry.segments || [])
    .find(s => s.ferry);
  check('Messina crossing is ferry segment',
    !!ferrySeg, JSON.stringify(out.ferry));
  check('ferry segment labelled traghetto / ferry',
    !!ferrySeg && /traghetto \/ ferry/.test(ferrySeg.label || ''),
    JSON.stringify(ferrySeg));
  check('ferry via Villa San Giovanni + Messina Marittima',
    out.ferry.pts.some(p => Math.abs(p[0] - 38.2166) < 0.01
      && Math.abs(p[1] - 15.6344) < 0.01)
    && out.ferry.pts.some(p => Math.abs(p[0] - 38.18778) < 0.01
      && Math.abs(p[1] - 15.56361) < 0.01),
    JSON.stringify(out.ferry.pts));
  check('ferry spine names Villa + Marittima',
    out.ferrySpine.some(n => /Villa San Giovanni/.test(n))
    && out.ferrySpine.some(n => /Messina Marittima/.test(n)),
    out.ferrySpine.join('>'));
  check('Trieste segment is not ferry',
    !(out.segPts && JSON.stringify(out.segPts).includes('ferry')),
    JSON.stringify(out.segPts));
  check('Trieste-Venezia denser segments (>=6)',
    out.segCount >= 6, 'segs=' + out.segCount
    + ' ' + out.names.join('>'));
  check('max segment bounded (~25km, <=0.45deg)',
    out.maxSegDeg <= 0.45, 'maxSegDeg=' + out.maxSegDeg);
  summary('harness-trieste');
  process.exit(process.exitCode || 0);
})().catch(e => { console.error(e); process.exitCode = 1; });
