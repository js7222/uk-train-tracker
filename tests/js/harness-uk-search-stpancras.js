// Station search: "St Pancras" must find London St Pancras
// (Intl) (browser verification 00:23-00:28 GMT 13 Dec 2026,
// deployed 0c4da59 — it returned only Italian stations and
// "London St Pancras" was needed to find it).
//
// Root cause: the fan-out merges country batches in arrival
// order with a global cap of 10. ViaggiaTreno's "ST" variant
// floods the list with 21 "St..." prefix matches while
// Huxley's single exact hit ("London St Pancras (Intl)") is
// still in flight, and the cap drops it. The fix re-ranks the
// merged list by match quality on every landing (with a new
// substring tier: "St Pancras" inside "London St Pancras
// (Intl)"), keeping the best 10 across all countries — so a
// slow country's good hit displaces a fast country's flood.
//
// The stub reproduces the live race: Italy resolves at once,
// the UK after 200ms. "St Albans" is the same shape (UK
// "St Albans City" vs the Italian "St..." flood), and
// "Treviso" guards the plain prefix path.
const {loadPage, check, summary, sleep} = require('./helper');
const IT_FLOOD = ['St Veit A.d.glan', 'St.dalmas De T.', 'Stabio',
  'Staggia', 'Stanghella', 'Statte', 'Stazione Alpago',
  'Steinach Tirol', 'Stellata Ficar.', 'Sternatia', 'STIA',
  'Sticciano', 'Stimigliano', 'Strada Casale', 'Stradella',
  'Strambino', 'Strassoldo', 'Stresa', 'Strevi', 'Strigno']
  .map((name, i) => ({stationName: name, stationId: 'S000' + i}));
function fetchStub(url) {
  const u = String(url);
  const json = obj => Promise.resolve({ok: true, status: 200,
    json: async () => JSON.parse(JSON.stringify(obj)),
    text: async () => '{}'});
  const delayed = (obj, ms) => new Promise(resolve =>
    setTimeout(() => resolve(json(obj)), ms));
  if (u.includes('/api/stations?q=')) {
    const q = decodeURIComponent(
      (u.split('/api/stations?q=')[1] || '').split('&')[0])
      .toLowerCase();
    if (q === 'st pancras') {
      return delayed({query: 'St Pancras', stations: [
        {stationName: 'London St Pancras (Intl)',
          crsCode: 'STP'}]}, 200);
    }
    if (q === 'st albans') {
      return delayed({query: 'St Albans', stations: [
        {stationName: 'St Albans City', crsCode: 'SAC'}]}, 200);
    }
    return json({query: q, stations: []});
  }
  if (u.includes('/api/europe/stations?country=it&q=')) {
    const q = decodeURIComponent(
      (u.split('country=it&q=')[1] || '').split('&')[0])
      .toLowerCase();
    if (q === 'treviso') {
      return json({country: 'it', query: 'Treviso', stations: [
        {stationName: 'Treviso Centrale', stationId: 'S02712'},
        {stationName: 'Treviso Porta Santi Quaranta',
          stationId: 'S02713'}]});
    }
    return json({country: 'it', query: q, stations: IT_FLOOD});
  }
  if (u.includes('/api/europe/stations')) {
    return json({country: 'x', query: '', stations: []});
  }
  if (u.includes('/api/station-dots')) return json({stations: []});
  if (u.includes('/api/status')) return json({source: 'darwin'});
  return json({});
}
async function searchFor(w, d, q) {
  const input = d.getElementById('trackSearchInput');
  input.value = q;
  input.dispatchEvent(new w.Event('input', {bubbles: true}));
  await sleep(1400);
  const box = d.getElementById('trackSearchResults');
  return [...box.querySelectorAll('div')]
    .map(el => el.textContent)
    .filter(t => t && !t.startsWith('Looking for')
      && !t.startsWith('Still checking'));
}
(async () => {
  const dom = loadPage({fetch: fetchStub, hash: '#pane=track'});
  const w = dom.window, d = w.document;
  await sleep(300);
  let results = await searchFor(w, d, 'St Pancras');
  check('"St Pancras" finds London St Pancras (Intl)',
    results.some(t => t.includes('London St Pancras (Intl)')),
    results.slice(0, 4).join(' | ') || '(no results)');
  check('"St Pancras" puts it first, not buried under Italy',
    results.length > 0
      && results[0].includes('London St Pancras (Intl)'),
    results.slice(0, 3).join(' | ') || '(no results)');
  check('"St Pancras" does not flood with Italian St... only',
    results.some(t => t.includes('London St Pancras (Intl)'))
      && results.filter(t => /\(Italy\)/.test(t)).length < 10,
    results.length + ' results');
  results = await searchFor(w, d, 'St Albans');
  check('"St Albans" finds St Albans City',
    results.some(t => t.includes('St Albans City')),
    results.slice(0, 4).join(' | ') || '(no results)');
  check('"St Albans" puts it first',
    results.length > 0 && results[0].includes('St Albans City'),
    results.slice(0, 3).join(' | ') || '(no results)');
  results = await searchFor(w, d, 'Treviso');
  check('"Treviso" prefix search still finds Treviso Centrale',
    results.some(t => t.includes('Treviso Centrale')),
    results.slice(0, 4).join(' | ') || '(no results)');
  summary('search-stpancras');
  w.close();
})();
