const {loadPage, check, summary, sleep} = require('./helper');
// Reggio CAL CLE / Villa S.Giovanni / Messina station Map hang
// (live browser, 6 Dec 2026): "Drawing routes" for minutes,
// Messina Europe-wide zoom with no routes, IC 1962 load timeout.
// Fixture mirrors live data shapes: dots for Reggio/Messina/
// Villa carry NO code, board names are ViaggiaTreno abbreviations
// (REGGIO CAL CLE, VILLA S.GIOVANNI), destinations Palermo/
// Roma/Milano/Siracusa across the traghetto, and station-route
// chunks are SLOW (server per-route cap) / return nulls.
const DOTS = [
  {name:'Reggio Calabria Centrale',country:'it',lat:38.10381,lon:15.63594,code:'',imp:2,tier:1},
  {name:'Villa San Giovanni',country:'it',lat:38.2166,lon:15.6344,code:'',imp:5,tier:3},
  {name:'Messina Marittima',country:'it',lat:38.18778,lon:15.56361,code:'',imp:5,tier:3},
  {name:'Messina Centrale',country:'it',lat:38.18489,lon:15.56136,code:'',imp:2,tier:2},
  {name:'Palermo Centrale',country:'it',lat:38.11,lon:13.367,code:'',imp:1,tier:1},
  {name:'Catania Centrale',country:'it',lat:37.507,lon:15.083,code:'',imp:1,tier:1},
  {name:'Siracusa',country:'it',lat:37.06909,lon:15.28074,code:'',imp:2,tier:3},
  {name:'Taormina Giardini',country:'it',lat:37.852,lon:15.283,code:'',imp:3,tier:3},
  {name:'Lamezia Terme Centrale',country:'it',lat:38.926,lon:16.255,code:'',imp:2,tier:2},
  {name:'Paola',country:'it',lat:39.361,lon:16.039,code:'',imp:3,tier:3},
  {name:'Salerno',country:'it',lat:40.682,lon:14.774,code:'',imp:1,tier:1},
  {name:'Napoli Centrale',country:'it',lat:40.852,lon:14.272,code:'S09218',imp:1,tier:1},
  {name:'ROMA Termini',country:'it',lat:41.901,lon:12.501,code:'S08409',imp:1,tier:1},
  {name:'Milano Centrale',country:'it',lat:45.486,lon:9.205,code:'S01700',imp:1,tier:1},
  {name:'Torino Porta Nuova',country:'it',lat:45.062,lon:7.679,code:'',imp:1,tier:1},
  // Coastal hubs seeded 6 Dec 2026 (Nominatim): without them
  // Messina->Palermo / Reggio->Catania chorded the sea and
  // Reggio->Roma detoured via Messina.
  {name:'Milazzo',country:'it',lat:38.19786,lon:15.25812,code:'',imp:3,tier:3},
  {name:'Barcellona Castroreale',country:'it',lat:38.15401,lon:15.19946,code:'',imp:3,tier:3},
  {name:'Patti s Piero Patti',country:'it',lat:38.14698,lon:14.97536,code:'',imp:3,tier:3},
  {name:'Sant Agata di Militello',country:'it',lat:38.07367,lon:14.64091,code:'',imp:3,tier:3},
  {name:'Cefalu',country:'it',lat:38.0328,lon:14.01956,code:'',imp:3,tier:3},
  {name:'Termini Imerese',country:'it',lat:37.97986,lon:13.70412,code:'',imp:3,tier:3},
  {name:'Taormina Giardini',country:'it',lat:37.8454,lon:15.28273,code:'',imp:3,tier:3},
  {name:'Giarre Riposto',country:'it',lat:37.73026,lon:15.19365,code:'',imp:3,tier:3},
  {name:'Acireale',country:'it',lat:37.59571,lon:15.16176,code:'',imp:3,tier:3},
  {name:'Augusta',country:'it',lat:37.24335,lon:15.21859,code:'',imp:3,tier:3},
  {name:'Gioia Tauro',country:'it',lat:38.42351,lon:15.8975,code:'',imp:3,tier:3},
  {name:'Rosarno',country:'it',lat:38.4887,lon:15.9701,code:'',imp:3,tier:3},
  {name:'Vibo Valentia Pizzo',country:'it',lat:38.71467,lon:16.13989,code:'',imp:3,tier:3},
  {name:'Amantea',country:'it',lat:39.13429,lon:16.0684,code:'',imp:3,tier:3},
  {name:'Sapri',country:'it',lat:40.07797,lon:15.62717,code:'',imp:3,tier:3},
  {name:'Ascea',country:'it',lat:40.14,lon:15.17,code:'',imp:4,tier:3},
  {name:'Scalea s Domenica Talao',country:'it',lat:39.8084,lon:15.80131,code:'',imp:5,tier:3},
  {name:'Diamante Buonvicino',country:'it',lat:39.67691,lon:15.82438,code:'',imp:5,tier:3},
  {name:'Maratea',country:'it',lat:39.99503,lon:15.7098,code:'',imp:5,tier:3},
  {name:'Policastro Bussentino',country:'it',lat:40.07651,lon:15.5285,code:'',imp:5,tier:3},
  {name:'Praja Ajeta Tortora',country:'it',lat:39.90081,lon:15.78051,code:'',imp:5,tier:3},
];
const hhmm = ms => { const d = new Date(ms);
  return String(d.getHours()).padStart(2,'0') + ':'
    + String(d.getMinutes()).padStart(2,'0'); };
function service(uid, origin, destination, offsetMins) {
  const ts = Math.floor((Date.now() + offsetMins * 60000) / 1000);
  return {service_id:'IT:S11781:' + uid + ':1796511600000', uid,
    origin, destination, origin_crs:'', destination_crs:'',
    scheduled:hhmm(ts*1000), expected:hhmm(ts*1000),
    scheduled_ts:ts, expected_ts:ts, delay_minutes:0,
    platform:'1', operator:'Trenitalia', country:'it',
    cancelled:false, status:'On time'};
}
const REGGIO_DEPS = [
  service('1962','REGGIO CAL CLE','PALERMO CENTRALE',-20),
  service('724','REGGIO CAL CLE','ROMA TERMINI',15),
  service('1964','REGGIO CAL CLE','SIRACUSA',40),
  service('558','REGGIO CAL CLE','MILANO CENTRALE',70),
  service('1966','REGGIO CAL CLE','PALERMO CENTRALE',110),
  service('726','REGGIO CAL CLE','TORINO P.NUOVA',150),
];
const REGGIO_ARRS = [
  service('1963','PALERMO CENTRALE','REGGIO CAL CLE',10),
  service('723','ROMA TERMINI','REGGIO CAL CLE',-15),
  service('1965','SIRACUSA','REGGIO CAL CLE',55),
  service('557','MILANO CENTRALE','REGGIO CAL CLE',95),
];
const MESSINA_DEPS = [
  service('1962','MESSINA CENTRALE','PALERMO CENTRALE',30),
  service('724','MESSINA CENTRALE','ROMA TERMINI',65),
  service('1964','MESSINA CENTRALE','SIRACUSA',90),
];
const MESSINA_ARRS = [
  service('1963','PALERMO CENTRALE','MESSINA CENTRALE',-30),
  service('723','ROMA TERMINI','MESSINA CENTRALE',35),
];
function makeFetch(calls, chunkDelayMs) {
  return async url => {
    const u = String(url); calls.push(u);
    const json = async v => ({ok:true, status:200,
      json: async () => v, text: async () => JSON.stringify(v)});
    const messina = u.includes('S12301');
    if (u.includes('/api/europe/departures')) { await sleep(20);
      return json({station: messina?'S12301':'S11781',
        station_name: messina?'MESSINA CENTRALE':'REGGIO CAL CLE',
        country:'it', kind:'departure',
        services: messina?MESSINA_DEPS:REGGIO_DEPS}); }
    if (u.includes('/api/europe/arrivals')) { await sleep(40);
      return json({station: messina?'S12301':'S11781',
        station_name: messina?'MESSINA CENTRALE':'REGGIO CAL CLE',
        country:'it', kind:'arrival',
        services: messina?MESSINA_ARRS:REGGIO_ARRS}); }
    if (u.includes('/api/station-routes')) {
      await sleep(chunkDelayMs);
      const ids = decodeURIComponent(
        u.split('ids=')[1].split('&')[0]).split(',');
      const routes = {}; ids.forEach(id => { routes[id] = null; });
      return json({routes});
    }
    if (u.includes('station-dots')) return json({stations:DOTS});
    if (u.includes('/api/status')) return json({ok:true});
    return json({});
  };
}
async function scenario(label, hash, chunkDelayMs, waitMs) {
  const calls = [];
  const t0 = Date.now();
  const dom = loadPage({fetch:makeFetch(calls, chunkDelayMs),
    hash, width:390});
  const w = dom.window, d = w.document;
  let firstMarkersAt = null, ferryAt = null;
  for (let t = 0; t < waitMs; t += 250) {
    await sleep(250);
    const markers = d.querySelectorAll('#trackMap .map-train-marker');
    if (firstMarkersAt == null && markers.length) {
      firstMarkersAt = Date.now() - t0;
    }
    if (ferryAt == null
        && /traghetto \/ ferry/.test(d.body.textContent)) {
      ferryAt = Date.now() - t0;
    }
    if (firstMarkersAt != null && ferryAt != null) break;
  }
  const state = w.eval(`(() => {
    const c = trackMap ? trackMap.getCenter() : null;
    return {zoom: trackMap ? trackMap.getZoom() : null,
      center: c ? [c.lat, c.lng] : null,
      lines: stationLines ? (stationLines.lines||[]).length : -1,
      trains: stationLines ? (stationLines.trains||[]).length : -1,
      hub: stationLines ? stationLines.hub : null};
  })()`);
  const markers = d.querySelectorAll('#trackMap .map-train-marker');
  const status = (d.getElementById('diagramStatus') || {}).textContent;
  // Ferry label must be a real visible element (permanent
  // marker / line label), not just text in a hidden tooltip:
  // live Reggio map showed dashed strait but NO label.
  const ferryLabels = [...d.querySelectorAll(
    '.ferry-label-visible')].map(el => ({
      text: el.textContent,
      display: w.getComputedStyle(el).display,
      visibility: w.getComputedStyle(el).visibility,
      fontSize: w.getComputedStyle(el).fontSize}));
  console.log(label, JSON.stringify({firstMarkersAt, ferryAt,
    markers: markers.length, status, state, ferryLabels,
    chunkCalls: calls.filter(u => u.includes('station-routes')).length}));
  w.close();
  return {firstMarkersAt, ferryAt, markers: markers.length,
    status, state, ferryLabels};
}
(async () => {
  // Slow chunks (4s each, server cap territory): spines +
  // ferry + triangles must appear from the board alone, fast.
  const reggio = await scenario('reggio-map',
    '#pane=track&mode=station&country=it&station=S11781'
    + '&stationName=' + encodeURIComponent('REGGIO CAL CLE')
    + '&view=map', 4000, 6000);
  check('Reggio: triangles from board spines <2.5s despite slow chunks',
    reggio.firstMarkersAt != null && reggio.firstMarkersAt < 2500,
    'firstMarkersAt=' + reggio.firstMarkersAt);
  check('Reggio: traghetto label renders',
    reggio.ferryAt != null && reggio.ferryAt < 2500,
    'ferryAt=' + reggio.ferryAt);
  check('Reggio map: ferry label element visible, readable',
    reggio.ferryLabels.some(l => /traghetto \/ ferry/.test(l.text)
      && l.display !== 'none' && l.visibility !== 'hidden'
      && parseFloat(l.fontSize) >= 12),
    JSON.stringify(reggio.ferryLabels));
  check('Reggio: map fit bounded near hub (zoom>=7, centre near Reggio)',
    reggio.state.zoom >= 7 && reggio.state.center
    && Math.abs(reggio.state.center[0] - 38.10) < 1.2
    && Math.abs(reggio.state.center[1] - 15.64) < 1.6,
    JSON.stringify(reggio.state));
  const messina = await scenario('messina-map',
    '#pane=track&mode=station&country=it&station=S12301'
    + '&stationName=' + encodeURIComponent('MESSINA CENTRALE')
    + '&view=map', 4000, 6000);
  check('Messina: triangles from board spines <2.5s',
    messina.firstMarkersAt != null && messina.firstMarkersAt < 2500,
    'firstMarkersAt=' + messina.firstMarkersAt);
  check('Messina: traghetto label renders',
    messina.ferryAt != null && messina.ferryAt < 2500,
    'ferryAt=' + messina.ferryAt);
  check('Messina: hub fit bounded (not Europe-wide)',
    messina.state.zoom >= 7 && messina.state.center
    && Math.abs(messina.state.center[0] - 38.18) < 1.2
    && Math.abs(messina.state.center[1] - 15.56) < 1.6,
    JSON.stringify(messina.state));
  // Villa S.Giovanni (abbreviated) + an unknown hub: the
  // placeholder must never microtask-loop (page stays alive).
  const villa = await scenario('villa-map',
    '#pane=track&mode=station&country=it&station=S11774'
    + '&stationName=' + encodeURIComponent('VILLA S.GIOVANNI')
    + '&view=map', 4000, 6000);
  check('Villa: triangles + traghetto from board spines <2.5s',
    villa.firstMarkersAt != null && villa.firstMarkersAt < 2500
    && villa.ferryAt != null,
    JSON.stringify(villa));
  const unknown = await scenario('unknown-map',
    '#pane=track&mode=station&country=it&station=S99999'
    + '&stationName=' + encodeURIComponent('NOWHERE CLE')
    + '&view=map', 500, 3000);
  check('unknown hub: no placeholder loop, page alive',
    unknown.state.zoom != null, JSON.stringify(unknown.state));
  // Line view: ferry label element visible there too.
  const reggioLine = await scenario('reggio-line',
    '#pane=track&mode=station&country=it&station=S11781'
    + '&stationName=' + encodeURIComponent('REGGIO CAL CLE')
    + '&view=line', 4000, 6000);
  check('Reggio line: ferry label element visible',
    reggioLine.ferryLabels.some(
      l => /traghetto \/ ferry/.test(l.text)
        && l.display !== 'none' && l.visibility !== 'hidden'),
    JSON.stringify(reggioLine.ferryLabels));
  // No non-ferry segment crosses the strait/Tyrrhenian sea
  // box: Reggio spines/expansions stay coastal, Roma spine
  // must not detour via Messina.
  const dom2 = loadPage({fetch: makeFetch([], 100), hash: '',
    width: 390});
  const w2 = dom2.window;
  w2.eval(`stationDotsData = ${JSON.stringify(DOTS)};`);
  const sea = w2.eval(`(() => {
    const hub = {name:'Reggio Calabria Centrale',
      lat:38.10381, lon:15.63594};
    const ends = {Palermo:[38.11,13.367], Roma:[41.901,12.501],
      Siracusa:[37.06909,15.28074], Milano:[45.486,9.205]};
    // Tyrrhenian/strait sea box west of the Calabria coast,
    // north of Sicily: sampled segment points inside it are
    // sea chords unless the segment is the ferry crossing.
    const inSea = p =>
      // Tyrrhenian west of the Calabria coast.
      (p[0] > 38.3 && p[0] < 39.95 && p[1] > 13.0 && p[1] < 15.3)
      // Strait / sea north of Sicily.
      || (p[0] > 38.24 && p[0] < 38.7
        && p[1] > 13.3 && p[1] < 15.52);
    const bad = [];
    const spines = {};
    for (const [k, v] of Object.entries(ends)) {
      const spine = spineStations('it', hub,
        {name:k, lat:v[0], lon:v[1]}, false);
      spines[k] = spine.map(s => s.name);
      const seqs = [spine.map(s => [s.lat, s.lon])];
      if (k !== 'Milano') {
        seqs.push(expandCorridor([[hub.lat, hub.lon], v]).pts);
      }
      seqs.forEach(pts => {
        for (let i = 1; i < pts.length; i++) {
          const a = pts[i - 1], b = pts[i];
          if (isFerryCrossing(a[0], a[1], b[0], b[1])) continue;
          for (let t = 0.05; t < 1; t += 0.05) {
            const p = [a[0] + (b[0] - a[0]) * t,
                       a[1] + (b[1] - a[1]) * t];
            if (inSea(p)) {
              bad.push(k + ' ' + a + '->' + b);
              break;
            }
          }
        }
      });
    }
    return {bad, spines};
  })()`);
  w2.close();
  check('no non-ferry segment crosses strait/Tyrrhenian box',
    sea.bad.length === 0, sea.bad.join('; '));
  check('Reggio->Roma spine avoids Messina detour',
    !sea.spines.Roma.some(n => /Messina/.test(n)),
    sea.spines.Roma.join('>'));
  check('Reggio->Palermo spine coastal via ferry ports',
    sea.spines.Palermo.some(n => /Villa San Giovanni/.test(n))
    && sea.spines.Palermo.some(n => /Cefalu|Milazzo|Barcellona/.test(n)),
    sea.spines.Palermo.join('>'));
  check('Reggio->Siracusa spine via Taormina coast',
    sea.spines.Siracusa.some(n => /Taormina/.test(n)),
    sea.spines.Siracusa.join('>'));
  summary('harness-reggio');
  process.exit(process.exitCode || 0);
})().catch(e => { console.error(e); process.exitCode = 1; });
