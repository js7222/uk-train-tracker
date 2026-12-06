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
    await sleep(500);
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
  const dom = loadPage({fetch: fetchStub,
    hash:'#pane=track&mode=station&country=it&station=S08409&stationName=Roma%20Termini&view=line'});
  const w = dom.window, d = w.document;
  // Capture an early (partial chunk) snapshot with several nodes,
  // then the settled one: existing nodes must not move.
  let early = null;
  for (let t = 0; t < 60; t++) {
    await sleep(100);
    const s = snapshot(d);
    if (!early && Object.keys(s.nodes).length >= 8) early = s;
    if (t > 30 && Object.keys(s.nodes).length >= 15) break;
  }
  await sleep(1500);
  const s = snapshot(d);
  console.log('nodes', Object.keys(s.nodes).length, 'edges', s.edges,
    'labels', s.labels.length, 'W', s.width, 'H', s.height);
  console.log('label names', s.labels.map(l=>l.name).join(' | '));
  const y = n => s.nodes[n] && s.nodes[n].y;
  check('hub rendered', !!s.nodes['Roma Termini']);
  check('north up: Milano above Roma', y('Milano Centrale') < y('Roma Termini'),
    'milano='+y('Milano Centrale')+' roma='+y('Roma Termini'));
  check('north up: Firenze above Roma, below Milano-ish',
    y('Firenze S.M.N.') < y('Roma Termini') && y('Firenze S.M.N.') > y('Milano Centrale') - 60,
    'firenze='+y('Firenze S.M.N.'));
  check('south down: Napoli below Roma', y('Napoli Centrale') > y('Roma Termini'),
    'napoli='+y('Napoli Centrale'));
  check('south down: Reggio below Napoli',
    y('Reggio Calabria') > y('Napoli Centrale'));
  check('east/west: Torino west of Roma',
    s.nodes['Torino Porta Nuova'].x < s.nodes['Roma Termini'].x);
  check('east/west: Venezia east of Milano',
    s.nodes['Venezia S.lucia'].x > s.nodes['Milano Centrale'].x);
  // Label collisions at default tier.
  let collisions = 0; const pairs = [];
  for (let i = 0; i < s.labels.length; i++)
    for (let j = i + 1; j < s.labels.length; j++) {
      const a = s.labels[i], b = s.labels[j];
      if (a.l < b.r - 1 && b.l < a.r - 1 && a.t < b.b - 1 && b.t < a.b - 1) {
        collisions++; pairs.push(a.name + ' x ' + b.name);
      }
    }
  check('zero label collisions at default tier', collisions === 0,
    pairs.join('; '));
  check('default labels thinned (<=16)', s.labels.length <= 16,
    'labels='+s.labels.length);
  // Stability across chunk arrivals.
  let moved = [];
  if (early) Object.keys(early.nodes).forEach(n => {
    if (s.nodes[n] && (Math.abs(s.nodes[n].x-early.nodes[n].x) > 1
        || Math.abs(s.nodes[n].y-early.nodes[n].y) > 1)) moved.push(n);
  });
  check('node positions stable across chunk arrivals',
    !!early && moved.length === 0, 'moved='+moved.join(','));
  summary('roma-graph');
  w.close();
})();
