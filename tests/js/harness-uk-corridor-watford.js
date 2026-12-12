// Corridor routing must follow the train's own calling points
// (James, 12 Dec 2026): the 16:25 Horsham -> Peterborough
// Thameslink (11612544) does NOT call at Watford Junction or
// St Albans City, but the map drew its dark-blue line from
// London up through both. The live route payload has every
// calling point mapped (St Pancras -> Finsbury Park ->
// Stevenage), so the detour is corridor expansion picking
// Midland Main Line hubs for the East Coast leg.
//
// Two live cases, both from real data (fixtures are the
// live-captured payloads of 12 Dec 2026):
//  (A) Finsbury Park -> Stevenage (38 km leg): with the live
//      dots (no Welwyn Garden City in them), the old code
//      expanded the leg through West Hampstead, Watford
//      Junction, St Albans City and Harpenden — a 57 km detour
//      for a 38 km leg. The drawn line must never come within
//      2 km of Watford Junction or St Albans City, and must
//      stay within 5 km of the chord (a straight chord is the
//      honest fallback when no on-line hub exists).
//  (B) Paddington -> Bristol Temple Meads: the old code routed
//      via Earlsfield, Epsom, Woking, Guildford, Haslemere,
//      Salisbury and Bath — the Waterloo->Bristol line via
//      Salisbury, not the Great Western line via Reading and
//      Swindon (1.41x the direct distance). The drawn line must
//      stay clear of Salisbury and pass near Reading.
// Guards: the coastal bends that legitimately need corridor
// hubs must survive (Trieste -> Venezia via Monfalcone,
// Roma -> Ancona via Foligno), and with Welwyn Garden City
// added to the dots the Finsbury Park -> Stevenage leg must
// bend through it (the real East Coast line).
const fs = require('fs');
const path = require('path');
const {loadPage, check, summary, sleep} = require('./helper');
const FX = path.join(__dirname, '..', 'fixtures');
const load = f => JSON.parse(fs.readFileSync(path.join(FX, f), 'utf8'));

const DOTS = load('station-dots-live-2026-12-12.json');
const PBO = load('darwin-11612544-hrh-pbo.json');
// East Coast Main Line stations missing from the live dots
// (Nominatim railway results, 12 Dec 2026 — same source as the
// other seeds in src/geo.py; CRS codes WGC/HAT/PBR/KBW).
const ECML = [
  {name: 'Welwyn Garden City', country: 'uk', lat: 51.8008507,
   lon: -0.2038429, code: 'WGC', tier: 2, imp: 3},
  {name: 'Hatfield', country: 'uk', lat: 51.7634718,
   lon: -0.2154014, code: 'HAT', tier: 2, imp: 3},
  {name: 'Potters Bar', country: 'uk', lat: 51.6972865,
   lon: -0.1920968, code: 'PBR', tier: 2, imp: 3},
  {name: 'Knebworth', country: 'uk', lat: 51.8668996,
   lon: -0.1880670, code: 'KBW', tier: 2, imp: 3},
];
const DOTS_ECML = {stations: DOTS.stations.concat(ECML)};

const WATFORD = [51.66394, -0.39611];
const ST_ALBANS = [51.7506, -0.32681];
const SALISBURY = [51.074, -1.793];
const READING = [51.459, -0.978];

function km(a, b) {
  const R = 6371, dLa = (b[0] - a[0]) * Math.PI / 180,
    dLo = (b[1] - a[1]) * Math.PI / 180,
    la1 = a[0] * Math.PI / 180, la2 = b[0] * Math.PI / 180;
  const h = Math.sin(dLa / 2) ** 2
    + Math.cos(la1) * Math.cos(la2) * Math.sin(dLo / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
// Distance from a point to a polyline (km), equirectangular.
function polyDistKm(p, pts) {
  const kx = Math.cos(p[0] * Math.PI / 180) * 111.32;
  const px = p[1] * kx, py = p[0] * 111.32;
  let best = Infinity;
  for (let i = 1; i < pts.length; i++) {
    const ax = pts[i - 1][1] * kx, ay = pts[i - 1][0] * 111.32,
      bx = pts[i][1] * kx, by = pts[i][0] * 111.32;
    const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
    let t = len2 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    best = Math.min(best,
      Math.hypot(px - (ax + t * dx), py - (ay + t * dy)));
  }
  return best;
}
// Max deviation of a polyline from the chord between its ends.
function maxChordDevKm(pts) {
  if (pts.length < 2) return 0;
  const a = pts[0], b = pts[pts.length - 1];
  let worst = 0;
  pts.forEach(p => {
    const kx = Math.cos(p[0] * Math.PI / 180) * 111.32;
    const px = p[1] * kx, py = p[0] * 111.32,
      ax = a[1] * kx, ay = a[0] * 111.32,
      bx = b[1] * kx, by = b[0] * 111.32;
    const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
    let t = len2 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    worst = Math.max(worst,
      Math.hypot(px - (ax + t * dx), py - (ay + t * dy)));
  });
  return worst;
}

function fetchStubFor(dotsPayload) {
  return url => {
    const u = String(url);
    const json = v => Promise.resolve({ok: true, status: 200,
      json: async () => JSON.parse(JSON.stringify(v)),
      text: async () => JSON.stringify(v)});
    if (u.includes('/api/network')) {
      return json({hubs: [], routes: [], zoom: 6, partial: false,
        trains: []});
    }
    if (u.includes('/api/departures') || u.includes('/api/arrivals')) {
      return json({station: 'TBD', station_name: 'Three Bridges',
        country: 'uk', services: []});
    }
    if (u.includes('/api/station-dots')) return json(dotsPayload);
    if (u.includes('/api/status')) return json({source: 'darwin'});
    if (u.includes('/api/watchlist')) return json({trains: []});
    return json({});
  };
}
async function waitForDots(w, timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < (timeoutMs || 20000)) {
    try {
      // Control leg that expands on any code version (Victoria
      // -> Brighton bends through Clapham/East Croydon/Gatwick):
      // a non-empty result proves the dots dataset is loaded.
      if (w.corridorHubPoints([51.495, -0.144], [50.828, -0.141])
          .length > 0) return true;
    } catch (e) { /* page still loading */ }
    await sleep(100);
  }
  return false;
}
// Calling points of the real 11612544 Horsham -> Peterborough
// (live payload, 12 Dec 2026): every stop mapped.
function stationOf(name) {
  const s = (PBO.stations || []).find(x => x.name === name);
  if (!s || s.lat == null) throw new Error('no coords for ' + name);
  return [s.lat, s.lon];
}

(async () => {
  // --- Case A + B: live dots as captured (no ECML stations) ---
  const dom = loadPage({fetch: fetchStubFor(DOTS), width: 390,
    hash: '#pane=track&mode=station&country=uk&station=TBD'
      + '&stationName=Three+Bridges&view=map'});
  const w = dom.window;
  check('dots loaded (control leg expands)',
    await waitForDots(w), 'corridorHubPoints stayed empty');

  const STP = stationOf('London St Pancras (Intl)');
  const FPK = stationOf('Finsbury Park');
  const SVG = stationOf('Stevenage');
  const HIT = stationOf('Hitchin');
  const expanded = w.expandCorridor([STP, FPK, SVG, HIT]).pts;
  check('Watford: drawn line stays clear of Watford Junction',
    polyDistKm(WATFORD, expanded) > 2,
    'min distance ' + polyDistKm(WATFORD, expanded).toFixed(2) + ' km');
  check('Watford: drawn line stays clear of St Albans City',
    polyDistKm(ST_ALBANS, expanded) > 2,
    'min distance ' + polyDistKm(ST_ALBANS, expanded).toFixed(2) + ' km');
  check('Watford: Finsbury Park (a calling point) is on the line',
    polyDistKm(FPK, expanded) < 0.5,
    'distance ' + polyDistKm(FPK, expanded).toFixed(2) + ' km');
  // The Finsbury Park -> Stevenage leg specifically: with no
  // on-line hub in the dots, the honest drawing is the chord.
  const legPts = w.expandCorridor([FPK, SVG]).pts;
  check('Watford: Finsbury Park->Stevenage leg stays near its chord',
    maxChordDevKm(legPts) < 5,
    'max deviation ' + maxChordDevKm(legPts).toFixed(1) + ' km');

  // --- Case B: Paddington -> Bristol must not go via Salisbury ---
  const padBristol = w.expandCorridor(
    [[51.516, -0.176], [51.449, -2.581]]).pts;
  check('Paddington->Bristol stays clear of Salisbury',
    polyDistKm(SALISBURY, padBristol) > 2,
    'min distance ' + polyDistKm(SALISBURY, padBristol).toFixed(2) + ' km');
  check('Paddington->Bristol passes near Reading (correct line)',
    polyDistKm(READING, padBristol) < 10,
    'min distance ' + polyDistKm(READING, padBristol).toFixed(2) + ' km');

  // --- Guards: genuine coastal bends must survive ---
  const trieste = w.expandCorridor([[45.657, 13.777], [45.441, 12.320]]).pts;
  check('Trieste->Venezia still bends via Monfalcone',
    polyDistKm([45.807, 13.543], trieste) < 5,
    'min distance ' + polyDistKm([45.807, 13.543], trieste).toFixed(2) + ' km');
  const romaAncona = w.expandCorridor([[41.901, 12.500], [43.604, 13.511]]).pts;
  check('Roma->Ancona still bends via Foligno',
    polyDistKm([42.955, 12.703], romaAncona) < 5,
    'min distance ' + polyDistKm([42.955, 12.703], romaAncona).toFixed(2) + ' km');
  dom.window.close();

  // --- Case C: with the ECML stations added, the leg bends
  // through Welwyn Garden City (the real East Coast line) ---
  const dom2 = loadPage({fetch: fetchStubFor(DOTS_ECML), width: 390,
    hash: '#pane=track&mode=station&country=uk&station=TBD'
      + '&stationName=Three+Bridges&view=map'});
  const w2 = dom2.window;
  check('dots+ECML loaded (control leg expands)',
    await waitForDots(w2), 'corridorHubPoints stayed empty');
  const leg2 = w2.expandCorridor([FPK, SVG]).pts;
  check('ECML: Finsbury Park->Stevenage bends via Welwyn Garden City',
    polyDistKm([51.8008507, -0.2038429], leg2) < 0.5,
    'min distance '
      + polyDistKm([51.8008507, -0.2038429], leg2).toFixed(2) + ' km');
  check('ECML: still clear of Watford Junction',
    polyDistKm(WATFORD, leg2) > 2,
    'min distance ' + polyDistKm(WATFORD, leg2).toFixed(2) + ' km');
  check('ECML: still clear of St Albans City',
    polyDistKm(ST_ALBANS, leg2) > 2,
    'min distance ' + polyDistKm(ST_ALBANS, leg2).toFixed(2) + ' km');
  dom2.window.close();

  summary('harness-uk-corridor-watford');
})();
