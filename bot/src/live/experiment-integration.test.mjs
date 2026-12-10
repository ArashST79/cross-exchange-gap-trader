import test from 'node:test';
import assert from 'node:assert/strict';
import { Strategy } from '../strategy.mjs';

function fixture({allow=false,age=false}={}) {
  let calls=0,gates=0,t=1000;
  const quote={usable:true,lbankUsable:true,spreadBps:1,directionalGapBps:100,
    binance:{lastTrade:102},binanceBook:{usable:true,bid:102,ask:102.01,receiptMs:1000},
    lbank:{bid:100,ask:100.01,executablePrice:100.01,receiptMs:1000}};
  const rows=[];
  const context={currentOrderId:null,now:()=>({wallMs:t,monoMs:t}),entryPricing:'fixed',
    market:{snapshot:()=>quote},risk:{slippageBps:10,entriesActive:()=>false,
      entryExperiment:async()=>{gates++;if(age)t+=600;return {allowed:allow,reason:'test_filter',audit:{score:0.6}};}},
    journal:async r=>rows.push(r), broker:{submitIoc:async()=>{calls++;return {accepted:true,orderId:'test'};},reconcile:async()=>({fills:[],noExposure:true})},
    completeOrderReconciliation:async result=>result};
  const signal={id:'signal',symbol:'TEST',side:'buy',at:{wallMs:1000,monoMs:1000}};
  const order={side:'buy',price:100.01,quantity:1,contractMultiplier:1,reduceOnly:false,orderKind:'ioc'};
  return {context,signal,order,rows,get calls(){return calls},get gates(){return gates}};
}
test('entry rest and experiment filters prevent actual broker sends',async()=>{
  let f=fixture();
  await assert.rejects(Strategy.prototype.order.call(f.context,f.signal,'open',f.order),e=>e.entryNotSent&&e.message==='schedule_idle');
  assert.equal(f.calls,0);assert.equal(f.gates,0);
  f=fixture();f.context.risk.entriesActive=()=>true;
  await assert.rejects(Strategy.prototype.order.call(f.context,f.signal,'open',f.order),e=>e.entryNotSent&&e.message==='test_filter');
  assert.equal(f.calls,0);assert.equal(f.gates,1);
});
test('persistence delay causing stale signal cannot submit an entry',async()=>{
  const f=fixture({allow:true,age:true});f.context.risk.entriesActive=()=>true;
  await assert.rejects(Strategy.prototype.order.call(f.context,f.signal,'open',f.order),e=>e.entryNotSent&&e.message==='experiment_signal_stale');
  assert.equal(f.calls,0);
});
test('close orders bypass both rest hours and experiment filters',async()=>{
  const f=fixture();
  f.context.risk.entryPolicyRevision=()=>assert.fail('An exit must not consult the entry profile');
  await Strategy.prototype.order.call(f.context,f.signal,'close',{...f.order,reduceOnly:true});
  assert.equal(f.calls,1);assert.equal(f.gates,0);
});

test('a profile change or schedule pause during entry evaluation prevents broker submission',async()=>{
 const f=fixture({allow:true});let revision=0;f.context.risk.entriesActive=()=>true;
 f.context.risk.entryPolicyRevision=()=>revision;
 f.context.risk.entryExperiment=async()=>{revision++;return{allowed:true}};
 await assert.rejects(Strategy.prototype.order.call(f.context,f.signal,'open',f.order),e=>e.entryNotSent&&e.message==='entry_policy_changed');
 assert.equal(f.calls,0);
 const g=fixture({allow:true});let active=true;g.context.risk.entriesActive=()=>active;
 g.context.risk.entryExperiment=async()=>{active=false;return{allowed:true}};
 await assert.rejects(Strategy.prototype.order.call(g.context,g.signal,'open',g.order),e=>e.entryNotSent&&e.message==='schedule_idle');
 assert.equal(g.calls,0);
});
test('allowed fresh entry reaches the broker once',async()=>{
  const f=fixture({allow:true});f.context.risk.entriesActive=()=>true;
  await Strategy.prototype.order.call(f.context,f.signal,'open',f.order);
  assert.equal(f.calls,1);assert.equal(f.gates,1);
});

test('the experiment does not reread quotes or write selector diagnostics before sending', async () => {
  const f=fixture({allow:true});
  f.context.risk.entriesActive=()=>true;
  const snapshot=f.context.market.snapshot;
  f.context.market.snapshot=()=>{
    const q=snapshot();
    if (f.gates && !f.calls) assert.fail('quote read after selection, before send');
    return q;
  };
  const submit = f.context.broker.submitIoc;
  f.context.broker.submitIoc = async (...args) => {
    assert.ok(f.rows.every(row => row.experimentDecision === undefined));
    return submit(...args);
  };
  await Strategy.prototype.order.call(f.context,f.signal,'open',f.order);
  assert.equal(f.calls,1);
  assert.deepEqual(f.rows.find(row => row.event === 'order_dispatch').experimentDecision,{score:0.6});
});
