import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {createSession} from './session.mjs';
import {NetworkTiming} from './network-timing.mjs';
import {CDP} from './cdp.mjs';
process.env.LBANK_WEB_SIGNING_KEY_B64 = Buffer.from('offline-fixture-only').toString('base64');
const {pagePrelude: optimized} = await import('./lbank-lib.mjs');

test('concurrent calls reuse one setup, explicit close allows fresh setup',async()=>{
 let discoveries=0,connections=0;
 const s=createSession({discover:async()=>{discoveries++;return {};},connect:async()=>{connections++;return {connected:true,close(){this.connected=false;}};}});
 await Promise.all(Array.from({length:20},()=>s.run(c=>assert.ok(c.connected))));
 assert.equal(discoveries,1);assert.equal(connections,1);s.close();await s.warm();assert.equal(connections,2);s.close();
});
test('a failed command is not retried',async()=>{
 let calls=0;const s=createSession({discover:async()=>({}),connect:async()=>({connected:true,close(){}})});
 await assert.rejects(s.run(()=>{calls++;throw new Error('ambiguous');}));assert.equal(calls,1);s.close();
});
test('signed request stays inside the configured browser transport',async()=>{
 async function run(prelude){
  let request;const context={TextEncoder,crypto:webcrypto,atob,btoa,performance,navigator:{userAgent:'offline-test'},Date:{now:()=>1700000000000},localStorage:{getItem:k=>k==='persist:root'?JSON.stringify({state:{auth:{token:'FAKE-OFFLINE'}}}):k==='userInfo'?JSON.stringify({openId:'FAKE-UID'}):null},fetch:async(url,opts)=>{request={url,opts};return {status:200,text:async()=>'{"code":200}'};}};
  const value=JSON.parse(await vm.runInNewContext(`(async()=>{${prelude()} return api('/offline-test','POST',{InstrumentID:'BTCUSDT',Price:123,Volume:0.001});})()`,context));return {request,value};
 }
 const b=await run(optimized);
 assert.equal(b.request.opts.headers['ex-token'],'FAKE-OFFLINE');
 assert.equal(typeof b.request.opts.headers['ex-signature'],'string');
 assert.equal(JSON.parse(b.request.opts.body).Price,123);
 assert.ok(b.value.timing.fetch_to_headers_ms>=0);assert.ok(b.value.timing.auth_sign_ms>=0);
});
test('a warm helper imports one non-exportable key and reads the current login and time for every request',async()=>{
 let imports=0, token='fixture-A', now=1700000000000;
 const observed=[];
 const context={TextEncoder,atob,btoa,performance,navigator:{userAgent:'offline-test'},Date:{now:()=>now},
  crypto:{subtle:{
   importKey(...args){imports++;assert.equal(args[3],false);return webcrypto.subtle.importKey(...args);},
   sign:(...args)=>webcrypto.subtle.sign(...args),
  }},
  localStorage:{getItem:key=>key==='persist:root'?JSON.stringify({state:{auth:{token}}}):null},
  fetch:async(url,opts)=>{observed.push(opts.headers);return {status:200,text:async()=>'{}'};},
 };
 const api=await vm.runInNewContext(`(async()=>{${optimized()} await prepareSigningKey(); return api;})()`,context);
 await api('/fixture','POST',{});
 token='fixture-B';now++;
 await api('/fixture','POST',{});
 assert.equal(imports,1);
 assert.deepEqual(observed.map(h=>h['ex-token']),['fixture-A','fixture-B']);
 assert.deepEqual(observed.map(h=>h['ex-timestamp']),['1700000000000','1700000000001']);
 assert.notEqual(observed[0]['ex-signature'],observed[1]['ex-signature']);
});
test('network diagnostics retain timing but strip credentials, query and body',()=>{
 const handlers={};const n=new NetworkTiming();n.attach({on:(k,fn)=>handlers[k]=fn});
 handlers['Network.requestWillBeSent']({requestId:'1',timestamp:1,wallTime:1,type:'Fetch',request:{url:'https://uuapi.rerrkvifj.com/example?secret=HIDDEN',method:'POST',headers:{token:'HIDDEN'},postData:'HIDDEN'}});
 handlers['Network.responseReceived']({requestId:'1',timestamp:1.5,response:{status:200,protocol:'h2',connectionReused:true,timing:{sendEnd:2,receiveHeadersStart:500},headers:{secret:'HIDDEN'}}});
 handlers['Network.loadingFinished']({requestId:'1',timestamp:1.6});const rows=n.drain();assert.equal(rows.length,1);assert.ok(!JSON.stringify(rows).includes('HIDDEN'));assert.equal(rows[0].connection_reused,true);assert.equal(n.drain().length,0);
});
test('CDP registers pending command before synchronous response and rejects on close',async()=>{
 const old=globalThis.WebSocket;
 class FakeWS {constructor(){this.readyState=0;queueMicrotask(()=>{this.readyState=1;this.onopen();});}send(raw){const m=JSON.parse(raw);if(m.method==='test')this.onmessage({data:JSON.stringify({id:m.id,result:{ok:true}})});}close(){this.readyState=3;this.onclose?.();}}
 globalThis.WebSocket=FakeWS;
 try {const c=await new CDP('ws://offline.invalid').connect();assert.deepEqual(await c.send('test'),{ok:true});const p=c.send('waiting');c.close();await assert.rejects(p,/closed/);}finally{globalThis.WebSocket=old;}
});

import {observeUntil} from './poll-observation.mjs';
test('poll begins immediately, subsequent fast reads rate-spaced, errors propagate',async()=>{
 let time=0;const starts=[];const result=await observeUntil({now:()=>time,sleep:async ms=>{time+=ms;},read:async()=>{starts.push(time);time+=10;return starts.length;},accept:n=>n===2});
 assert.deepEqual(starts,[0,250]);assert.equal(result.observed,true);
 await assert.rejects(observeUntil({read:async()=>{throw new Error('unknown');},accept:()=>true}),/unknown/);
});
test('large response JSON remains complete for business decisions',async()=>{
 const body=JSON.stringify({code:200,data:{padding:'x'.repeat(40000)}});
 const context={TextEncoder,crypto:webcrypto,atob,btoa,performance,navigator:{userAgent:'test'},Date,localStorage:{getItem:k=>k==='persist:root'?JSON.stringify({state:{auth:{token:'FAKE'}}}):null},fetch:async()=>({status:200,text:async()=>body})};
 const result=JSON.parse(await vm.runInNewContext(`(async()=>{${optimized()} return api('/offline','POST',{},400);})()`,context));
 assert.equal(JSON.parse(result.body).code,200);assert.equal(result.body.length,body.length);
});
