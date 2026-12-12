import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBitbaseLive } from './live-runner.mjs';
import { bitbaseControls } from './dashboard-controls.mjs';

async function fixture(t, { loseAck = false, riskRejected = false, majorCycle = null, side = 'buy', exitQuote, onSleep,
  instantFill = false, startAt = 1_000_000, random = () => 0, startResearch, priceWindows,
  leveragePlanner, filled = 1, ackDelay = 0, updateOffset, verifyDelay = 0 } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'bitbase-live-'));
  if (majorCycle) await writeFile(join(directory, 'live-orders.jsonl'),
    JSON.stringify({ seq: 1, event: 'trade_terminal', majorCycle }) + '\n');
  let at = startAt, open = false, orders = 0, cancels = 0, closed = 0, sent = 0, closedAt, expiresAt;
  const positionSide = side === 'buy' ? 'LONG' : 'SHORT';
  const fill = { orderId: '27', state: filled === 2 ? 'FILLED' : instantFill ? 'PARTIALLY_CANCELED' : 'CANCELED',
    quantity: 2, filled, fillPrice: 100, updatedAt: updateOffset == null ? undefined : startAt + updateOffset };
  let verified = false;
  const adapter = {
    status: async () => ({ symbol: 'btc_usdt', availableMargin: 50, leverage: 20,
      positions: Number(open), openOrders: orders }),
    positions: async () => {
      if (open && !verified) at += verifyDelay;
      verified = open;
      return open ? [{ side: positionSide, quantity: filled }] : [];
    },
    limitEntry: async request => {
      assert.equal(request.symbol, 'eth_usdt');
      expiresAt = request.expiresAt;
      sent++;
      if (loseAck) throw Error('Order acknowledgement lost');
      if (riskRejected) { request.recordSkip('venue_risk_control'); return null; }
      at += ackDelay;
      open = true;
      orders = request.timeInForce === 'GTC' ? 1 : 0;
      return '27';
    },
    orderUpdate: () => instantFill ? fill : null,
    orderDetail: async () => {
      assert.equal(orders, 0, 'resting orders must be canceled before the first status lookup');
      return fill;
    },
    cancel: async () => { cancels++; orders = 0; },
    closePosition: async request => {
      assert.deepEqual(request, { symbol: 'eth_usdt', side: positionSide, quantity: filled });
      closed++;
      closedAt = at;
      open = false;
    },
  };
  const quote = () => verified && exitQuote ? exitQuote(at - startAt) : {
    venue: side === 'buy' ? { bid: 99.99, ask: 100 } : { bid: 100, ask: 100.01 },
    reference: side === 'buy' ? { bid: 101, ask: 101.1 } : { bid: 98.9, ask: 99 },
  };
  const runner = createBitbaseLive(adapter, quote, {
    directory, random, startResearch, priceWindows, leveragePlanner, clock: () => at, sleep: async ms => {
      at += ms;
      assert.ok(at - startAt <= 3_602_000, 'Maximum position deadline exceeded');
      await onSleep?.(runner, at - startAt);
    },
  });
  t.after(async () => { await runner.stop(); await rm(directory, { recursive: true, force: true }); });
  await runner.start();
  return { runner, entry: { at, symbol: 'eth_usdt', side, price: 100, leverage: 20,
    size: { quantity: 2, estimatedMargin: 10 } },
    advance: ms => { at += ms; }, expiresAt: () => expiresAt,
    closedAt: () => closedAt, stats: () => ({ sent, cancels, closed, open }), journal: () => readFile(join(directory, 'live-orders.jsonl'), 'utf8') };
}

const midnight = Date.parse('2026-12-06T00:00:00+09:00');
const hour = 3_600_000;

test('research receives the durable journal including the local exit plan and the final price window', async t => {
  const rows = [], events = [];
  let saveWindow;
  const f = await fixture(t, {
    instantFill: true, random: () => 0.5,
    startResearch: async () => ({
      journal: row => rows.push(row),
      window: data => events.push(data.signalId),
      close: async () => { events.push('close'); },
    }),
    priceWindows: {
      event(row, save) {
        if (row.event === 'signal') saveWindow = () => save({ signalId: row.signalId });
      },
      flush: async () => saveWindow(),
    },
  });
  await f.runner.candidate({ ...f.entry, id: 'research-test' });
  await f.runner.stop({ flatten: false });
  assert.equal(f.runner.state.preset, 'Kharaki');
  assert.equal(rows.find(row => row.event === 'entry_intent').preset, 'Kharaki');
  assert.deepEqual(JSON.parse(JSON.stringify(rows)), (await f.journal()).trim().split('\n').map(JSON.parse));
  const plan = rows.find(row => row.event === 'exit_plan');
  assert.equal(plan.policy, 'Timed market close');
  assert.equal(plan.plannedHoldMs, 1500);
  assert.equal(rows.at(-1).event, 'trade_terminal');
  assert.deepEqual(events, ['research-test', 'close']);
});

test('previous idle hours allow fresh entries immediately after a verified close', async t => {
  const f = await fixture(t, { startAt: midnight + 2 * hour, instantFill: true });
  await f.runner.candidate(f.entry);
  assert.equal(f.expiresAt(), f.entry.at + 300);
  const at = f.closedAt();
  await f.runner.candidate({ ...f.entry, at });
  assert.equal(f.stats().sent, 2);
  assert.equal(f.stats().closed, 2);
});

test('the 300 ms signal expiry still applies across the old idle boundary', async t => {
  const f = await fixture(t, { startAt: midnight + 2 * hour - 1, instantFill: true });
  const pending = f.runner.candidate(f.entry);
  f.advance(301);
  await pending;
  assert.equal(f.stats().sent, 0);
  assert.match(await f.journal(), /"reason":"entry_expired"/);
});

test('entry does no asynchronous leverage setup and a changed setting cancels dispatch', async t => {
  let ready = false;
  const leveragePlanner = {
    start() {}, stop() {}, updateAccount() {}, valid: () => ready, accountUid: () => '123',
  };
  const f = await fixture(t, { leveragePlanner, instantFill: true });
  await f.runner.candidate(f.entry);
  assert.equal(f.stats().sent, 0);
  ready = true;
  await f.runner.candidate(f.entry);
  assert.equal(f.stats().sent, 1);
  assert.equal(f.stats().closed, 1);
});

test('a planner restriction while busy survives the final trade result and stops new entries', async t => {
  let block;
  const leveragePlanner = {
    start(account, idle, blocked) { block = blocked; }, stop() {}, updateAccount() {},
    valid: () => true, accountUid: () => '123',
  };
  const f = await fixture(t, { leveragePlanner, instantFill: true, onSleep() { block('venue_risk_control'); } });
  await f.runner.candidate(f.entry);
  assert.equal(f.runner.state.status, 'off');
  assert.equal(f.runner.state.lastReason, 'venue_risk_control');
  assert.equal(f.stats().closed, 1);
  await f.runner.candidate({ ...f.entry, at: f.closedAt() });
  assert.equal(f.stats().sent, 1);
});

for (const [draw, hold] of [[0, 1000], [0.5, 1500], [1, 2000]]) {
  for (const [side, filled] of [['buy', 1], ['sell', 2]]) {
    test(side + ' schedules one ' + hold + ' ms market close even without exit quotes', async t => {
      let draws = 0;
      const f = await fixture(t, { side, filled, instantFill: true, ackDelay: 200, updateOffset: 120,
        random: () => { draws++; return draw; }, exitQuote: () => ({ venue: null, reference: null }) });
      await f.runner.candidate(f.entry);
      assert.equal(draws, 1);
      assert.deepEqual(f.stats(), { sent: 1, cancels: 0, closed: 1, open: false });
      assert.equal(f.runner.state.lastReason, 'timed_market_close');
      const rows = (await f.journal()).trim().split('\n').map(JSON.parse);
      const plan = rows.find(row => row.event === 'exit_plan');
      assert.equal(plan.plannedHoldMs, hold);
      assert.equal(plan.openedAt, f.entry.at + 120);
      assert.equal(plan.deadlineAt, f.closedAt());
      assert.equal(f.closedAt(), f.entry.at + 120 + hold);
      assert.equal(rows.find(row => row.event === 'close_intent').quantity, filled);
      assert.equal(f.runner.state.activeExit, null);
    });
  }
}

test('an invalid venue clock falls back to acknowledgement, including delayed verification', async t => {
  for (const verifyDelay of [250, 2400]) {
    const f = await fixture(t, { instantFill: true, ackDelay: 150, updateOffset: -50, verifyDelay });
    await f.runner.candidate(f.entry);
    assert.equal(f.closedAt(), f.entry.at + 150 + Math.max(1000, verifyDelay));
    assert.equal(f.stats().closed, 1);
  }
});

test('draining for a project restart lets the original deadline finish', async t => {
  const f = await fixture(t, { instantFill: true, random: () => 0.5,
    onSleep: (runner, elapsed) => elapsed === 100 && runner.stop({ flatten: false }) });
  await f.runner.candidate(f.entry);
  assert.equal(f.closedAt(), f.entry.at + 1500);
  assert.equal(f.runner.state.status, 'off');
  assert.equal(f.runner.state.lastReason, 'timed_market_close');
});

test('operator flatten can close before the timer', async t => {
  const f = await fixture(t, { instantFill: true, onSleep: runner => runner.stop() });
  await f.runner.candidate(f.entry);
  assert.equal(f.runner.state.lastReason, 'operator_stop');
  assert.equal(f.closedAt() - f.entry.at, 100);
  assert.equal(f.runner.state.status, 'off');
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

test('start and restart ignore existing exposure and the selected tab leverage', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'bitbase-start-'));
  const runner = createBitbaseLive({
    status: async () => ({ symbol: 'btc_usdt', availableMargin: 50, positions: 1, openOrders: 2 }),
    positions: async () => assert.fail('startup queried positions'),
  }, () => null, { directory });
  t.after(async () => { await runner.stop(); await rm(directory, { recursive: true, force: true }); });
  for (let i = 0; i < 2; i++) {
    await runner.start();
    assert.equal(runner.state.status, 'live');
    await runner.stop({ flatten: false });
  }
});
