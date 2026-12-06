const {loadPage, check, summary, sleep} = require('./helper');
const nowS = Math.floor(Date.now()/1000);
const hhmm = ts => {const d=new Date(ts*1000);return String(d.getHours()).padStart(2,'0')+':'+String(d.getMinutes()).padStart(2,'0');};
const stop=(n,c,la,lo,ts)=>({name:n,code:c,country:'it',lat:la,lon:lo,mapped:true,scheduled:hhmm(ts),expected:hhmm(ts),scheduled_ts:ts,expected_ts:ts,platform:'1',cancelled:false,passed:ts<nowS,is_next:false});
const route={country:'it',service_id:'IT:S11781:9584:1',uid:'9584',origin:'Reggio',destination:'Torino',operator:'Trenitalia',scheduled:hhmm(nowS-3600),expected:hhmm(nowS-3600),delay_minutes:21,cancelled:false,status:'running',generated_at:new Date(nowS*1000).toISOString(),as_of_ts:nowS,unmapped_stops:5,
 stations:[stop('Roma Termini','S08409',41.901,12.501,nowS+600),stop('Firenze','S06421',43.776,11.248,nowS+7200),stop('Bologna','S05046',44.506,11.343,nowS+9000),stop('Milano Centrale','S01700',45.486,9.205,nowS+14000),stop('Torino Porta Nuova','S00219',45.062,7.679,nowS+18000)],
 polyline:[[41.901,12.501],[43.776,11.248],[44.506,11.343],[45.486,9.205],[45.062,7.679]],
 position:{lat:41.95,lon:12.46,source:'estimated',between:['Roma Termini','Firenze'],at_station:null,progress:0.66},
 next_stop:{name:'Roma Termini',scheduled:hhmm(nowS+600),expected:hhmm(nowS+600)}};
let failRoute=false;
function fetchStub(url){const u=String(url);
 const json=o=>Promise.resolve({ok:true,status:200,json:async()=>JSON.parse(JSON.stringify(o)),text:async()=>'{}'});
 if(u.includes('/api/station-dots'))return json({stations:[{name:'Parma',country:'it',lat:44.807,lon:10.328,code:'',tier:1,imp:2},{name:'Novara',country:'it',lat:45.446,lon:8.621,code:'',tier:3,imp:2},{name:'Modena',country:'it',lat:44.647,lon:10.925,code:'',tier:1,imp:2}]});
 if(u.includes('/api/route')){ if(failRoute) return Promise.reject(Object.assign(new Error('Request timed out'),{name:'AbortError'})); return json(route); }
 if(u.includes('/api/nearby'))return json({tracked:route,others:[],total_others:0});
 if(u.includes('/api/status'))return json({source:'demo'});
 return json({});}
async function waitFor(fn){const t0=Date.now();while(Date.now()-t0<8000){try{if(fn())return 1}catch(e){}await sleep(15)}return -1}
(async()=>{
 const dom=loadPage({fetch:fetchStub,hash:'#pane=track&mode=train&country=it&serviceId='+encodeURIComponent('IT:S11781:9584:1')+'&view=map'});
 const w=dom.window,d=w.document;
 await waitFor(()=>/Torino/.test(d.getElementById('trackInfo').textContent));
 await sleep(500);
 check('legend explains dashed',/dashed = approximate/.test(d.querySelector('.legend').textContent),d.querySelector('.legend').textContent);
 const seg=w.eval("expandCorridor([[44.506,11.343],[44.724,10.655],[45.434,9.239],[45.486,9.205],[45.071,7.666],[45.062,7.679]])");
 console.log('  segments',JSON.stringify(seg.segments.map(s=>s.approximate)),'pts',seg.pts.length);
 check('Bologna-Torino not wholly approximate',seg.segments.some(s=>!s.approximate));
 check('hub points inserted (Parma/Novara corridor)',seg.pts.length>6,seg.pts.length);
 failRoute=true;
 w.eval('loadRoute(false,true)');
 await sleep(600);
 let notice=d.getElementById('trackRefreshError');
 check('single refresh failure amber Updating, no red alarm',!!notice&&/Updating/.test(notice.textContent)&&notice.style.color!=='rgb(204, 0, 0)',notice&&notice.textContent+' '+notice.style.color);
 check('train still on screen',/Torino/.test(d.getElementById('trackInfo').textContent));
 w.eval('loadRoute(false,true)'); await sleep(400);
 w.eval('loadRoute(false,true)'); await sleep(400);
 notice=d.getElementById('trackRefreshError');
 check('repeated failure plain message',!!notice&&/Could not refresh/.test(notice.textContent),notice&&notice.textContent);
 dom.window.close(); summary('harness-refresh');
})().catch(e=>{console.error(e);process.exitCode=1});
