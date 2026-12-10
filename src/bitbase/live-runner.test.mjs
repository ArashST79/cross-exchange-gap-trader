import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBitbaseLive } from './live-runner.mjs';

async function fixture(t, { loseAck = false, riskControl = false, majorCycle = null, referenceBid = 101 } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'bitbase-live-'));
  if (majorCycle) await writeFile(join(directory, 'live-orders.jsonl'),
    JSON.stringify({ seq: 1, event: 'trade_terminal', majorCycle }) + '\n');
  let at = 1_000_000, open = false, orders = 0, cancels = 0, closed = 0, sent = 0, closedAt;
  const adapter = {
    status: async () => ({ symbol: 'btc_usdt', availableMargin: 50, leverage: 20,
      positions: Number(open), openOrders: orders }),
    positions: async () => open ? [{ side: 'LONG', quantity: 1 }] : [],
    limitEntry: async request => {
      assert.equal(request.symbol, 'eth_usdt');
      sent++;
      if (loseAck) throw Error('Order acknowledgement lost');
      if (riskControl) { request.recordSkip('venue_risk_control'); return null; }
      open = true;
      orders = request.timeInForce === 'GTC' ? 1 : 0;
      return '27';
    },
    orderDetail: async () => {
      assert.equal(orders, 0, 'resting orders must be canceled before the first status lookup');
      return { orderId: '27', state: 'PARTIALLY_CANCELED', quantity: 2, filled: 1, fillPrice: 100 };
    },
    cancel: async () => { cancels++; orders = 0; },
    closePosition: async request => {
      assert.deepEqual(request, { symbol: 'eth_usdt', side: 'LONG', quantity: 1 });
      closed++;
      closedAt = at;
      open = false;
    },
  };
  const quote = () => ({
    venue: { bid: open ? 98 : 99.9, ask: 100 }, reference: { bid: referenceBid, ask: referenceBid + 0.1 },
  });
  const runner = createBitbaseLive(adapter, quote, {
    directory, random: () => 0, clock: () => at, sleep: async ms => { at += ms; },
  });
  t.after(async () => { await runner.stop(); await rm(directory, { recursive: true, force: true }); });
  await runner.start();
  return { runner, entry: { at, symbol: 'eth_usdt', side: 'buy', price: 100, leverage: 20,
    size: { quantity: 2, estimatedMargin: 10 } },
    closedAt: () => closedAt, stats: () => ({ sent, cancels, closed, open }), journal: () => readFile(join(directory, 'live-orders.jsonl'), 'utf8') };
}

test('IOC verifies a partial fill without a timed cancel and closes the verified position', async t => {
  const f = await fixture(t);
  await f.runner.candidate(f.entry);
  assert.deepEqual(f.stats(), { sent: 1, cancels: 0, closed: 1, open: false });
  assert.equal(f.runner.state.lastReason, 'timed_market_close');
  assert.equal(f.closedAt() - f.entry.at, 1000);
  assert.match(await f.journal(), /"policy":"Timed market close","plannedHoldMs":1000/);
  assert.match(await f.journal(), /"event":"trade_terminal"/);
});

test('a definite risk-control rejection stops cleanly and leaves no unresolved entry', async t => {
  const f = await fixture(t, { riskControl: true });
  await f.runner.candidate(f.entry);
  await f.runner.candidate(f.entry);
  assert.equal(f.stats().sent, 1);
  assert.equal(f.runner.state.status, 'off');
  assert.equal(f.runner.state.lastReason, 'venue_risk_control');
  assert.match(await f.journal(), /"event":"trade_terminal","reason":"venue_risk_control"/);
  await f.runner.start();
  assert.equal(f.runner.state.status, 'live');
});

test('lost acknowledgement halts, never resubmits and blocks restart', async t => {
  const f = await fixture(t, { loseAck: true });
  await f.runner.candidate(f.entry);
  await f.runner.candidate(f.entry);
  assert.equal(f.runner.state.status, 'halted');
  assert.equal(f.stats().sent, 1);
  await f.runner.stop();
  await assert.rejects(f.runner.start(), /previous bitbase trade is unresolved/i);
});

test('old scheduled trades cannot run or block an ordinary gap IOC', async t => {
  const f = await fixture(t, { majorCycle: { ordersPerMajor: 10, count: 0,
    pending: [{ after: 700_000, at: 900_000 }] } });
  await f.runner.candidate({ ...f.entry, source: 'scheduled' });
  assert.equal(f.stats().sent, 0);
  await f.runner.candidate(f.entry);
  assert.deepEqual(f.stats(), { sent: 1, cancels: 0, closed: 1, open: false });
  assert.equal(f.runner.state.majorCycle, undefined);
});
