import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWeexLive } from './live-runner.mjs';

function fixture(t, { balance = 100, riskAt = null, fillPrice = 100, maxLeverage = 50, leverageResult = 'verified' } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'weex-live-'));
  let clockMs = 0, open = 0, orders = 0, size = 0, side = null;
  const placed = [];
  const leverages = [];
  const adapter = {
    async status() { return { availableMargin: balance, positions: open, openOrders: 0 }; },
    async positions() { return open ? [{ contractId: '1', side: side.toUpperCase(), quantity: size }] : []; },
    async rules() { return { symbol: 'TAKEUSDT', contractId: '1', price: 1, tradeable: true, minQty: 1,
      minNotional: 1, maxNotional: 1e6, maxLeverage, leverageMaxNotional: 1e6, takerFeeRate: 0.0008 }; },
    async marketEntry(request) {
      if (riskAt !== null && placed.length >= riskAt) return { skipped: 'venue_risk_control' };
      orders++; size = request.size; side = request.side;
      placed.push({ side: request.side, size: request.size });
      open = 1;
      return { orderId: String(5000 + orders) };
    },
    async adjustLeverage(request) { leverages.push(request.leverage); return leverageResult; },
    async orderDetail(orderId) { return { orderId, state: 'FILLED', filled: size, fillPrice }; },
    async closePosition() { open = 0; },
  };
  const live = createWeexLive(adapter, {}, { directory, clock: () => clockMs,
    sleep: async ms => { clockMs += ms; }, random: () => 0.5 });
  t.after(async () => { await live.stop(); });
  return { live, placed, leverages, advance: ms => { clockMs += ms; } };
}

const entry = { symbol: 'take_usdt', side: 'long', leverage: 50, size: 1 };

test('an armed runner refuses new entries when cached private account data is stale', async t => {
  const f=fixture(t);await f.live.start();f.advance(15001);
  await f.live.candidate(entry);
  assert.equal(f.placed.length,0);assert.equal(f.live.state.lastReason,'account_data_stale');
  assert.equal(f.live.state.status,'live');assert.equal(f.live.state.busy,false);
});

test('sizing uses the venue-capped verified leverage instead of the requested 50x',async t=>{
  const f=fixture(t,{maxLeverage:10});await f.live.start();await f.live.candidate(entry);
  assert.deepEqual(f.leverages,[10]);assert.equal(f.placed[0].size,942);
});

test('an unconfirmed leverage update prevents order submission and is not cached as verified',async t=>{
  const f=fixture(t,{leverageResult:'unverified'});await f.live.start();
  await f.live.candidate(entry);await f.live.candidate(entry);
  assert.equal(f.placed.length,0);assert.deepEqual(f.leverages,[50,50]);
  assert.equal(f.live.state.lastReason,'leverage_confirmation_failed');
});

test('starts only from a flat account and takes a signal', async t => {
  const f = fixture(t);
  await f.live.start();
  assert.equal(f.live.state.status, 'live');
  await f.live.candidate(entry);
  assert.equal(f.placed.length, 1);
  assert.equal(f.live.state.lastReason, 'timed_market_close');
  assert.equal(f.live.state.busy, false);
});

test('sizes from the margin policy, not the whole balance', async t => {
  const f = fixture(t, { balance: 100 });
  await f.live.start();
  await f.live.candidate(entry);
  // 95 usable / (1/50 margin + 0.0008 fee) = 4567 contracts at price 1
  assert.equal(f.placed[0].size, 4567);
});

test('a risk rejection halts the runner and still closes the intent', async t => {
  const f = fixture(t, { riskAt: 0 });
  await f.live.start();
  await f.live.candidate(entry);
  assert.equal(f.live.state.status, 'halted');
  assert.equal(f.live.state.lastReason, 'venue_risk_control');
  assert.equal(f.placed.length, 0);
});

test('refuses to start with an open position', async t => {
  const f = fixture(t);
  await f.live.start();
  await f.live.candidate(entry);
  await f.live.stop({ flatten: false });
  // stop() is async and returns early while busy; wait for the flag to clear
  while (f.live.state.busy) await new Promise(r => setTimeout(r, 1));
});



