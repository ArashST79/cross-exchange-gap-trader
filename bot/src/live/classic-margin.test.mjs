import test from 'node:test';
import assert from 'node:assert/strict';
import {readClassicPage, chooseMargin, classicReader, reachedTarget} from './classic-margin.mjs';
import {singleFuturesTab} from '../lbank/lbank-lib.mjs';
import {createPageApi} from '../lbank/page-api.mjs';

const storage = (uid='A',other=uid)=>({getItem:k=>JSON.stringify(k==='userInfo'?{openId:uid,accountMode:1}:{state:{userInfo:{openId:other},auth:{token:'fixture'}}})});
const page=(innerText,s=storage())=>Function('localStorage','document','location','return ('+readClassicPage+')()')(s,{body:{innerText}},{pathname:'/futures/btcusdt'});
const api=(available,realAvailable=available)=>({code:200,status:200,data:{assetBalance:{available,realAvailable,balance:1000}}});
const panel=page('Avail\n\n4.7800 USDT\nOpen Long0 BTC');
const last={balance:4.78,at:0};
test('both panel layouts bridge short outages, including blank lines',()=>{
 assert.equal(chooseMargin(null,panel,last,25000).balance,4.78);
 assert.equal(chooseMargin(null,page('Available balance: 4.7800 USDT'),last,20000).source,'browser_full');
 assert.equal(chooseMargin(null,page('Available margin\n4.78 USDT'),last,20000).balance,4.78);
});
test('fallback refuses stale, ambiguous, wrong-unit and conflicting readings',()=>{
 for(const text of ['Avail\n4.78 BTC\nOpen Long','Margin Balance\n4.78','Available margin: --\nAvail\n4.78 USDT\nOpen Long','Available balance: 5 USDT\nAvail\n4.78 USDT\nOpen Long','Available balance: 4.78 USDT\nAvailable balance: 4.78 USDT'])
  assert.ok(chooseMargin(null,page(text),last,15000).error);
 assert.ok(chooseMargin(null,panel,last,31000).error);
 assert.ok(chooseMargin(null,panel,null,15000).error);
});
test('API overrides stale UI and uses the lower spendable value, never ledger equity',()=>{
 const r=chooseMargin(api('28.13',26),panel);
 assert.equal(r.balance,26);assert.equal(r.discrepancy,true);
 assert.equal(chooseMargin(api(0),panel,last,1000).balance,0);
 for(const bad of [null,'',false,'NaN',-2])assert.ok(chooseMargin(api(bad),panel,last,1000).error);
 assert.ok(chooseMargin({...api(20),code:61005},panel,last,1000).error);
});
test('profile changes during a refresh invalidate the reading',async()=>{
 assert.equal(page('',storage('A','B')),null);
 let calls=0;
 const read=classicReader({request:async()=>api(4.78)},async()=>({...panel,uid:++calls===1?'A':'B'}),'A');
 assert.equal((await read()).error,'account_changed');
});
test('no stale fallback after a trade',async()=>{
 let fail=false;
 const read=classicReader({request:async()=>{if(fail)throw Error('transport_request_timeout');return api(4.78)}},async()=>panel,'A');
 assert.equal((await read()).source,'api');fail=true;
 assert.equal((await read()).source,'browser_avail');
 assert.ok((await read('confirmed_close')).error);
});
test('target is inclusive at exchange precision even on idle and recovery',()=>{
 for(const balance of [14.34,28.1321])assert.ok(reachedTarget(balance,4.78,9.56));
 for(const balance of [14.33999999,null,NaN])assert.ok(!reachedTarget(balance,4.78,9.56));
 assert.ok(!reachedTarget(20,4.78,0));
});
test('tab selection rejects ambiguous profiles and skips unrelated tabs',()=>{
 const tab=url=>({type:'page',url});
 const a=tab('https://www.lbank.info/futures/btcusdt');
 assert.equal(singleFuturesTab([tab('https://www.lbank.com/signup'),a]),a);
 assert.throws(()=>singleFuturesTab([a,a]));
 assert.throws(()=>singleFuturesTab([tab('https://example.org/futures/btcusdt')]));
});
test('mismatched identity blocks dispatch before the page API runs',async()=>{
 const events={};let sent=0;
 const client={on:(k,f)=>events[k]=f,send:async(cmd,p)=>{
  if(cmd==='Runtime.evaluate')return {result:{objectId:'obj'}};
  const fn=Function('localStorage','return ('+p.functionDeclaration+')')(storage('B'));
  return {result:{value:fn.call(()=>++sent,...p.arguments.map(a=>a.value))}};
 }};
 const api=createPageApi(client,'main',()=>true);
 events['Runtime.executionContextCreated']({context:{auxData:{isDefault:true,frameId:'main'},origin:'https://www.lbank.info',uniqueId:'1'}});
 await assert.rejects(api.request('/test','POST',{},'A'),/account_changed/);
 assert.equal(sent,0);
});
