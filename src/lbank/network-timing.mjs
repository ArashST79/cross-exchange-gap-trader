// Only timing metadata is retained: no headers, tokens, query parameters or bodies.
function parsePreflightMaxAge(headers) {
  const matches = Object.entries(headers).filter(([name]) => name.toLowerCase() === 'access-control-max-age');
  if (!matches.length) return { status: 'absent', seconds: null };
  const value = matches[0][1];
  if (matches.length === 1 && typeof value === 'string' && /^[ \t]*[0-9]+[ \t]*$/.test(value)) {
    const seconds = Number(value);
    if (Number.isSafeInteger(seconds)) return { status: 'valid', seconds };
  }
  return { status: 'invalid', seconds: null };
}

export class NetworkTiming {
 constructor(){this.active=new Map();this.finished=[];}
 attach(c){
  c.on('Network.requestWillBeSent',p=>{
   let u;try{u=new URL(p.request.url);}catch{return;}
   if(u.hostname!=='uuapi.rerrkvifj.com')return;
   if(this.active.size>=512)this.active.delete(this.active.keys().next().value);
   this.active.set(p.requestId,{path:u.pathname,method:p.request.method,start:p.timestamp,wall_time_ms:p.wallTime*1000,type:p.type,redirect:!!p.redirectResponse,
    requestId:p.requestId,preflightFor:p.initiator?.type==='preflight'?p.initiator.requestId:null});
  });
  c.on('Network.responseReceived',p=>{
   const r=this.active.get(p.requestId);if(!r)return;
   if(r.method==='OPTIONS' && r.preflightFor && p.response.headers) {
    r.preflightMaxAge=parsePreflightMaxAge(p.response.headers);
   }
   const t=p.response.timing;
   const phase=(a,b)=>t && t[a]>=0 && t[b]>=t[a] ? t[b]-t[a] : null;
   r.phases={dns_ms:phase('dnsStart','dnsEnd'),connect_including_tls_ms:phase('connectStart','connectEnd'),tls_ms:phase('sslStart','sslEnd'),send_ms:phase('sendStart','sendEnd'),send_end_to_first_headers_ms:phase('sendEnd','receiveHeadersStart'),request_event_to_send_ms:t && t.sendStart>=0 ? (t.requestTime-r.start)*1000+t.sendStart : null};
   Object.assign(r,{status:p.response.status,protocol:p.response.protocol,connection_reused:p.response.connectionReused,connection_id:p.response.connectionId,from_service_worker:p.response.fromServiceWorker,timing:p.response.timing||null,headers_after_ms:(p.timestamp-r.start)*1000});
  });
  const done=(p,failed)=>{const r=this.active.get(p.requestId);if(!r)return;this.active.delete(p.requestId);this.finished.push({...r,total_ms:(p.timestamp-r.start)*1000,failed});if(this.finished.length>512)this.finished.shift();};
  c.on('Network.loadingFinished',p=>done(p,false));c.on('Network.loadingFailed',p=>done(p,true));
 }
 drain(){const rows=this.finished;this.finished=[];return rows;}
 take(path,method,since){
  const index=this.finished.findLastIndex(row=>row.path===path&&row.method===method&&
    (!Number.isFinite(since)||row.wall_time_ms>=since-5));
  if(index<0)return null;
  const {requestId,preflightFor,...request}=this.finished.splice(index,1)[0];
  const matchesPreflight=row=>row.preflightFor===requestId&&row.method==='OPTIONS'&&row.path===request.path;
  const preflightIndex=this.finished.findLastIndex(matchesPreflight);
  const preflight=preflightIndex<0 ? [...this.active.values()].find(matchesPreflight) : this.finished.splice(preflightIndex,1)[0];
  // No matching OPTIONS event only means this trace did not observe one.
  return {...request,preflight_ms:preflight?.total_ms??null,
    preflight_max_age_status:preflight ? preflight.preflightMaxAge?.status ?? 'response_unavailable' : 'no_match',
    preflight_max_age_seconds:preflight?.preflightMaxAge?.seconds??null};
 }
}
