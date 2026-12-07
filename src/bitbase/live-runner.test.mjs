import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bitbaseControls } from './dashboard-controls.mjs';
import { createBitbaseLive } from './live-runner.mjs';

async function fixture(t, { loseAck = false, riskRejected = false, majorCycle = null, referenceBid = 101 } = {}) {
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
      if (riskRejected) { request.recordSkip('venue_risk_control'); return null; }
      open = true;
      orders = request.timeInForce === 'GTC' ? 1 : 0;
      return '27';
    },
    orderDetail: async () => {
      assert.equal(orders, 0, 'resting orders must be canceled before the first status lookup');
      return { orderId: '27', state: 'CANCELED', quantity: 2, filled: 1, fillPrice: 100 };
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

test('lost acknowledgement halts, never resubmits and blocks restart', async t => {
  const f = await fixture(t, { loseAck: true });
  await f.runner.candidate(f.entry);
  await f.runner.candidate(f.entry);
  assert.equal(f.runner.state.status, 'halted');
  assert.deepEqual(bitbaseControls(f.runner.state, {}), {
    canRestartProject: true, canChangeControls: true, canStart: false, canStop: false,
  });
  assert.equal(f.stats().sent, 1);
  await f.runner.stop();
  await assert.rejects(f.runner.start(), /previous bitbase trade is unresolved/i);
});

test('explicit risk rejection stops the session, records no order and never retries', async t => {
  const f = await fixture(t, { riskRejected: true });
  await f.runner.candidate(f.entry);
  await f.runner.candidate(f.entry);
  assert.deepEqual(f.stats(), { sent: 1, cancels: 0, closed: 0, open: false });
  assert.equal(f.runner.state.status, 'off');
  assert.equal(f.runner.state.lastReason, 'venue_risk_control');
  const rows = (await f.journal()).trim().split('\n').map(JSON.parse);
  assert.deepEqual(rows.map(r => r.event), ['entry_intent', 'trade_terminal']);
  assert.equal(rows.at(-1).reason, 'venue_risk_control');
  assert.deepEqual(bitbaseControls(f.runner.state, {}), {
    canRestartProject: true, canChangeControls: true, canStart: true, canStop: false,
  });
  await f.runner.start();
  assert.equal(f.stats().sent, 1);
});

test('restart and configuration wait for runner transitions and pending settings', () => {
  for (const [state, flags] of [
    [{ status: 'halted', busy: true }, {}], [{ status: 'halted' }, { restarting: true }],
    [{ status: 'off' }, { saving: true }], [{ status: 'starting' }, {}], [{ status: 'stopping' }, {}],
  ]) {
    const controls = bitbaseControls(state, flags);
    assert.equal(controls.canRestartProject, false);
    assert.equal(controls.canChangeControls, false);
    assert.equal(controls.canStart, false);
  }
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
