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
  console.log(label, JSON.stringify({firstMarkersAt, ferryAt,
    markers: markers.length, status, state,
    chunkCalls: calls.filter(u => u.includes('station-routes')).length}));
  w.close();
  return {firstMarkersAt, ferryAt, markers: markers.length,
    status, state};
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
  summary('harness-reggio');
  process.exit(process.exitCode || 0);
})().catch(e => { console.error(e); process.exitCode = 1; });
