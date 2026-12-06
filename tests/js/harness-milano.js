const {loadPage, check, summary, sleep} = require('./helper');
const calls = [];
const HUB = {name:'Milano Centrale', code:'S01700', lat:45.486, lon:9.204};
const dests = ['Torino','Venezia','Bologna','Genova','Bergamo','Como','Varese','Pavia','Cremona','Brescia','Monza','Lecco'];
function route(id, num, dest, i) {
  const ang = i * 0.7;
  const st = [0,1,2,3].map(k => ({
    name: k===0 ? HUB.name : dest + (k===3 ? '' : ' '+k),
    code: k===0 ? HUB.code : 'S02' + (100+i*10+k),
    lat: HUB.lat + Math.sin(ang)*0.25*k, lon: HUB.lon + Math.cos(ang)*0.3*k,
    scheduled: '12:' + (10+k*10), expected: '12:' + (10+k*10),
    delay_minutes: 0, passed: k===0, is_next: k===1, platform: '5'}));
  return {service_id:id, uid:String(num), country:'it', origin:HUB.name,
    destination:dest, operator:'Trenitalia', status:'running',
    delay_minutes:0, stations:st, position:{lat:HUB.lat, lon:HUB.lon, progress:0.1}};
}
const services = dests.flatMap((d,i)=>[0,1].map(j=>({
  service_id:'IT:S01700:'+(9000+i*2+j)+':1796511600000',
  uid:String(9000+i*2+j), destination:d, destination_crs:'S02'+(100+i*10+3),
  origin:HUB.name, scheduled:'12:10', expected:'12:10', delay_minutes:0,
  platform:'5', operator:'Trenitalia', status:'On time'})));
let board = {station:HUB.name, country:'it', services};
async function fetchStub(url) {
  const u = String(url); calls.push(u);
  const json = async v => ({ok:true, status:200, json: async()=>v, text: async()=>JSON.stringify(v)});
  if (u.includes('/api/europe/departures')) { await sleep(100); return json(board); }
  if (u.includes('/api/europe/arrivals')) { await sleep(500); return json(board); }
  if (u.includes('/api/station-routes')) {
    await sleep(600);
    const ids = decodeURIComponent(u.split('ids=')[1].split('&')[0]).split(',');
    const routes = {};
    ids.forEach(id => { const num=+id.split(':')[2]; const i=Math.floor((num-9000)/2);
      routes[id]=route(id,num,dests[i%dests.length],i); });
    return json({routes});
  }
  if (u.includes('/api/status')) return json({ok:true});
  if (u.includes('station-dots') || u.includes('other-stations')) return json({stations:[]});
  return json({});
}
(async () => {
  const dom = loadPage({fetch: fetchStub,
    hash:'#pane=track&mode=station&country=it&station=S01700&stationName=Milano%20Centrale&view=line'});
  const w = dom.window, d = w.document;
  const heights=[], nodes=[];
  for (let t=0;t<40;t++) { await sleep(100);
    const inner=d.getElementById('trackLineInner');
    if (inner) { heights.push(parseFloat(inner.style.height)||0);
      nodes.push(inner.querySelectorAll('.station-graph-node').length); } }
  const chunkCalls = calls.filter(u=>u.includes('/api/station-routes'));
  const chunkKeys = chunkCalls.map(u=>decodeURIComponent(u.split('ids=')[1].split('&')[0]));
  const dupChunks = chunkKeys.length - new Set(chunkKeys).size;
  console.log('chunk calls', chunkCalls.length, 'dup', dupChunks);
  console.log('heights', heights.join(','));
  console.log('nodes', nodes.join(','));
  check('no duplicate graph chunk fetches (compute not restarted)', dupChunks===0, 'dup='+dupChunks);
  const firstH = heights.findIndex(h=>h>0);
  const mono = heights.slice(firstH).every((h,i,a)=>i===0||h>=a[i-1]);
  check('line box height never shrinks/jumps back', mono);
  // Corridor-spine default tier (Mestre mess fix): hub + major
  // endpoints only, not every local stop — dense is zoom-in.
  check('final graph rendered (spine tier)', nodes[nodes.length-1]>=5, 'nodes='+nodes[nodes.length-1]);
  const status = d.getElementById('diagramStatus');
  check('drawing status cleared', !status || !/Drawing/.test(status.textContent), status&&status.textContent);
  // Board refresh with changed signature (half the trains gone,
  // slow chunks): graph must not collapse while recomputing.
  const before = nodes[nodes.length-1];
  board = {station:HUB.name, country:'it', services: services.slice(0,8)};
  w.eval("showStationDetails('it','S01700','Milano Centrale',true)");
  let minDuring = 999;
  for (let t=0;t<25;t++) { await sleep(100);
    const n=d.getElementById('trackLineInner').querySelectorAll('.station-graph-node').length;
    if (n) minDuring=Math.min(minDuring,n); }
  console.log('refresh min nodes', minDuring, 'before', before);
  check('graph does not collapse on board refresh', minDuring >= before-2, 'min='+minDuring);
  summary('milano');
  w.close();
})();
