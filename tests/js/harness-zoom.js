const {loadPage, check, summary, sleep} = require('./helper');
const HUB = {name:'Roma Termini', code:'S08409', lat:41.901, lon:12.501};
const S = (name, code, lat, lon) => ({name, code, lat, lon});
const ROUTES = {
 'Milano Centrale': [HUB, S('Firenze S.M.N.','S06421',43.776,11.248),
   S('Bologna C.le','S05043',44.505,11.343), S('Reggio Emilia AV','S05212',44.723,10.646),
   S('Milano Rogoredo','S01820',45.433,9.239), S('Milano Centrale','S01700',45.486,9.204)],
 'Torino Porta Nuova': [HUB, S('Firenze S.M.N.','S06421',43.776,11.248),
   S('Bologna C.le','S05043',44.505,11.343), S('Parma','S05007',44.801,10.328),
   S('Piacenza','S05015',45.052,9.703), S('Milano Centrale','S01700',45.486,9.204),
   S('Novara','S01010',45.446,8.617), S('Torino Porta Susa','S00219',45.070,7.665),
   S('Torino Porta Nuova','S00220',45.062,7.678)],
 'Venezia S.lucia': [HUB, S('Firenze S.M.N.','S06421',43.776,11.248),
   S('Bologna C.le','S05043',44.505,11.343), S('Ferrara','S05100',44.838,11.604),
   S('Padova','S02610',45.417,11.881), S('Venezia Mestre','S02589',45.483,12.232),
   S('Venezia S.lucia','S02593',45.441,12.321)],
 'Gorizia Centrale': [HUB, S('Firenze S.M.N.','S06421',43.776,11.248),
   S('Bologna C.le','S05043',44.505,11.343), S('Padova','S02610',45.417,11.881),
   S('Venezia Mestre','S02589',45.483,12.232), S('Treviso C.','S02712',45.660,12.245),
   S('Pordenone','S02701',45.955,12.654), S('Udine','S03026',46.057,13.246),
   S('Gorizia Centrale','S03303',45.943,13.606)],
 'Napoli Centrale': [HUB, S('Napoli Afragola','S09219',40.931,14.339),
   S('Napoli Centrale','S09218',40.853,14.272)],
 'Reggio Calabria': [HUB, S('Napoli Centrale','S09218',40.853,14.272),
   S('Salerno','S09308',40.680,14.773), S('Paola','S11700',39.360,16.038),
   S('Lamezia Terme','S11750',38.918,16.254), S('Reggio Calabria','S11781',38.114,15.650)],
 'Fiumicino Aeroporto': [HUB, S('Roma Ostiense','S08420',41.876,12.482),
   S('Fiumicino Aeroporto','S08430',41.794,12.251)],
 'Ancona': [HUB, S('Orte','S08300',42.430,12.400), S('Terni','S08200',42.563,12.652),
   S('Foligno','S08100',42.955,12.702), S('Ancona','S07000',43.616,13.497)],
};
const COUNTS = {'Milano Centrale':4,'Torino Porta Nuova':3,'Venezia S.lucia':3,
  'Napoli Centrale':4,'Reggio Calabria':2,'Fiumicino Aeroporto':3,
  'Gorizia Centrale':1,'Ancona':2};
let uid = 9000;
const services = [];
const routeById = {};
Object.entries(COUNTS).forEach(([dest, count]) => {
  for (let j = 0; j < count; j++) {
    const num = uid++;
    const id = 'IT:S08409:' + num + ':1796511600000';
    services.push({service_id:id, uid:String(num), destination:dest,
      origin:HUB.name, scheduled:'13:0' + (j % 10), expected:'13:0' + (j % 10),
      delay_minutes:0, platform:'5', operator:'Trenitalia', status:'On time'});
    const stops = ROUTES[dest].map((s, k) => ({...s,
      scheduled:'1' + (3 + k) + ':00', expected:'1' + (3 + k) + ':00',
      delay_minutes:0, passed:k===0, is_next:k===1, platform:'5'}));
    routeById[id] = {service_id:id, uid:String(num), country:'it',
      origin:HUB.name, destination:dest, operator:'Trenitalia',
      status:'running', delay_minutes:0, stations:stops,
      position:{lat:HUB.lat, lon:HUB.lon, progress:0.2}};
  }
});
const board = {station:HUB.name, country:'it', services};
async function fetchStub(url) {
  const u = String(url);
  const json = async v => ({ok:true, status:200, json: async()=>v,
    text: async()=>JSON.stringify(v)});
  if (u.includes('/api/europe/departures')) { await sleep(50); return json(board); }
  if (u.includes('/api/europe/arrivals')) { await sleep(400); return json(board); }
  if (u.includes('/api/station-routes')) {
    await sleep(300);
    const ids = decodeURIComponent(u.split('ids=')[1].split('&')[0]).split(',');
    const routes = {};
    ids.forEach(id => { if (routeById[id]) routes[id] = routeById[id]; });
    return json({routes});
  }
  if (u.includes('/api/status')) return json({ok:true});
  if (u.includes('station-dots')) return json({stations:[]});
  return json({});
}
function snapshot(d) {
  const inner = d.getElementById('trackLineInner');
  const nodes = {};
  inner.querySelectorAll('.station-graph-node').forEach(el => {
    nodes[el.dataset.name] = {x:parseFloat(el.style.left),
      y:parseFloat(el.style.top)};
  });
  const labels = [...inner.querySelectorAll(
    '.station-graph-label, .line-train-label')].map(el => ({
      name: el.textContent, kind: el.dataset.labelKind,
      l:parseFloat(el.style.left), t:parseFloat(el.style.top),
      r:parseFloat(el.style.left)+parseFloat(el.style.width),
      b:parseFloat(el.style.top)+(parseFloat(el.style.height)||15)}));
  return {nodes, labels, height:parseFloat(inner.style.height)||0,
    width:parseFloat(inner.style.width)||0,
    edges:inner.querySelectorAll('.station-graph-edge').length};
}
(async () => {
  const t0 = Date.now();
  const dom = loadPage({fetch: fetchStub, width: parseInt(process.env.WIDTH||'800',10),
    hash:'#pane=track&mode=station&country=it&station=S08409&stationName=Roma%20Termini&view=line'});
  const w = dom.window, d = w.document;
  let firstFrameMs = null;
  for (let t = 0; t < 80; t++) {
    await sleep(50);
    const s = snapshot(d);
    if (firstFrameMs == null && s.edges >= 3
        && Object.keys(s.nodes).length >= 5) firstFrameMs = Date.now() - t0;
    if (t > 40 && Object.keys(s.nodes).length >= 15) break;
  }
  await sleep(1200);
  const s = snapshot(d);
  const inner = d.getElementById('trackLineInner');
  const container = d.getElementById('trackLine');
  console.log('firstFrameMs', firstFrameMs, 'nodes',
    Object.keys(s.nodes).length, 'W', s.width, 'H', s.height,
    'transform', inner.style.transform,
    'containerH', container.style.height);
  check('first meaningful diagram <2s stubbed', firstFrameMs != null
    && firstFrameMs < 2000, 'ms=' + firstFrameMs);
  check('aspect bounded H<=620 desktop', s.height <= 620, 'H=' + s.height);
  check('hub rendered', !!s.nodes['Roma Termini']);
  // DOM order: status slot below diagram
  const slot = d.getElementById('diagramStatusSlot');
  const order = container.compareDocumentPosition(slot);
  check('status slot below line diagram',
    !!(order & w.Node.DOCUMENT_POSITION_FOLLOWING));
  check('diagramStatus inside slot below',
    slot.contains(d.getElementById('diagramStatus'))
    && slot.contains(d.getElementById('lodHint')));
  check('slot reserved height', slot != null);
  // hub label not overlapping hub marker / train triangles
  const hub = s.nodes['Roma Termini'];
  const hubLabel = s.labels.find(l => l.name === 'Roma Termini');
  check('hub label present', !!hubLabel);
  if (hubLabel) check('hub label clear of hub marker',
    hubLabel.b < hub.y - 8 || hubLabel.t > hub.y + 8
    || hubLabel.r < hub.x - 8 || hubLabel.l > hub.x + 8,
    JSON.stringify(hubLabel) + ' hub=' + JSON.stringify(hub));
  const trains = [...inner.querySelectorAll('.line-train')].map(el => ({
    x: parseFloat(el.style.left), y: parseFloat(el.style.top)}));
  let labelOnTrain = [];
  s.labels.filter(l => l.kind === 'station-graph').forEach(l => {
    trains.forEach(t => {
      if (t.x > l.l - 8 && t.x < l.r + 8 && t.y > l.t - 8 && t.y < l.b + 8)
        labelOnTrain.push(l.name);
    });
  });
  check('station labels clear of triangles', labelOnTrain.length === 0,
    labelOnTrain.join(','));
  // zoom in via overlay button
  const scale0 = parseFloat(inner.dataset.zoomScale || '1');
  d.getElementById('lineZoomInBtn').click();
  await sleep(300);
  const scale1 = parseFloat(inner.dataset.zoomScale || '1');
  console.log('scale', scale0, '->', scale1, inner.style.transform);
  check('zoom in increases scale', scale1 > scale0 * 1.2);
  check('overlay visible in line view',
    d.getElementById('lineZoomControls').style.display === 'inline-flex');
  d.getElementById('lineZoomInBtn').click();
  await sleep(300);
  const scale2 = parseFloat(inner.dataset.zoomScale || '1');
  const labels2 = snapshot(d).labels.length;
  check('zoom in again (tier up)', scale2 > scale1);
  console.log('labels zoomed', labels2, 'scale2', scale2);
  d.getElementById('lineZoomOutBtn').click();
  await sleep(200);
  check('zoom out decreases scale',
    parseFloat(inner.dataset.zoomScale) < scale2);
  d.getElementById('lineFitBtn').click();
  await sleep(300);
  check('fit resets near fit scale',
    parseFloat(inner.dataset.zoomScale) <= 1.0,
    inner.dataset.zoomScale + ' vs ' + scale0);
  summary('zoom-status-speed');
  w.close();
})();
