import test from 'node:test';
import assert from 'node:assert/strict';
import { startReadiness, inspectReadiness, orderTier } from './readiness.mjs';
import { executeSignal } from './execution.mjs';

const account = { positions: [], openOrders: [], leverage: 20, maxLeverage: 50, available: 30, step: 0.001 };
const movr = [{ leverage: 25, notional: 5000 }, { leverage: 20, notional: 10000 }, { leverage: 10, notional: 20000 }];
const one = [{ leverage: 50, notional: 5000 }, ...movr.slice(1)];
const at = 123456;
const global = { at, flat: true, available: 20 };
const local = { at, account };
const tiers = { at, rows: movr };

test('only a supported pair with a verified 20x saved setting can enter', () => {
  for (const leverage of [1, 10, 20, 25, 50]) {
    const a = { ...account, leverage };
    for (const t of [one, movr]) {
      assert.deepEqual(orderTier(a, t), { leverage: 20, tierLimit: 10000, defaultLeverage: leverage });
      const state = inspectReadiness(global, { at, account: a }, { at, rows: t }, at);
      if (leverage === 20) assert.equal(state.prepared.leverage, 20);
      else assert.deepEqual(state, { reason: 'saved_leverage_not_20x' });
      assert.equal(a.leverage, leverage);
    }
  }
  assert.equal(orderTier({ ...account, maxLeverage: 10 }, one).reason, 'leverage_20x_unsupported');
  assert.equal(orderTier(account, [movr[2]]).reason, 'leverage_20x_unsupported');
  assert.equal(orderTier({ ...account, maxLeverage: undefined }, one).reason, 'invalid_leverage');
});

test('missing or malformed tiers and invalid leverage cannot authorize entry', () => {
  assert.equal(orderTier(account, []).reason, 'tiers_missing');
  for (const rows of [null, [{}], [null], [{leverage: 20, notional: -1}], [{leverage: 20, notional: Infinity}]]) {
    assert.equal(orderTier(account, rows).reason, 'invalid_leverage_tiers');
  }
  assert.equal(orderTier(account, [movr[0]]).tierLimit, 5000);
  for (const leverage of [0, NaN, 1.5, '50', undefined]) {
    assert.equal(orderTier({ ...account, leverage }, movr).reason, 'invalid_leverage');
  }
  assert.equal(orderTier({ ...account, maxLeverage: 0 }, movr).reason, 'invalid_leverage');
});

test('fresh account and symbol snapshots use the lower balance and retain their original freshness limits', () => {
  const check = (g, a, t) => inspectReadiness(g, a, t, at);
  assert.deepEqual(check(global, local, tiers).prepared, {
    available: 20, step: .001, leverage: 20, tierLimit: 10000, defaultLeverage: 20,
  });
  assert.equal(check({ ...global, at: at - 6001 }, local, tiers).reason, 'global_stale');
  assert.equal(check(global, { ...local, at: at - 60001 }, tiers).reason, 'symbol_stale');
  assert.equal(check(global, local, { ...tiers, at: at - 90001 }).reason, 'tiers_stale');
  assert.equal(check(global, { ...local, at: at + 100 }, tiers).reason, 'symbol_stale');
  assert.equal(check({ ...global, flat: false }, local, tiers).reason, 'global_exposure');
  assert.equal(check({ ...global, available: 0 }, local, tiers).reason, 'margin_unavailable');
  for (const field of ['positions','openOrders']) {
    assert.equal(check(global, {at, account: {...account, [field]: [{}]}}, tiers).reason, 'symbol_exposure');
  }
});

test('startup waits for the last symbol and warmup uses only reads, even when individual checks fail', async t => {
  const late = Promise.withResolvers(), reached = Promise.withResolvers();
  const calls = [];
  const venue = { async call(action, {symbol} = {}) {
    calls.push(action);
    if (action === 'open') return [];
    if (action === 'account') {
      if (symbol === 'FAILUSDT') throw Error('private account error');
      if (symbol === 'MOVRUSDT') { reached.resolve(); await late.promise; }
      return account;
    }
    if (action === 'tiers') {
      if (symbol === 'BROKENUSDT') throw Error('private tier error');
      return symbol === 'ONEUSDT' ? one : symbol === 'PIXELUSDT' ? [] : movr;
    }
    throw Error('unexpected write');
  }};
  const r = startReadiness(venue, ['ONEUSDT','PIXELUSDT','FAILUSDT','BROKENUSDT','MOVRUSDT'], { intervalMs: 2 });
  t.after(async () => { late.resolve(); await r.stop(); });
  let armed = false;
  r.warmed.then(() => { armed = true; });
  await reached.promise;
  assert.equal(armed, false);
  assert.equal(r.inspect('MOVRUSDT').reason, 'symbol_pending');
  late.resolve();
  await r.warmed;
  assert.equal(armed, true);
  assert.equal(r.get('ONEUSDT').leverage, 20);
  assert.equal(r.get('MOVRUSDT').leverage, 20);
  assert.deepEqual(r.summary(), {total:5, ready:2, entryLeverage:20,
    blocked: { tiers_missing:1, symbol_read_failed:1, tiers_read_failed:1 }});
  assert.deepEqual(new Set(calls), new Set(['account','open','tiers']));
  r.invalidate('ONEUSDT');
  assert.equal(r.get('ONEUSDT'), null);
  assert.equal(r.get('MOVRUSDT'), null);
});

test('global order, failed read, or interrupted startup cannot yield a ready symbol', async () => {
  for (const failure of ['open', 'error', 'stop']) {
    const venue = { async call(action) {
      if (action === 'open') {
        if (failure === 'error') throw Error('read failed');
        return [1];
      }
      return action === 'tiers' ? movr : account;
    }};
    const r = startReadiness(venue, ['MOVRUSDT']);
    try {
      if (failure === 'stop') await r.stop();
      await r.warmed;
      assert.equal(r.get('MOVRUSDT'), null);
      assert.equal(r.inspect('MOVRUSDT').reason, {open:'global_exposure',error:'global_read_failed',stop:'stopped'}[failure]);
    } finally { await r.stop(); }
  }
});

test('simulated MOVR entry passes verified order leverage and preserves budget, cancel and flat checks', async () => {
  const events = [], calls = [];
  let sent;
  const venue = { async call(action, input) {
    calls.push(action);
    if (action === 'enter') { sent = input; return {id: 42}; }
    if (action === 'cancel') return true;
    if (action === 'history') return [{...sent, id:42, filled:0, direction:1, canceled:true}];
    if (action === 'account') return account;
    throw Error('unexpected command');
  }};
  const prepared = inspectReadiness(global, local, tiers, at).prepared;
  const plan = {ok:true, price:10, reference:10.1};
  const signal = {id:'test', symbol:'MOVRUSDT', side:'buy', at:{wallMs:Date.now()}};
  await executeSignal({venue, signal, rule:{step:account.step,min:.001,max:500,minNotional:5},
    plan, prepared, refresh:()=>plan, emit:r=>events.push(r), pause:async()=>{}});
  assert.deepEqual(calls, ['enter','cancel','history','account']);
  assert.equal(sent.leverage,20);
  assert.equal(sent.deadline,signal.at.wallMs + 300);
  assert.equal(sent.budget,20 * .9 * 20);
  assert.ok(sent.price * sent.quantity <= sent.budget);
  assert.equal(events.find(r=>r.event==='order_intent').leverage,20);
  assert.equal(events.at(-1).event,'order_unfilled_confirmed');
});
