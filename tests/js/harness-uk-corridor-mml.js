// Corby -> St Pancras (James, 18:42 GMT 12 Dec 2026): the
// tracked route drew a triangle — a straight Luton->St Pancras
// chord plus a second line Luton -> St Albans -> Watford
// Junction -> St Pancras. The real Midland Main Line is
// Luton -> Harpenden -> St Albans City -> Elstree &
// Borehamwood -> Hendon -> Cricklewood -> West Hampstead ->
// St Pancras; it NEVER calls at Watford Junction (West Coast
// Main Line). Same class as the Watford bug: the long non-stop
// Luton->St Pancras leg had no MML dots between St Albans and
// St Pancras, so the corridor picked Watford. With the MML
// stations seeded, the leg must bend through them and stay
// clear of Watford; and two trains at the same spot near Luton
// must be separated (see separateFromPlacedMarkers).
// Fixtures: live dots captured 12 Dec 2026 (no MML stations
// between St Albans and St Pancras except West Hampstead).
const fs = require('fs');
const path = require('path');
const {loadPage, check, summary, sleep} = require('./helper');
const FX = path.join(__dirname, '..', 'fixtures');
const load = f => JSON.parse(fs.readFileSync(path.join(FX, f), 'utf8'));

const DOTS = load('station-dots-live-2026-12-12.json');
// Midland Main Line stations missing from the live dots
// (Elstree & Borehamwood: Wikipedia 51.6531, -0.2802;
// Hendon + Cricklewood: Nominatim railway results, 12 Dec
// 2026 — same source as the other seeds in src/geo.py).
// West Hampstead Thameslink was already seeded.
const MML = [
  {name: 'Elstree Borehamwood', country: 'uk', lat: 51.6531,
   lon: -0.2802, code: 'ELS', tier: 2, imp: 3},
  {name: 'Hendon', country: 'uk', lat: 51.5802174,
   lon: -0.2388805, code: 'HEN', tier: 2, imp: 3},
  {name: 'Cricklewood', country: 'uk', lat: 51.5586206,
   lon: -0.2123304, code: 'CRI', tier: 2, imp: 3},
];
const DOTS_MML = {stations: DOTS.stations.concat(MML)};

const LUTON_AP = [51.873, -0.396];   // Luton Airport Parkway
const ST_PANCRAS = [51.532, -0.126]; // London St Pancras (Intl)
const WATFORD = [51.66394, -0.39611];
const ELSTREE = [51.6531, -0.2802];
const HENDON = [51.5802174, -0.2388805];
const WEST_HAMPSTEAD = [51.5484242, -0.192322];

function km(a, b) {
  const R = 6371, dLa = (b[0] - a[0]) * Math.PI / 180,
    dLo = (b[1] - a[1]) * Math.PI / 180,
    la1 = a[0] * Math.PI / 180, la2 = b[0] * Math.PI / 180;
  const h = Math.sin(dLa / 2) ** 2
    + Math.cos(la1) * Math.cos(la2) * Math.sin(dLo / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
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
      if (w.corridorHubPoints([51.495, -0.144], [50.828, -0.141])
          .length > 0) return true;
    } catch (e) { /* page still loading */ }
    await sleep(100);
  }
  return false;
}
(async () => {
  // --- Live dots (no MML stations): the old code draws via Watford.
  const dom = loadPage({fetch: fetchStubFor(DOTS), width: 390,
    hash: '#pane=track&mode=station&country=uk&station=TBD'
      + '&stationName=Three+Bridges&view=map'});
  const w = dom.window;
  check('dots loaded (control leg expands)',
    await waitForDots(w), 'corridorHubPoints stayed empty');
  const oldLeg = w.expandCorridor([LUTON_AP, ST_PANCRAS]).pts;
  check('MML live dots: Luton->St Pancras leg stays clear of Watford',
    polyDistKm(WATFORD, oldLeg) > 2,
    'min distance ' + polyDistKm(WATFORD, oldLeg).toFixed(2) + ' km');
  dom.window.close();

  // --- With the MML stations seeded: the leg must bend through
  // the real Midland Main Line and stay clear of Watford.
  const dom2 = loadPage({fetch: fetchStubFor(DOTS_MML), width: 390,
    hash: '#pane=track&mode=station&country=uk&station=TBD'
      + '&stationName=Three+Bridges&view=map'});
  const w2 = dom2.window;
  check('dots+MML loaded (control leg expands)',
    await waitForDots(w2), 'corridorHubPoints stayed empty');
  const leg = w2.expandCorridor([LUTON_AP, ST_PANCRAS]).pts;
  check('MML seeded: leg stays clear of Watford Junction',
    polyDistKm(WATFORD, leg) > 2,
    'min distance ' + polyDistKm(WATFORD, leg).toFixed(2) + ' km');
  check('MML seeded: leg bends through Elstree & Borehamwood',
    polyDistKm(ELSTREE, leg) < 2,
    'min distance ' + polyDistKm(ELSTREE, leg).toFixed(2) + ' km');
  check('MML seeded: leg bends through Hendon',
    polyDistKm(HENDON, leg) < 2,
    'min distance ' + polyDistKm(HENDON, leg).toFixed(2) + ' km');
  check('MML seeded: leg bends through West Hampstead',
    polyDistKm(WEST_HAMPSTEAD, leg) < 2,
    'min distance ' + polyDistKm(WEST_HAMPSTEAD, leg).toFixed(2)
      + ' km');
  // One line, not a triangle: the expanded leg must be a single
  // chain (no second chord alongside it). The expansion returns
  // one polyline; assert it has no long segment cutting the
  // chord while skipping the MML intermediates.
  const chordCut = leg.some((p, i) => i > 0
    && km(leg[i - 1], p) > 15
    && polyDistKm(ELSTREE, [leg[i - 1], p]) > 2
    && polyDistKm(HENDON, [leg[i - 1], p]) > 2);
  check('MML seeded: no long chord segment skipping the MML stops',
    !chordCut, 'chord in drawn pts: ' + JSON.stringify(leg));
  dom2.window.close();
  summary('harness-uk-corridor-mml');
})();
