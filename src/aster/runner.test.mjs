import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {AsterRunner} from './runner.mjs';import {AsterError} from './client.mjs';
async function fixture(t,{unknown=false,unresolved=false,rejected=false,hedge=false,slowPrepare=false,missingPrice=false,partial=false,unfilled=false,negativeEdge=false}={}){
 const directory=await mkdtemp(join(tmpdir(),'aster-runner-'));let now=10000,position=0;const calls=[],accountReads=[],known=new Map();
 const client={async account(options){accountReads.push(options);return{availableMargin:100,canTrade:true,hedge,positions:position?[{positionAmt:String(position)}]:[],openOrders:[]}},
  async prepare(){if(slowPrepare)now+=600;return{leverage:20,maxNotional:100000,takerFee:0.001}},
  async create(params){calls.push(params);if(rejected)throw new AsterError('Insufficient margin',{code:-2019});
   if(unresolved)throw new AsterError('timeout',{unknown:true});
   const amount=calls.length===1?(unfilled?'0':partial?String(Number(params.quantity)/2):params.quantity):params.quantity;
   const row={status:calls.length===1&&(partial||unfilled)?'EXPIRED':'FILLED',executedQty:amount,avgPrice:missingPrice?undefined:'100',orderId:calls.length};known.set(params.newClientOrderId,row);
   position=params.side==='BUY'?Number(amount):0;
   if(unknown&&calls.length===1)throw new AsterError('timeout',{unknown:true});return row;},
  async order(_,id){if(!known.has(id))throw new AsterError('not found',{code:-2013});return known.get(id)},async cancel(){throw Error('unexpected cancel')}};
 const feeds={markets:new Map([['BTCUSDT',{symbol:'BTCUSDT',filters:[{filterType:'PRICE_FILTER',tickSize:'0.01',minPrice:'0.01',maxPrice:'1000000'},{filterType:'LOT_SIZE',stepSize:'0.001',minQty:'0.001',maxQty:'10000'},{filterType:'MIN_NOTIONAL',notional:'5'}]}]]),quote(){return{mark:{price:100,at:now},aster:{bid:100,ask:100},binance:{bid:negativeEdge?99:101,ask:negativeEdge?99:101}}}};
 const runner=new AsterRunner({client,feeds,directory,user:'test-user',now:()=>now,sleep:async ms=>{now+=ms},random:()=>0.5});
 t.after(async()=>{await runner.stop();await rm(directory,{recursive:true,force:true})});
 return{runner,calls,accountReads,entry:()=>({symbol:'BTCUSDT',side:'buy',at:now,id:'signal-1',thresholdBps:100}),advance:ms=>{now+=ms}};
}
test('confirmed IOC fill closes once with reduce-only after 1–2 seconds and verifies flat',async t=>{
 const f=await fixture(t);await f.runner.start();await f.runner.candidate(f.entry());assert.equal(f.calls.length,2);
 assert.equal(f.calls[0].type,'LIMIT');assert.equal(f.calls[0].timeInForce,'IOC');assert.equal(f.calls[1].type,'MARKET');assert.equal(f.calls[1].reduceOnly,true);assert.equal(f.calls[1].side,'SELL');assert.equal(f.runner.state.lastReason,'timed_market_close');assert.equal(f.runner.state.status,'live');assert.equal(f.accountReads.at(-1).fresh,true);
});
test('hedge mode closes the matching position side without an unsupported reduceOnly flag',async t=>{
 const f=await fixture(t,{hedge:true});await f.runner.start();await f.runner.candidate(f.entry());assert.equal(f.calls[0].positionSide,'LONG');assert.equal(f.calls[1].positionSide,'LONG');assert.equal(f.calls[1].reduceOnly,undefined);
});
test('an unknown entry result is queried by client ID instead of resubmitted',async t=>{
 const f=await fixture(t,{unknown:true});await f.runner.start();await f.runner.candidate(f.entry());assert.equal(f.calls.length,2);assert.equal(f.runner.state.lastReason,'timed_market_close');
});
test('an unresolved submission halts and its journal prevents a blind restart',async t=>{
 const f=await fixture(t,{unresolved:true});await f.runner.start();await f.runner.candidate(f.entry());assert.equal(f.calls.length,1);assert.equal(f.runner.state.status,'halted');
 await f.runner.stop();f.runner.state.status='off';await assert.rejects(f.runner.start(),/Unresolved Aster order/);
});
test('a definitive margin rejection does not automatically send a second market order',async t=>{
 const f=await fixture(t,{rejected:true});await f.runner.start();await f.runner.candidate(f.entry());assert.equal(f.calls.length,1);assert.equal(f.runner.state.status,'live');
});
test('stale account data and a signal that expires during contract setup cannot submit orders',async t=>{
 const f=await fixture(t);await f.runner.start();f.advance(10001);await f.runner.candidate(f.entry());assert.equal(f.calls.length,0);
 const g=await fixture(t,{slowPrepare:true});await g.runner.start();await g.runner.candidate(g.entry());assert.equal(g.calls.length,0);assert.equal(g.runner.state.lastReason,'prepared_waiting_for_fresh_signal');
});

test('a verified filled quantity is closed even if the venue omits its average fill price',async t=>{
 const f=await fixture(t,{missingPrice:true});await f.runner.start();await f.runner.candidate(f.entry());assert.equal(f.calls.length,2);assert.equal(f.runner.state.lastReason,'timed_market_close');
});

test('IOC partial fills close only executed quantity and unfilled IOC never creates an exit',async t=>{
 const f=await fixture(t,{partial:true});await f.runner.start();await f.runner.candidate(f.entry());assert.equal(f.calls.length,2);assert.equal(Number(f.calls[1].quantity),Number(f.calls[0].quantity)/2);assert.equal(f.runner.state.status,'live');
 const g=await fixture(t,{unfilled:true});await g.runner.start();await g.runner.candidate(g.entry());assert.equal(g.calls.length,1);assert.equal(g.runner.state.status,'live');
});

test('entry requests preserve an exit reserve when reported exchange weight is high',async t=>{
 const f=await fixture(t);await f.runner.start();f.runner.client.rate={usedWeight:1800,retryAt:0};await f.runner.candidate(f.entry());assert.equal(f.calls.length,0);assert.equal(f.runner.state.lastReason,'rate_budget_reserved_for_exits');
});

test('IOC entry is skipped when the current retained gap cannot cover both taker fees',async t=>{
 const f=await fixture(t,{negativeEdge:true});await f.runner.start();await f.runner.candidate(f.entry());assert.equal(f.calls.length,0);assert.equal(f.runner.state.lastReason,'entry_edge_below_round_trip_fees');assert.equal(f.runner.state.status,'live');
});
