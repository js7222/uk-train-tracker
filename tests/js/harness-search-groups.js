// Train search grouped by country with filter chips (James,
// 6 Dec 2026: "1588" flooded with Austria/Belgium, Italian
// train buried). Italian 1588 blank row must surface enriched
// under Italy; per-country cap + show more; chip filters.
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
      service_id: 'IT:S11781:1588:1796511600000', uid: '1588',
      country: 'it', operator: 'Trenitalia', origin: '',
      destination: '', scheduled: '',
      delay_minutes: null, cancelled: false}]});
    if (u.includes('country=at')) {
      const trains = [{
        service_id: 'AT:1588:20261206:8300337:0839', uid: 'IC 1588',
        country: 'it', operator: 'ÖBB',
        origin: 'Reggio di Calabria Centrale',
        destination: 'Milano Centrale', scheduled: '08:39',
        delay_minutes: null, cancelled: false}];
      for (let i = 0; i < 7; i++) trains.push({
        service_id: 'AT:1588:20261206:810300' + i + ':1' + i + '00',
        uid: 'RJ 1588', country: 'at', operator: 'ÖBB',
        origin: 'Wien Hbf ' + i, destination: 'Salzburg Hbf',
        scheduled: '1' + i + ':00',
        delay_minutes: null, cancelled: false});
      return json({country: 'at', trains});
    }
    if (u.includes('country=be')) return json({country: 'be', trains: [{
      service_id: 'BE.NMBS.S1588', uid: 'S 1588', country: 'be',
      operator: 'SNCB/NMBS', origin: 'Mechelen',
      destination: 'Ghent-Sint-Pieters', scheduled: '16:36',
      delay_minutes: null, cancelled: false}]});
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
  input.value = '1588';
  input.dispatchEvent(new w.Event('input', {bubbles: true}));
  await sleep(1000);
  const box = d.getElementById('trackSearchResults');
  const heads = [...box.querySelectorAll('.search-group-head')]
    .map(e => e.textContent);
  check('country group headings with counts',
    heads.some(h => /^Italy \(1\)/.test(h))
    && heads.some(h => /^Austria \(7\)/.test(h))
    && heads.some(h => /^Belgium \(1\)/.test(h)), heads.join(' | '));
  const italyRows = box.querySelectorAll(
    '.search-train[data-country="it"]');
  check('Italian 1588 single enriched row under Italy',
    italyRows.length === 1
    && /Reggio di Calabria Centrale → Milano Centrale/
      .test(italyRows[0].textContent)
    && /08:39/.test(italyRows[0].textContent),
    box.textContent);
  check('Austria capped at 5 with show-more',
    box.querySelectorAll('.search-train[data-country="at"]').length === 5
    && !!box.querySelector('.search-more[data-country="at"]'),
    box.textContent);
  check('Belgium S1588 separate group',
    /Mechelen → Ghent-Sint-Pieters/.test(box.textContent),
    box.textContent);
  const chips = [...box.querySelectorAll('.search-chip')]
    .map(e => e.textContent);
  check('filter chips All + countries',
    chips[0].startsWith('All (9)')
    && chips.some(c => c.startsWith('Italy (1)'))
    && chips.some(c => c.startsWith('Austria (7)')),
    chips.join(' | '));
  // Show more expands Austria only.
  box.querySelector('.search-more[data-country="at"]').click();
  await sleep(100);
  check('show more expands Austria to 7',
    box.querySelectorAll('.search-train[data-country="at"]').length === 7,
    box.textContent);
  // Italy chip filters instantly, no new network calls.
  calls.length = 0;
  [...box.querySelectorAll('.search-chip')]
    .find(e => e.dataset.country === 'it').click();
  await sleep(100);
  check('Italy chip shows only Italy, no fetch',
    box.querySelectorAll('.search-train').length === 1
    && box.querySelector('.search-train').dataset.country === 'it'
    && calls.length === 0,
    box.textContent + ' :: ' + calls.join(' | '));
  // All chip restores groups (expanded state kept).
  [...box.querySelectorAll('.search-chip')]
    .find(e => e.dataset.country === 'all').click();
  await sleep(100);
  check('All chip restores groups',
    box.querySelectorAll('.search-group-head').length === 3
    && box.querySelectorAll('.search-train[data-country="at"]').length === 7,
    box.textContent);
  summary('harness-search-groups');
  w.close();
})();
