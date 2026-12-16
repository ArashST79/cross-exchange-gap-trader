import {listen,message} from './action-messages.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
test('only bounded message fields survive',()=>{
 assert.equal(message({data:{errorMsg:'سفارش رد شد'}}),'سفارش رد شد');
 assert.equal(message({error:{message:'invalid limit'}}),'invalid limit');
 assert.equal(message({data:{token:'private'}}),null);
 assert.equal(message({msg:'a@b.com 123456'}),'[redacted] [redacted]');
 assert.equal(message({message:'session token xyz'}),'[Sensitive message withheld]');
});
test('only reads selected responses, keeps matching codes and messages',async()=>{
 const events={},out=[];
 listen({on:(e,f)=>events[e]=f,send:async (method,{requestId})=>{
 assert.equal(method,'Network.getResponseBody');
 return {body:JSON.stringify({code:36,msg:'Test rejection '+requestId,private:'omit'})}
 }},r=>out.push(r));
 for(const id of [1,2,3]){
 events['Network.requestWillBeSent']({requestId:id,wallTime:2,request:{method:'POST',url:'https://uuapi.rerrkvifj.com/'+(id===3?'login':'cfd/cff/v1/SendOrderInsert'),postData:'{"InstrumentID":"ABCUSDT"}'}});
 }
 for(const requestId of [3,2,1])await events['Network.loadingFinished']({requestId});
 assert.deepEqual(out.map(x=>x.text),['Test rejection 2','Test rejection 1']);
 assert.equal(out[0].symbol,'ABCUSDT');assert.ok(!JSON.stringify(out).includes('omit'));
});
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
test('dashboard joins a unique reply only within the matching request interval',()=>{
 const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'dashboard-test-'));
 try{
  const dir=path.join(cwd,'journals/lbank-cycle');
  fs.mkdirSync(dir,{recursive:true});
  const write=(file,rows)=>fs.writeFileSync(path.join(dir,file),rows.map(r=>JSON.stringify(r)).join('\n'));
  const order=(id,t)=>['order_intent','order_send_attempt','order_send_returned'].map((event,i)=>({
    event,clientOrderId:id,at:{wallMs:t+i*100},symbol:'ABCUSDT',phase:'open',code:36,httpStatus:200
  }));
  write('live-multi-orders-test.jsonl',[...order('old',100),...order('now',500),...order('ambiguous',1000)]);
  write('action-messages.jsonl',[610,1110,1120].map(time=>({time,action:'Order',code:36,symbol:'ABCUSDT',read:true,text:'نمونه'})));
  const r=JSON.parse(execFileSync(process.execPath,[path.join(import.meta.dirname,'read-dashboard.mjs')],{cwd}));
  assert.deepEqual(r.orders.map(o=>o.message),[null,'نمونه',null]);
  assert.equal(r.rejected,3);
 }finally{fs.rmSync(cwd,{recursive:true,force:true})}
});
