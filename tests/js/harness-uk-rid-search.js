// UK Darwin RID search: typing "11587640" must find the train,
// not answer "No stations matching" (James, live 12 Dec 2026:
// Bedford -> Brighton, Thameslink, on the Three Bridges board).
// The client used to treat only <=6 digits as a train number,
// and /api/train-search excluded the UK entirely.
const {loadPage, check, summary, sleep} = require('./helper');
const calls = [];
function fetchStub(url) {
  const u = String(url);
  calls.push(u);
  const json = obj => Promise.resolve({ok: true, status: 200,
    json: async () => JSON.parse(JSON.stringify(obj)),
    text: async () => '{}'});
  if (u.includes('/api/train-search')) {
    if (u.includes('country=uk')) return json({country: 'uk', trains: [{
      service_id: '11587640THBDGS__', uid: '11587640',
      country: 'uk', operator: 'Thameslink', origin: 'Bedford',
      destination: 'Brighton', scheduled: '17:42',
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
  const box = d.getElementById('trackSearchResults');
  // A UK station is on screen (Three Bridges): the UK call must
  // carry it as a lookup hint so a cold server can resolve the RID.
  w.eval("trackSelected={kind:'station',key:'TBD',"
    + "name:'Three Bridges',country:'uk'}");
  calls.length = 0;
  input.value = '11587640';
  input.dispatchEvent(new w.Event('input', {bubbles: true}));
  await sleep(900);
  check('RID result rendered: Bedford -> Brighton',
    /11587640/.test(box.textContent)
    && /Bedford/.test(box.textContent)
    && /Brighton/.test(box.textContent)
    && /17:42/.test(box.textContent), box.textContent);
  check('UK group shown', /UK \(1\)/.test(box.textContent),
    box.textContent);
  check('no "No stations matching" message',
    !/No stations matching/.test(box.textContent), box.textContent);
  check('UK train-search called with station hint',
    calls.some(u => u.includes('/api/train-search?country=uk')
      && u.includes('q=11587640') && u.includes('station=TBD')),
    calls.join(' | '));
  check('no station search calls for an RID',
    !calls.some(u => u.includes('/api/stations')),
    calls.join(' | '));
  // Clicking the result must track the FULL serviceID, so the
  // route endpoint (which needs the board suffix) can load it.
  const row = box.querySelector('.search-train');
  check('one train row', !!row, box.textContent);
  if (row) {
    calls.length = 0;
    row.dispatchEvent(new w.Event('click', {bubbles: true}));
    await sleep(600);
    check('click loads route for full serviceID',
      calls.some(u => u.includes('/api/route')
        && u.includes('11587640THBDGS__')), calls.join(' | '));
  }
  // Named trains and station names are unaffected.
  calls.length = 0;
  input.value = 'RJ 84';
  input.dispatchEvent(new w.Event('input', {bubbles: true}));
  await sleep(900);
  check('RJ 84: no UK hint, no station search',
    calls.every(u => u.includes('/api/train-search'))
    && !calls.some(u => u.includes('station=TBD')),
    calls.join(' | '));
  summary('harness-uk-rid-search');
  w.close();
})();
