import test from 'node:test';
import assert from 'node:assert/strict';
import {LbankCycleSignals} from './lbank-cycle-signals.mjs';
import {LbankCycleClock,awaitEntryCycle} from './cycle-entry.mjs';
import {runCycleEntries} from './cycle-retries.mjs';
import {jumpGapEntry} from './jump-gap-entry.mjs';
import {LbankFuturesBroker} from './lbank-broker.mjs';
import {Strategy} from '../strategy.mjs';

test("Cycle signals evaluate only at the cutoff with causal per-symbol baselines",async()=>{
function fixture(period=500){let time=0,price=100,age=0;const tasks=[],signals=[],clock=new LbankCycleClock();for(let i=3;i>=0;i--)clock.observe('TEST',1000-i*period,-i*period);const c=new LbankCycleSignals({market:{snapshot:()=>({binance:{lastTrade:price,ageMs:age,exchangeMs:time,receiptMs:time}})},cycleClock:clock,now:()=>({wallMs:time,monoMs:time}),onSignal:s=>signals.push(s),schedule:(fn,ms)=>{const t={fn,ms};tasks.push(t);return t},cancel:t=>t.canceled=true});return {c,clock,tasks,signals,set:(t,p,a=0)=>{time=t;price=p;age=a},fire:()=>tasks.at(-1).fn()};}
let f=fixture();f.c.start('TEST',1000,0);assert.equal(f.tasks[0].ms,300);f.set(100,100.8);assert.equal(f.signals.length,0);f.set(300,100.81);f.fire();assert.equal(f.signals.length,1);assert.equal(f.signals[0].triggerMode,'lbank_cycle');assert.equal(f.signals[0].baseline,100);assert.equal(f.signals[0].windowMs,300);assert.equal(f.signals[0].thresholdBps,80);
f=fixture();f.c.start('TEST',1000,0);f.set(100,102);f.set(300,100.2);f.fire();assert.equal(f.signals.length,0);
f=fixture(510);f.c.start('TEST',1000,0);assert.equal(f.tasks[0].ms,310);f.set(310,99.19);f.fire();assert.equal(f.signals[0].side,'sell');assert.equal(f.signals[0].windowMs,310);
f=fixture();f.set(0,100,600);f.c.start('TEST',1000,0);f.set(300,102);f.fire();assert.equal(f.signals.length,0);
f=fixture();f.c.start('TEST',1000,0);const old=f.tasks[0];f.c.invalidate('TEST');f.set(300,102);old.fn();assert.equal(f.signals.length,0);
f=fixture();f.c.start('TEST',1000,0);f.set(320,102);f.fire();assert.equal(f.signals.length,0);
let observed=0;await Strategy.prototype.trade.call({risk:{signalMode:'lbank_cycle'},market:{push:()=>{}},signals:{observe:()=>{observed++}}},'TEST',{});assert.equal(observed,0);


});

test("Retries preserve the original baseline and price from the latest LBank quote",async()=>{
function fixture(price){let time=50,calls=0,sent,plan;const clock=new LbankCycleClock();clock.observe('TEST',1000,0);const states=new Map(),logs=[];const q=()=>({lbankUsable:true,lbank:{bid:100.8,ask:100.9},binanceBook:{bid:price-.01,ask:price,usable:true}});const strategy={cycleClock:clock,cycleSignals:{states},now:()=>({wallMs:time,monoMs:time}),sleep:async ms=>{time+=ms;if(time>=800)states.set('TEST',{exchangeMs:1500,evaluation:{reason:'retry_cycle_jump_below_80bps',moveBps:0},decision:{at:{wallMs:800,monoMs:800},price,exchangeMs:800,ageMs:0}})},journal:async r=>logs.push(r),market:{snapshot:q},broker:{account:async()=>({flat:true,openOrderCount:0})},order:async(sig,phase,order)=>{calls++;if(calls===1){time=560;clock.observe('TEST',1500,500);return {fills:[],noExposure:true,cycleTiming:{anchorExchangeMs:1000}};}sent=sig;plan=jumpGapEntry(sig,q(),{priceTick:.01});return {fills:[{id:'f',quantity:1,price:plan.price}],observed:{wallMs:time},noExposure:false};}};return {strategy,logs,get calls(){return calls},get sent(){return sent},get plan(){return plan}};}
const signal={id:'root',symbol:'TEST',side:'sell',triggerMode:'lbank_cycle',moveBps:-100,baseline:100,thresholdBps:80,at:{wallMs:300,monoMs:300},measurementStartAt:0,measurementEndAt:300,windowMs:300};let f=fixture(98);await runCycleEntries(f.strategy,signal,{jumpGapRules:{priceTick:.01}});assert.equal(f.calls,2);assert.equal(f.sent.baseline,100);assert(Math.abs(f.sent.moveBps+200)<1e-8);assert.equal(f.sent.measurementStartAt,0);assert.equal(f.sent.measurementEndAt,800);assert.equal(f.plan.touch,100.8);assert.equal(f.plan.maxOffsetBps,Math.abs(f.sent.moveBps)/2);assert(f.plan.retainedGapBps>=30);assert(Math.abs(f.plan.price-99.8)<1e-8);
f=fixture(99.5);await runCycleEntries(f.strategy,signal,{jumpGapRules:{priceTick:.01}});assert.equal(f.calls,1);assert(f.logs.some(r=>r.reason==='retry_original_baseline_below_80bps'));

});

test("Accepted cancel ACK enables a retry while final reconciliation remains owned",async()=>{
let release,settled=false;const background=new Promise(r=>release=r);const b={sleep:async()=>{},cancelOrder:async()=>({state:'accepted'}),cancelAndReconcile:async(id,o)=>{assert.equal(o.cancelReply.state,'accepted');return background}};const provisional=await LbankFuturesBroker.prototype.reconcile.call(b,{clientOrderId:'c',orderId:'o',symbol:'TEST',phase:'open',quantity:1,cycleCancel:{ackOnly:true,due:()=>true}});assert(provisional.cancelAccepted);assert(!provisional.terminal);release({state:'canceled',fills:[],noExposure:true});assert((await provisional.audit).terminal);
let time=50,calls=0,accountCalls=0,resolveFirst;const clock=new LbankCycleClock();clock.observe('TEST',1000,0);const firstAudit=new Promise(r=>resolveFirst=r);const strategy={cycleClock:clock,now:()=>({wallMs:time,monoMs:time}),sleep:async ms=>{time+=ms},journal:async()=>{},market:{snapshot:()=>({lbankUsable:true,lbank:{bid:100,ask:100.1},binanceBook:{bid:97.99,ask:98,usable:true},binance:{lastTrade:98,ageMs:0}})},broker:{account:async()=>{accountCalls++;throw Error('must not query account before retry')}},order:async(sig,phase,order)=>{calls++;assert(order.retryGuard());if(calls===1){time=560;clock.observe('TEST',1500,500);return {cancelAckOnly:true,audit:firstAudit,fills:[],orderId:'first',cycleTiming:{anchorExchangeMs:1000},noExposure:false};}assert.equal(calls,2);assert.equal(accountCalls,0);resolveFirst({fills:[],noExposure:true,orderId:'first',observed:{wallMs:900}});return {fills:[{id:'fill2',quantity:1,price:99}],noExposure:false,orderId:'second',observed:{wallMs:850}};}};const signal={id:'s',symbol:'TEST',side:'sell',baseline:100,thresholdBps:80,moveBps:-100,at:{wallMs:50,monoMs:50}};const result=await runCycleEntries(strategy,signal,{jumpGapRules:{priceTick:.01}});assert.equal(calls,2);assert.equal(accountCalls,0);assert.equal(result.fills.length,1);

});

test("Cycle deadlines reject late targets and use a fixed 200 ms lead",async()=>{
const rules={priceTick:.01},signal={symbol:'TEST',side:'sell',moveBps:-80,at:{wallMs:50}};
const quote=()=>({lbankUsable:true,lbank:{bid:101,ask:101.1},binanceBook:{usable:true,bid:99.9,ask:100}});
function context(){const clock=new LbankCycleClock();clock.observe('TEST',1000,0);let t=50;return {cycleClock:clock,signal,rules,now:()=>({wallMs:t}),sleep:async ms=>{t+=ms},market:{snapshot:quote},get time(){return t},set time(x){t=x}};}
let c=context(),r=await awaitEntryCycle(c);assert.equal(c.time,300);assert.equal(r.waitMs,250);assert(r.checks>=50);assert.equal(r.leadMs,200);
c=context();c.market.snapshot=()=>c.time<200?quote():{...quote(),lbankUsable:false};await assert.rejects(awaitEntryCycle(c),e=>e.entryNotSent&&e.message==='jump_gap_quotes_unusable');assert(c.time<=200);
c=context();c.sleep=async ms=>{c.time+=ms;if(c.time>=250)c.cycleClock.observe('TEST',1500,c.time)};await assert.rejects(awaitEntryCycle(c),/cycle_advanced_before_send/);
c=context();c.time=450;await assert.rejects(awaitEntryCycle(c),/cycle_target_missed/);
c=context();c.sleep=async ms=>{c.time=450};await assert.rejects(awaitEntryCycle(c),/cycle_timer_late/);
const clock=new LbankCycleClock();for(let i=0;i<5;i++)clock.observe('A',1000+i*505,2000+i*505);assert.equal(clock.target('A',0).periodMs,505);for(let i=0;i<3;i++)clock.transportSample(160);assert.equal(clock.target('A',0).leadMs,200);clock.invalidate('A');assert.equal(clock.target('A',0),null);




});

test("Final repricing preserves the executable gap and cancels invalid entries",async()=>{
const rules={priceTick:.00001,volumeTick:.1,minVolume:.1,contractMultiplier:1,minNotional:1,riskLimit:2000};const quote=(side='sell',touch=.07628)=>({lbankUsable:true,usable:true,lbank:{bid:side==='sell'?touch:touch-.00005,ask:side==='buy'?touch:touch+.00005,executablePrice:touch,ageMs:10},binanceBook:{bid:.07475,ask:.07479,usable:true,ageMs:5},binance:{lastTrade:.07477}});const signal={id:'test',symbol:'TESTUSDT',side:'sell',moveBps:-81.2,signalPrice:.07573,at:{wallMs:0,monoMs:0}};
for(const side of ['sell','buy'])for(let i=0;i<500;i++){const q=quote(side,side==='sell'?.0755+i*.000002:.073+i*.000002);const p=jumpGapEntry({...signal,side,moveBps:side==='sell'?-81.2:81.2},q,rules);if(p.ok){assert(p.retainedGapBps>=30-1e-8);assert(p.offsetBps<=40.6+1e-6);assert(side==='sell'?p.price<=q.lbank.bid:p.price>=q.lbank.ask);}}
assert(!jumpGapEntry(signal,{...quote(),lbankUsable:false},rules).ok);assert(!jumpGapEntry(signal,{...quote(),binanceBook:{...quote().binanceBook,usable:false}},rules).ok);assert(!jumpGapEntry(signal,quote('sell',.0748),rules).ok);
let captured;const make=(last)=>{let reads=0;return {entryPricing:'binance_jump',risk:{slippageBps:30},now:()=>({wallMs:100,monoMs:100}),journal:async()=>{},market:{snapshot:()=>++reads===1?quote():last},broker:{submitIoc:async order=>{captured=order;throw Object.assign(new Error('test_end'),{definitive:true,code:'test_end'})}}};};const order={side:'sell',price:.07604,quantity:10000,contractMultiplier:1,guardBps:40.6,jumpGapRules:rules,notionalCap:1000};
await assert.rejects(Strategy.prototype.order.call(make(quote('sell',.0755)),signal,'open',order),/test_end/);assert.equal(captured.price,jumpGapEntry(signal,quote('sell',.0755),rules).price);assert(!('jumpGapRules'in captured));assert(captured.price<.07604);captured=null;await assert.rejects(Strategy.prototype.order.call(make(quote('sell',.0748)),signal,'open',order),e=>e.entryNotSent===true);assert.equal(captured,null);

});

test('Scheduled LBank entry writes its independent stop plan after a fill',async()=>{
 const journal=[];const context={busy:false,halted:false,entriesBlocked:false,exposureState:'ready',risk:{leverage:20},lastBySymbol:new Map(),now:()=>({wallMs:1000,monoMs:1000}),journal:async row=>journal.push(row),accountAfterFailure:async()=>({flat:true,openOrderCount:0}),broker:{rules:async()=>({priceTick:.01,volumeTick:.1,minVolume:.1,contractMultiplier:1})},market:{snapshot:()=>({lbankUsable:true,lbank:{executablePrice:100}})},order:async()=>({fills:[{id:'scheduled-fill',price:100,quantity:1,fee:.06}],observed:{wallMs:1000}}),exitWithPolicy:async()=>({closed:true,reason:'maximum_hold',attempts:1}),markExposureReady:()=>{},manageExposure:async()=>{throw Error('unexpected recovery')}};
 const result=await Strategy.prototype.randomEntry.call(context,{symbol:'TEST',orderKind:'market',holdMsMin:600000,holdMsMax:600000});
 assert(result.closed);assert.equal(journal.find(r=>r.event==='exit_plan').stopBps,100);
});
