// RJ 84 search with no station selected: direct train lookup only,
// no station search / station board network calls.
const {loadPage, check, summary, sleep} = require('./helper');
const calls = [];
function fetchStub(url) {
  const u = String(url);
  calls.push(u);
  const json = obj => Promise.resolve({ok: true, status: 200,
    json: async () => JSON.parse(JSON.stringify(obj)),
    text: async () => '{}'});
  if (u.includes('/api/train-search')) {
    if (u.includes('country=it')) return json({country: 'it', trains: [{
      service_id: 'IT:S02593:84:1796511600000', uid: '84',
      country: 'it', operator: 'Trenitalia', origin: '',
      destination: '', scheduled: '00:00',
      delay_minutes: null, cancelled: false}]});
    if (u.includes('country=at')) return new Promise(r => setTimeout(() =>
      r({ok: true, status: 200, json: async () => ({country: 'at', trains: [{
      service_id: 'AT:84:20261206:8300094:1135', uid: 'RJ 84',
      country: 'at', operator: 'ÖBB', origin: 'Venezia S. Lucia',
      destination: 'München Hbf', scheduled: '11:35',
      delay_minutes: null, cancelled: false}]}), text: async () => '{}'}), 250));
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
  calls.length = 0;
  const input = d.getElementById('trackSearchInput');
  input.value = 'RJ 84';
  input.dispatchEvent(new w.Event('input', {bubbles: true}));
  await sleep(900);
  const box = d.getElementById('trackSearchResults');
  check('RJ 84 result rendered', /RJ 84/.test(box.textContent)
    && /München/.test(box.textContent), box.textContent);
  check('only train-search calls', calls.length > 0
    && calls.every(u => u.includes('/api/train-search')),
    calls.join(' | '));
  check('no station search/board calls',
    !calls.some(u => /stations|departures|arrivals/.test(u)),
    calls.join(' | '));
  check('RJ 84 enriched in Italy + Austria groups, no blank row',
    (box.textContent.match(/München/g) || []).length === 2
    && !/00:00/.test(box.textContent)
    && /11:35/.test(box.textContent)
    && box.querySelectorAll('.search-train').length === 2
    && /Italy \(1\)/.test(box.textContent)
    && /Austria \(1\)/.test(box.textContent), box.textContent);
  check('no station-checking wording',
    !/Still checking|at .*station|Add a station/i.test(box.textContent),
    box.textContent);
  // Exact semantics both ways (James 12:32): station name =>
  // station search only, never train-search.
  calls.length = 0;
  input.value = 'Milano Centrale';
  input.dispatchEvent(new w.Event('input', {bubbles: true}));
  await sleep(900);
  check('station name: no train-search calls',
    !calls.some(u => u.includes('/api/train-search')), calls.join(' | '));
  check('station name: station search fired',
    calls.some(u => /stations/.test(u)), calls.join(' | '));
  // Train ID with extra station words + a station selected:
  // still train-only, no filtering on station.
  w.eval("trackSelected={kind:'station',key:'S01700',name:'Milano Centrale',country:'it'}");
  calls.length = 0;
  input.value = 'RJ 84 Venezia';
  input.dispatchEvent(new w.Event('input', {bubbles: true}));
  await sleep(900);
  check('RJ 84 Venezia: train result, no station calls',
    /RJ 84/.test(box.textContent)
    && calls.every(u => u.includes('/api/train-search')),
    box.textContent + ' :: ' + calls.join(' | '));
  summary('harness-search-direct');
  w.close();
})();
