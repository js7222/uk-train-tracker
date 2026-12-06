const {loadPage, check, summary, sleep} = require('./helper');
const HUB = {name:'Milano Centrale', code:'S01700', lat:45.486, lon:9.204};
const services = [{service_id:'IT:S01700:9000:1796511600000', uid:'9000',
  destination:'Torino', origin:HUB.name, scheduled:'13:10', expected:'13:10',
  delay_minutes:0, platform:'5', operator:'Trenitalia', status:'On time'}];
const board = {station:HUB.name, country:'it', services};
async function fetchStub(url) {
  const u = String(url);
  const json = async v => ({ok:true, status:200, json: async()=>v,
    text: async()=>JSON.stringify(v)});
  if (u.includes('/api/europe/departures')) { await sleep(3000); return json(board); }
  if (u.includes('/api/europe/arrivals')) { await sleep(3000); return json(board); }
  if (u.includes('/api/station-routes')) { await sleep(3000); return json({routes:{}}); }
  if (u.includes('station-dots')) return json({stations:[
    {name:'Milano Centrale', code:'S01700', country:'it', lat:45.486, lon:9.204, imp:1, tier:1},
    {name:'Milano Rogoredo', code:'S01820', country:'it', lat:45.433, lon:9.239, imp:3, tier:2},
    {name:'Monza', code:'S01710', country:'it', lat:45.584, lon:9.274, imp:3, tier:2}]});
  if (u.includes('/api/status')) return json({ok:true});
  return json({});
}
(async () => {
  // Map first render: hub-centred at hub zoom immediately,
  // while boards/graph are still loading (3s stubs).
  let dom = loadPage({fetch: fetchStub,
    hash:'#pane=track&mode=station&country=it&station=S01700&stationName=Milano%20Centrale&view=map'});
  let w = dom.window, d = w.document;
  await sleep(700);
  const centre = w.eval('trackMap ? trackMap.getCenter() : null');
  const zoom = w.eval('trackMap ? trackMap.getZoom() : null');
  console.log('map centre', centre, 'zoom', zoom);
  check('map exists immediately', !!centre);
  check('map centred on Milano hub',
    centre && Math.abs(centre.lat - 45.486) < 0.05
      && Math.abs(centre.lng - 9.204) < 0.05,
    JSON.stringify(centre));
  check('map at hub zoom (>=8), not Europe-wide', zoom >= 8, 'zoom='+zoom);
  check('hub marker/label present',
    /Milano Centrale/.test(d.getElementById('trackMap').textContent));
  w.close();
  // Line first render: skeleton hub + stubs immediately.
  dom = loadPage({fetch: fetchStub,
    hash:'#pane=track&mode=station&country=it&station=S01700&stationName=Milano%20Centrale&view=line'});
  w = dom.window; d = w.document;
  await sleep(700);
  const inner = d.getElementById('trackLineInner');
  console.log('line skeleton', inner.dataset.skeleton,
    'nodes', inner.querySelectorAll('.station-graph-node').length,
    'edges', inner.querySelectorAll('.station-graph-edge').length,
    'text', inner.textContent.slice(0, 80));
  check('line skeleton rendered', inner.dataset.skeleton === 'station');
  check('skeleton hub + corridor stubs',
    inner.querySelectorAll('.station-graph-node').length >= 5
      && inner.querySelectorAll('.station-graph-edge').length >= 5);
  check('skeleton labels hub + drawing',
    /Milano Centrale/.test(inner.textContent)
      && /Drawing routes/.test(inner.textContent));
  summary('placeholder');
  w.close();
})();
