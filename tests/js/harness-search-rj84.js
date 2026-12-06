// RJ 84 search: AT returns the real Railjet Venezia->Munchen;
// IT returns regional 84 Laveno->Milano Cadorna (bare uid '84',
// never mislabelled 'RJ 84' by echoing the query category).
// Category query ranks the exact-category train first: Austria
// group (RJ 84) above Italy group (regional 84).
const {loadPage, check, summary, sleep} = require('./helper');
function fetchStub(url) {
  const u = String(url);
  const json = obj => Promise.resolve({ok: true, status: 200,
    json: async () => JSON.parse(JSON.stringify(obj)),
    text: async () => '{}'});
  if (u.includes('/api/train-search')) {
    if (u.includes('country=it')) return json({country: 'it', trains: [{
      service_id: 'IT:S01301:84:1796511600000', uid: '84',
      country: 'it', operator: 'Trenitalia', origin: 'Laveno',
      destination: 'Milano Cadorna', scheduled: '17:42',
      delay_minutes: 0, cancelled: false}]});
    if (u.includes('country=at')) return json({country: 'at', trains: [{
      service_id: 'AT:84:20261206:8300094:1135', uid: 'RJ 84',
      country: 'at', operator: 'ÖBB', origin: 'Venezia S. Lucia',
      destination: 'München Hbf', scheduled: '11:35',
      delay_minutes: 0, cancelled: false}]});
    return json({country: 'x', trains: []});
  }
  if (u.includes('/api/station-dots')) return json({stations: []});
  if (u.includes('/api/status')) return json({source: 'demo'});
  return json({});
}
(async () => {
  const dom = loadPage({fetch: fetchStub, hash: '#pane=track'});
  const w = dom.window, d = w.document;
  await sleep(300);
  const input = d.getElementById('trackSearchInput');
  input.value = 'RJ 84';
  input.dispatchEvent(new w.Event('input', {bubbles: true}));
  await sleep(1200);
  const box = d.getElementById('trackSearchResults');
  const heads = [...box.querySelectorAll('.search-group-head')]
    .map(el => el.dataset.country);
  check('exact-category group first (Austria before Italy)',
    heads[0] === 'at' && heads[1] === 'it', heads.join(','));
  const rows = [...box.querySelectorAll('.search-train')];
  check('first row is RJ 84 Venezia->Munchen',
    rows.length >= 2 && /RJ 84/.test(rows[0].textContent)
      && /München/.test(rows[0].textContent),
    rows.map(r => r.textContent).join(' | '));
  const itRow = rows.find(r => /Laveno/.test(r.textContent));
  check('Italian regional 84 not mislabelled RJ',
    !!itRow && !/RJ/.test(itRow.textContent)
      && /84/.test(itRow.textContent)
      && /Milano Cadorna/.test(itRow.textContent),
    itRow && itRow.textContent);
  check('regional not enriched with Railjet route',
    !!itRow && !/München|Venezia/.test(itRow.textContent),
    itRow && itRow.textContent);
  summary('harness-search-rj84');
  w.close();
  process.exit(process.exitCode || 0);
})().catch(e => { console.error(e); process.exitCode = 1; });
