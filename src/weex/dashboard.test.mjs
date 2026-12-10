import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { createWeexDashboard, weexOrders } from './dashboard.mjs';

const events = [
  {seq:1,at:1000,event:'entry_intent',symbol:'BTCUSDT',side:'long',price:100,quantity:2,signalId:'s',signalAt:990},
  {seq:2,at:1050,event:'entry_timing',toAck:40},
  {seq:3,at:1055,event:'entry_ack',orderId:'o'},
  {seq:4,at:1100,event:'entry_terminal',orderId:'o',filled:2,fillPrice:101},
  {seq:5,at:1110,event:'exit_plan',plannedHoldMs:1000,policy:'Timed market close'},
  {seq:6,at:2110,event:'close_intent',reason:'timed_market_close'},
  {seq:7,at:2200,event:'trade_terminal',orderId:'o',reason:'timed_market_close'},
];
test('WEEX journals preserve verified fills and measured latency in the shared order model',()=>{
  const [order]=weexOrders(events);
  assert.equal(order.side,'buy');assert.equal(order.status,'Closed');assert.equal(order.filled,2);
  assert.equal(order.ackMs,40);assert.equal(order.timeInForce,'market');
  assert.ok(order.timeline.some(r=>r.label==='WEEX acknowledged the order'));
  assert.ok(!JSON.stringify(order.timeline).includes('Bitbase'));
  assert.equal(weexOrders([{...events[0]}, {seq:2,at:1200,event:'trade_terminal',reason:'entry_unreachable'}])[0].fillPrice,undefined);
});

test('shared WEEX dashboard serves identical assets and controls its own runner through guarded APIs',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'weex-dashboard-'));
  const socket=createServer();socket.listen(0,'127.0.0.1');await once(socket,'listening');
  const port=socket.address().port;await new Promise(r=>socket.close(r));
  const state={status:'off',busy:false},calls=[];
  const paper={state:{thresholdBps:100,symbols:['BTCUSDT'],pairs:1,lastTradeAt:Date.now(),lastWeexBookAt:Date.now()},
    async start(){},stop(){},setThreshold(value){this.state.thresholdBps=value}};
  const dashboard=await createWeexDashboard({port,directory,
    adapter:{async attestation(){},async status(){return{availableMargin:50,positions:0,openOrders:0}},async close(){}},
    feedFactory:async()=>({async close(){}}),paperFactory:()=>paper,
    liveFactory:()=>({state,async start(){calls.push('start');state.status='live'},async stop(){calls.push('stop');state.status='off'},async candidate(){}}),
  });
  t.after(async()=>{await dashboard.close();await rm(directory,{recursive:true,force:true})});
  await dashboard.bootWork;await writeFile(join(directory,'live-orders.jsonl'),events.map(r=>JSON.stringify(r)).join('\n')+'\n');
  dashboard.server.listen(port,'127.0.0.1');await once(dashboard.server,'listening');
  const origin='http://127.0.0.1:'+port;
  const post=(action,headers={})=>fetch(origin+'/api/weex-runner',{method:'POST',headers:{Origin:origin,'X-Weex-Action':action,...headers}});
  const html=await(await fetch(origin)).text();
  assert.ok(html.includes('data-trading-venue="WEEX"'));assert.ok(html.includes('id="restartProject"'));
  assert.ok(html.includes('id="filterSymbol"'));assert.ok(html.includes('id="experimentPanel" hidden'));
  for(const [url,file]of [['/style.css','dashboard.css'],['/app.js','dashboard.js']])
    assert.equal(await(await fetch(origin+url)).text(),await readFile(new URL('../dashboard/'+file,import.meta.url),'utf8'));
  assert.equal((await post('start-live',{Origin:'https://other.invalid'})).status,403);
  assert.equal(calls.length,0);
  assert.equal((await post('start-live')).status,200);assert.deepEqual(calls,['start']);
  let runner=await(await fetch(origin+'/api/weex-runner')).json();assert.equal(runner.canStop,true);assert.equal(runner.canSetEntryPriceWeight,false);
  const freshAt=dashboard.state.account.observedAt;
  dashboard.state.account.observedAt=Date.now()-16000;
  runner=await(await fetch(origin+'/api/weex-runner')).json();
  assert.equal(runner.accountHealthy,false);assert.ok(runner.status.includes('new entries paused'));
  assert.equal(runner.canStop,true);
  dashboard.state.account.observedAt=freshAt;
  runner=await(await fetch(origin+'/api/weex-runner')).json();assert.equal(runner.accountHealthy,true);
  assert.equal((await post('set-gap',{'X-LBank-Gap-Bps':'125'})).status,200);assert.equal(paper.state.thresholdBps,125);
  assert.equal((await post('set-gap',{'X-LBank-Gap-Bps':'-1'})).status,400);assert.equal(paper.state.thresholdBps,125);
  assert.equal((await post('set-entry-price-weight')).status,400);
  const snapshot=await(await fetch(origin+'/api/snapshot')).json();
  assert.equal(snapshot.sessions[0].venue,'WEEX');assert.equal(snapshot.sessions[0].marginBalance.usdt,50);
  assert.equal(snapshot.attempts[0].venue,'WEEX');assert.equal(snapshot.attempts[0].flatConfirmed,true);
  assert.equal(snapshot.attempts[0].orderKind,'market');assert.equal(snapshot.attempts[0].httpMs,40);
  assert.equal((await fetch(origin+'/api/price-window/missing')).status,404);
  assert.equal((await post('stop-live')).status,200);assert.equal(state.status,'off');
});
