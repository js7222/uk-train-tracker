const {loadPage, check, summary, sleep} = require('./helper');
// Venezia Mestre 12:58 "this is a mess": default tier must be
// corridor spines only (hub + endpoints + junctions), local
// intermediate stops suppressed until zoom, no zigzag.
const S = (name, code, lat, lon) => ({name, code, lat, lon});
const HUB = S('Venezia Mestre', 'S02589', 45.483, 12.232);
const ROUTES = {
 'Venezia S.lucia': [HUB, S('Venezia S.lucia','S02593',45.441,12.321)],
 'Trieste Centrale': [HUB, S('Venezia Carpenedo','S02590',45.488,12.262),
   S('Quarto d Altino','S02600',45.565,12.368),
   S('San Dona di Piave','S02666',45.638,12.565),
   S('Portogruaro Caorle','S02700',45.775,12.837),
   S('Latisana Lignano','S02710',45.783,13.000),
   S('Cervignano Aquileia','S03300',45.823,13.333),
   S('Monfalcone','S03310',45.805,13.543),
   S('Trieste Centrale','S03317',45.657,13.772)],
 'Milano Centrale': [HUB, S('Venezia Marghera','S02585',45.472,12.214),
   S('Mira Mirano','S02580',45.458,12.103),
   S('Padova','S02610',45.417,11.881),
   S('Vicenza','S02400',45.547,11.535),
   S('Verona Porta Nuova','S02430',45.429,10.982),
   S('Milano Centrale','S01700',45.486,9.204)],
 'Bassano del Grappa': [HUB, S('Mogliano Veneto','S02720',45.558,12.238),
   S('Treviso Centrale','S02712',45.660,12.245),
   S('Castelfranco Veneto','S02450',45.677,11.928),
   S('Bassano del Grappa','S02460',45.764,11.735)],
 'Tarvisio Boscoverde': [HUB, S('Mogliano Veneto','S02720',45.558,12.238),
   S('Treviso Centrale','S02712',45.660,12.245),
   S('Conegliano','S02730',45.888,12.299),
   S('Pordenone','S02701',45.955,12.654),
   S('Udine','S03026',46.057,13.246),
   S('Tarvisio Boscoverde','S03050',46.505,13.611)],
};
const dests = Object.keys(ROUTES);
const services = [], routeById = {};
dests.forEach((dest, di) => {
  for (let j = 0; j < 3; j++) {
    const num = 3400 + di * 10 + j;
    const id = 'IT:S02589:' + num + ':1796511600000';
    services.push({service_id:id, uid:String(num), destination:dest,
      origin:HUB.name, scheduled:'13:0' + j, expected:'13:0' + j,
      delay_minutes:0, platform:'5', operator:'Trenitalia', status:'On time'});
    routeById[id] = {service_id:id, uid:String(num), country:'it',
      origin:HUB.name, destination:dest, operator:'Trenitalia',
      status:'running', delay_minutes:0,
      stations: ROUTES[dest].map((s, k) => ({...s,
        scheduled:'13:0' + k, expected:'13:0' + k, passed:k===0})),
      position:{lat:HUB.lat, lon:HUB.lon, progress:0.1}};
  }
});
const board = {station:HUB.name, station_name:HUB.name, country:'it', services};
async function fetchStub(url) {
  const u = String(url);
  const json = async v => ({ok:true, status:200,
    json: async () => v, text: async () => JSON.stringify(v)});
  if (u.includes('/api/europe/departures')) { await sleep(30); return json(board); }
  if (u.includes('/api/europe/arrivals')) { await sleep(60); return json(board); }
  if (u.includes('/api/station-routes')) {
    await sleep(60);
    const ids = decodeURIComponent(u.split('ids=')[1].split('&')[0]).split(',');
    const routes = {};
    ids.forEach(id => { if (routeById[id]) routes[id] = routeById[id]; });
    return json({routes});
  }
  if (u.includes('station-dots')) return json({stations:[]});
  if (u.includes('/api/status')) return json({ok:true});
  return json({});
}
function nodes(d) {
  const out = {};
  d.getElementById('trackLineInner')
    .querySelectorAll('.station-graph-node').forEach(el => {
      out[el.dataset.name] = {x:parseFloat(el.style.left),
        y:parseFloat(el.style.top)};
    });
  return out;
}
(async () => {
  const dom = loadPage({fetch: fetchStub, width: 390,
    hash:'#pane=track&mode=station&country=it&station=S02589'
      + '&stationName=Venezia+Mestre&view=line'});
  const d = dom.window.document;
  await sleep(2200);
  let n = nodes(d);
  const names = Object.keys(n);
  console.log('default nodes:', names.join(' | '));
  check('spokes endpoints present',
    ['Venezia S.lucia','Trieste Centrale','Milano Centrale',
     'Bassano del Grappa','Tarvisio Boscoverde']
      .every(x => names.includes(x)), names.join(','));
  const locals = ['Venezia Carpenedo','Quarto d Altino','Mira Mirano',
    'Venezia Marghera','Mogliano Veneto','Conegliano','Latisana Lignano'];
  check('local stops suppressed at default',
    !locals.some(x => names.includes(x)),
    locals.filter(x => names.includes(x)).join(','));
  check('node count spine-like <=14', names.length <= 14,
    String(names.length));
  // Geography: Trieste east of hub, Milano west, Tarvisio north.
  check('trieste east, milano west, tarvisio north',
    n['Trieste Centrale'].x > n['Venezia Mestre'].x
    && n['Milano Centrale'].x < n['Venezia Mestre'].x
    && n['Tarvisio Boscoverde'].y < n['Venezia Mestre'].y,
    JSON.stringify(n));
  // Monotonic east corridor: hub < Portogruaro < Trieste x.
  if (n['Portogruaro Caorle']) {
    check('east corridor monotonic x',
      n['Venezia Mestre'].x < n['Portogruaro Caorle'].x
      && n['Portogruaro Caorle'].x < n['Trieste Centrale'].x,
      JSON.stringify(n['Portogruaro Caorle']));
  }
  // Zoom in twice (1.25x each) -> tier up, locals appear.
  d.getElementById('lineZoomInBtn').click(); await sleep(250);
  d.getElementById('lineZoomInBtn').click(); await sleep(250);
  d.getElementById('lineZoomInBtn').click(); await sleep(400);
  n = nodes(d);
  const names2 = Object.keys(n);
  console.log('zoomed nodes:', names2.join(' | '));
  check('zoom reveals more stops', names2.length > names.length,
    names.length + '->' + names2.length);
  summary('harness-mestre');
  process.exit(process.exitCode || 0);
})();
