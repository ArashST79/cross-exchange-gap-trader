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
 const journal=[];const context={busy:false,halted:false,entriesBlocked:false,exposureState:'ready',risk:{leverage:20},entryCooldownReason:()=>null,recordPositionClose:()=>{},now:()=>({wallMs:1000,monoMs:1000}),journal:async row=>journal.push(row),accountAfterFailure:async()=>({flat:true,openOrderCount:0}),broker:{rules:async()=>({priceTick:.01,volumeTick:.1,minVolume:.1,contractMultiplier:1})},market:{snapshot:()=>({lbankUsable:true,lbank:{executablePrice:100}})},order:async()=>({fills:[{id:'scheduled-fill',price:100,quantity:1,fee:.06}],observed:{wallMs:1000}}),exitWithPolicy:async()=>({closed:true,reason:'maximum_hold',attempts:1}),markExposureReady:()=>{},manageExposure:async()=>{throw Error('unexpected recovery')}};
 const result=await Strategy.prototype.randomEntry.call(context,{symbol:'TEST',orderKind:'market',holdMsMin:600000,holdMsMax:600000});
 assert(result.closed);assert.equal(journal.find(r=>r.event==='exit_plan').stopBps,100);
});
test('first-cycle-only entry refuses a signal when a newer book cycle is already active', async () => {
  const cycleClock = new LbankCycleClock();
  cycleClock.observe('TEST', 1500, 500);
  await assert.rejects(awaitEntryCycle({
    cycleClock,
    signal: { symbol: 'TEST', triggerMode: 'lbank_cycle', cycleAnchorExchangeMs: 1000 },
    now: () => ({ wallMs: 800 }),
    requireSignalCycle: true,
  }), /cycle_advanced_before_send/);
});

test('open-order query cannot delay canceling a first-cycle entry', async () => {
  let time = 1400;
  let releaseDeadline;
  const deadline = new Promise(resolve => { releaseDeadline = resolve; });
  const broker = {
    now: () => ({ monoMs: time }),
    sleep: ms => {
      assert.equal(ms, 600);
      return deadline;
    },
    openOrders: () => new Promise(() => {}),
    async cancelAndReconcile(orderId, options) {
      assert.equal(orderId, 'order');
      assert.equal(options.reason, 'entry_timeout');
      assert.equal(time, 2000);
      return { state: 'canceled', fills: [], noExposure: true };
    },
  };
  const result = LbankFuturesBroker.prototype.reconcile.call(broker, {
    clientOrderId: 'client', orderId: 'order', phase: 'open', cancelAtMonoMs: 2000,
  });
  time = 2000;
  releaseDeadline();
  assert.equal((await result).noExposure, true);
});
test('recovery preserves the scheduled hold and disables reverse-gap exits', async () => {
  const journal = [];
  let accountReads = 0;
  const context = {
    exposureState: 'ready', risk: { leverage: 20 }, exitGapMode: 'standard', entryCooldownReason: () => null, recordPositionClose: () => {},
    now: () => ({ wallMs: 1000, monoMs: 1000 }),
    journal: async row => journal.push(row),
    accountAfterFailure: async () => ++accountReads === 2
      ? { flat: false, openOrderCount: 0, positionSide: context.entrySide,
          positionQuantity: 1, positionOpenPrice: 100 }
      : { flat: true, openOrderCount: 0 },
    broker: { rules: async () => ({ priceTick: 0.01, volumeTick: 0.1, contractMultiplier: 1 }) },
    market: { snapshot: () => ({ lbankUsable: true, lbank: { executablePrice: 100 } }) },
    async order(signal) {
      this.entrySide = signal.side;
      throw Error('order_outcome_unknown');
    },
    manageExposure: Strategy.prototype.manageExposureInner,
    drawPositionPolicy: () => { throw Error('scheduled hold was lost'); },
    runExitPolicy: async () => ({ reason: 'maximum_hold' }),
    markExposureReady() {},
  };
  await Strategy.prototype.randomEntry.call(context, {
    symbol: 'TEST', holdMsMin: 600_000, holdMsMax: 600_000,
  });
  const plan = journal.find(row => row.event === 'exit_plan');
  assert.equal(plan.maxHoldMs, 600_000);
  assert.equal(plan.deadlineAt, 601_000);
  assert.equal(plan.gapMode, 'none');
  assert.equal(plan.stopBps, 100);
  assert.equal(plan.random, true);
});
test('entry preflight with a cold account cache skips without a venue query', async () => {
  const context = {
    exposureState: 'ready',
    now: () => ({ wallMs: 1000, monoMs: 1000 }),
    risk: { cachedOnlyPreflight: true },
    hasFreshExposure: () => false, entryCooldownReason: () => null,
    accountAfterFailure() { assert.fail('entry preflight made an account request'); },
    broker: { rules() { assert.fail('entry preflight made a rules request'); } },
  };
  const result = await Strategy.prototype.randomEntry.call(context, { symbol: 'SOLUSDT' });
  assert.equal(result.skipped, 'account_verification_pending');
  assert.equal(context.busy, false);
});

test('a queued major entry obeys the shared randomized cooldown after a close', async () => {
  let now = 1000;
  const strategy = new Strategy({ market: {}, journal: async () => {},
    now: () => ({ wallMs: now, monoMs: now }),
    globalCooldownMs: 60_000, pairCooldownMs: 60_000, minAttemptGapMs: 20_000,
    cooldownJitter: 0.3,
  });
  strategy.recordPositionClose('BTCUSDT');
  const globalDelay = strategy.globalCooldownUntil - now;
  const pairDelay = strategy.pairCooldownUntil.get('BTCUSDT') - now;
  assert.ok(globalDelay >= 42_000 && globalDelay <= 78_000);
  assert.ok(pairDelay >= 42_000 && pairDelay <= 78_000);
  for (let i = 0; i < 50; i++) {
    const delay = strategy.drawCooldown(20_000);
    assert.ok(delay >= 14_000 && delay <= 26_000);
  }
  assert.deepEqual(await strategy.randomEntry({ symbol: 'SOLUSDT' }), { skipped: 'global_cooldown' });
  now = strategy.globalCooldownUntil;
  assert.equal(strategy.entryCooldownReason('SOLUSDT', strategy.now()), null);
  assert.equal(strategy.entryCooldownReason('BTCUSDT', strategy.now()),
    pairDelay > globalDelay ? 'pair_cooldown' : null);
});
test('a gap candidate below the venue minimum is skipped without halting', async () => {
  const events = [];
  const at = { wallMs: 1000, monoMs: 1000 };
  const quote = { lbankUsable: true, lbank: { bid: 9.99, ask: 10, executablePrice: 10 },
    binanceBook: { usable: true, bid: 10.1, ask: 10.11 } };
  const strategy = new Strategy({
    market: { snapshot: () => quote }, now: () => at, journal: async row => events.push(row),
    broker: {
      cachedRules: () => ({ priceTick: 0.01, volumeTick: 1, minVolume: 10, contractMultiplier: 1 }),
      submitIoc: () => assert.fail('undersized order was submitted'),
    },
    risk: { maxNotionalUsdt: 20, holdMs: 3000, leveragePolicy: 'accept_current', slippageBps: 10,
      entryPricing: 'binance_jump', cachedOnlyPreflight: true },
  });
  strategy.markExposureReady('test_flat');
  await strategy.onSignal({ id: 'too-small', symbol: 'TEST', side: 'buy', moveBps: 100, at });
  assert.ok(events.some(row => row.event === 'skipped_before_submit' && row.reason === 'size_or_price_outside_rules'));
  assert.equal(strategy.halted, false);
  assert.equal(strategy.exposureState, 'ready');
});
test('a manual close ends position management without sending a close order', async () => {
  let ms = 1000;
  let checks = 0;
  const events = [];
  const account = { flat: true, openOrderCount: 0 };
  const context = {
    risk: { manualClosePollMs: 3000 },
    now: () => ({ wallMs: ms, monoMs: ms }),
    market: { snapshot: () => null },
    broker: { async account() { checks++; return account; } },
    journal: async event => events.push(event),
    checkForExternalClose: Strategy.prototype.checkForExternalClose,
    runExitPolicy: Strategy.prototype.runExitPolicy,
    closeOnce: () => assert.fail('a broker close was attempted after manual closure'),
    async sleep(delay) { ms += delay; await new Promise(resolve => setImmediate(resolve)); },
  };
  const state = { signal: { id: 'manual', symbol: 'ETHUSDT' }, side: 'buy',
    exitPlan: { clockStart: 1000, maxHoldMs: 300_000 } };
  const result = await Strategy.prototype.exitWithPolicy.call(context, state, {});
  assert.equal(checks, 2);
  assert.equal(result.reason, 'manual_close');
  assert.equal(result.closed, true);
  assert.equal(events[0].reason, 'manual_close');
});
test('the second exit mode uses a ten-second reverse-gap gate and a one-minute deadline', () => {
  const strategy = new Strategy({ market: {}, journal: async () => {}, risk: {
    exitGapMode: 'late', lateExitMinHoldMs: 10_000, lateExitMaxHoldMs: 60_000,
  } });
  assert.deepEqual(strategy.drawPositionPolicy(), { gapMode: 'late', gapGateMs: 10_000, maxHoldMs: 60_000 });
});
test('a stop-loss sends a market close for the verified remaining quantity', async () => {
  let checks = 0;
  let request;
  const context = {
    risk: { marketStopExit: true, slippageBps: 10 },
    now: () => ({ wallMs: 1000, monoMs: 1000 }),
    market: { snapshot: () => null },
    journal: async () => {},
    sleep: async () => {},
    accountAfterFailure: async () => ++checks === 1
      ? { flat: false, positionSide: 'buy', positionQuantity: 4, openOrderCount: 0 }
      : { flat: true, openOrderCount: 0 },
    async order(signal, phase, order) { request = { phase, ...order }; },
  };
  const result = await Strategy.prototype.closeOnce.call(context, {
    signal: { id: 'stop', symbol: 'TEST' }, side: 'buy', exitSide: 'sell',
    exitPlan: { quantity: 5, entryPrice: 100 },
  }, { contractMultiplier: 1 }, 'stop_loss_100bps');
  assert.equal(result.closed, true);
  assert.equal(request.orderKind, 'market');
  assert.equal(request.reduceOnly, true);
  assert.equal(request.stopLoss, true);
  assert.equal(request.quantity, 4);
});

test('LBank market stop encodes a close and sends no limit price', async () => {
  const requests = [];
  const broker = new LbankFuturesBroker({
    volumeMultiple: 1, journal: async () => {},
    authorization: { approved: true, grants: { submitOrders: true, cancelOrders: true },
      scope: { symbols: ['TEST'], maxTotalNotionalUsdt: 1000 } },
    transport: { async request(req) {
      requests.push(req);
      return { code: 200, data: { OrderSysID: 'stop-1' } };
    } },
  });
  const request = { clientOrderId: 'stop', symbol: 'TEST', side: 'sell',
    price: 100, quantity: 4, reduceOnly: true, phase: 'close', orderKind: 'market' };
  await assert.rejects(broker.submitIoc(request), /scheduled_order_kind_invalid/);
  await broker.submitIoc({ ...request, stopLoss: true });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.OffsetFlag, '1');
  assert.equal(requests[0].body.OrderPriceType, '4');
  assert.equal(requests[0].body.OrderType, '1');
  assert.equal('Price' in requests[0].body, false);
  await broker.submitIoc({ ...request, orderKind: 'ioc' });
  assert.equal(requests[1].body.OrderPriceType, '0');
  assert.equal(requests[1].body.OrderType, '1');
  assert.equal(requests[1].body.OffsetFlag, '1');
  await broker.submitIoc({ ...request, iocFallback: true });
  assert.equal(requests[2].body.OrderPriceType, '4');
  assert.equal(requests[2].body.OffsetFlag, '1');
  assert.equal('Price' in requests[2].body, false);
});

test('one IOC exit escalates at its deadline for the verified remainder, independently of fill history', async () => {
  for (const residual of [0, 1, 4]) {
    let ms = 0;
    let qty = 4;
    let decisions = 0;
    const sends = [];
    const history = Promise.withResolvers();
    const context = {
      closeOnce: Strategy.prototype.closeOnce,
      risk: { closeIocFallbackMs: 1000, marketStopExit: true, slippageBps: 10 },
      now: () => ({ wallMs: ms, monoMs: ms }),
      market: { snapshot: () => ms < 1000 ? { lbankUsable: true, lbank: { executablePrice: 100 } } : null },
      journal: async () => {},
      runExitPolicy: async () => { decisions++; return { reason: 'opposite_gap' }; },
      accountAfterFailure: async () => ({ flat: qty === 0, positionSide: 'sell', positionQuantity: qty, openOrderCount: 0 }),
      sleep: async delay => { ms += delay; },
      async order(signal, phase, order) {
        sends.push([ms, order.orderKind, order.quantity, order.reduceOnly, order.side]);
        if (order.orderKind === 'ioc') {
          qty = residual;
          ms += 170;
          if (!qty) history.resolve();
          return { dispatch: { monoMs: 0 }, audit: history.promise };
        }
        qty = 0;
        history.resolve();
      },
    };
    const result = await Strategy.prototype.exitWithPolicy.call(context, {
      signal: { id: 'exit', symbol: 'TEST' }, side: 'sell', exitSide: 'buy', exitPlan: { entryPrice: 100, quantity: 4 },
    }, { contractMultiplier: 1 });
    assert.equal(result.closed, true);
    assert.equal(decisions, 1);
    assert.deepEqual(sends, [[0, 'ioc', 4, true, 'buy'],
      ...(residual ? [[1000, 'market', residual, true, 'buy']] : [])]);
  }
});

test('broker reconciliation of the first IOC can finish after the market fallback is dispatched', async () => {
  const history = Promise.withResolvers();
  let ms = 1000, qty = 4;
  const sends = [], events = [];
  const strategy = new Strategy({
    risk: { closeIocFallbackMs: 1000, marketStopExit: true, slippageBps: 10,
      maxNotionalUsdt: 1000, holdMs: 1000, leverage: 1 },
    now: () => ({ wallMs: ms, monoMs: ms }), sleep: async delay => { ms += delay; },
    market: { snapshot: () => ({ lbankUsable: true, lbank: { executablePrice: 100 } }) },
    journal: async row => events.push(row),
    broker: {
      async account() { return { flat: qty === 0, positionSide: 'buy', positionQuantity: qty, openOrderCount: 0 }; },
      async submitIoc(req) {
        sends.push([req.orderKind, req.side, req.quantity, ms]);
        if (req.iocFallback) { qty = 0; history.resolve(); } else { qty = 2; }
        return { accepted: true, orderId: req.orderKind };
      },
      async reconcile(req) {
        if (req.orderKind === 'ioc') await history.promise;
        return { clientOrderId: req.clientOrderId, terminal: true, remainingOpen: false, fills: [] };
      },
    },
  });
  const state = { signal: { id: 'close', symbol: 'TEST', at: strategy.now() },
    side: 'buy', exitSide: 'sell', exitPlan: { entryPrice: 100, quantity: 4 } };
  const result = await strategy.closeOnce(state, { contractMultiplier: 1, priceTick: 0.01 }, 'opposite_gap');
  assert.equal(result.closed, true);
  assert.deepEqual(sends, [['ioc', 'sell', 4, 1000], ['market', 'sell', 2, 2000]]);
  assert.equal(events.filter(r => r.event === 'order_reconciled').length, 2);
});
