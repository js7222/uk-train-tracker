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
 const dom=loadPage({fetch:fetchStub,hash:'#pane=track&mode=train&country=it&serviceId='+encodeURIComponent('IT:S11781:9584:1')+'&view=line'});
 const w=dom.window,d=w.document;
 await waitFor(()=>/Torino/.test(d.getElementById('trackInfo').textContent));
 await sleep(500);
 const inner=d.getElementById('trackLineInner');
 console.log('train line transform',inner.style.transform,inner.dataset.zoomScale);
 check('train line rendered',inner.querySelectorAll('.line-dot').length>=5);
 const s0=parseFloat(inner.dataset.zoomScale||'1');
 d.getElementById('lineZoomInBtn').click(); await sleep(300);
 check('train line zoom in',parseFloat(inner.dataset.zoomScale)>s0,inner.dataset.zoomScale);
 d.getElementById('lineFitBtn').click(); await sleep(300);
 check('train line fit',parseFloat(inner.dataset.zoomScale)<=1.01,inner.dataset.zoomScale);
 dom.window.close(); summary('train-zoom');
})().catch(e=>{console.error(e);process.exitCode=1});
