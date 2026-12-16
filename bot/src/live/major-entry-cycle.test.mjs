import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Strategy } from '../strategy.mjs';
import { countMajorSend, disableFeeMode, enableFeeMode, entryCooldownMultiplier, hourlyMajorDue, updateFeeBalance,
  countGapOrder, deferMajorEntry, ordersPerMajor, prepareMajorEntryCycle, readMajorEntryCycle,
  setMajorOrderCount, verifyMajorEntryExposure } from './major-entry-cycle.mjs';

test('live Fee Mode toggles triple new entry and post-close cooldowns only', () => {
  let cycle = prepareMajorEntryCycle(null);
  const strategy = new Strategy({ journal: async () => {}, now: () => ({ wallMs: 1000, monoMs: 1000 }),
    minAttemptGapMs: 20_000, globalCooldownMs: 60_000, pairCooldownMs: 60_000,
    risk: { entryCooldownMultiplier: () => entryCooldownMultiplier(cycle) } });
  assert.equal(strategy.drawCooldown(strategy.minAttemptGapMs), 20_000);
  cycle = enableFeeMode(cycle, 100);
  assert.equal(strategy.drawCooldown(strategy.minAttemptGapMs), 60_000);
  strategy.recordPositionClose('BTCUSDT');
  assert.equal(strategy.globalCooldownUntil, 181_000);
  assert.equal(strategy.pairCooldownUntil.get('BTCUSDT'), 181_000);
  strategy.cooldownJitter = 0.3;
  strategy.recordPositionClose('BTCUSDT');
  for (const deadline of [strategy.globalCooldownUntil, strategy.pairCooldownUntil.get('BTCUSDT')]) {
    assert.ok(deadline >= 127_000 && deadline <= 235_000);
  }
  const gap = strategy.drawCooldown(strategy.minAttemptGapMs);
  assert.ok(gap >= 42_000 && gap <= 78_000);
  cycle = disableFeeMode(cycle);
  strategy.cooldownJitter = 0;
  assert.equal(strategy.drawCooldown(strategy.minAttemptGapMs), 20_000);
  strategy.recordPositionClose('BTCUSDT');
  assert.equal(strategy.globalCooldownUntil, 61_000);
  assert.equal(strategy.pairCooldownUntil.get('BTCUSDT'), 61_000);
});

test('fee slots use 6–12 minutes on activation, balance changes, gap counts and deferral', async t => {
  const normal = prepareMajorEntryCycle(null);
  const fee = enableFeeMode({ ...normal, count: 9 }, 100);
  const changed = updateFeeBalance({ ...enableFeeMode(normal, 100), count: 3 }, 110, 1000);
  for (const state of [fee, changed]) {
    const [slot] = state.pending;
    assert.ok(slot.at - slot.after >= 360_000 && slot.at - slot.after <= 720_000);
  }
  const ack = { event: 'order_ack', phase: 'open', random: false, status: 'accepted',
    orderId: 'test', ackAt: { wallMs: 1000 } };
  const queued = countGapOrder({ ...enableFeeMode(normal, 100, true), count: 3 }, ack, (min, max) => {
    assert.deepEqual([min, max], [360_000, 720_001]);
    return min;
  });
  assert.equal(queued.pending[0].at, 361_000);
  const deferred = countGapOrder(deferMajorEntry(queued), ack, (min, max) => max - 1);
  assert.equal(deferred.pending[0].at, 721_000);
  const dir = await mkdtemp(join(tmpdir(), 'fee-slots-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'cycle.json');
  for (const state of [queued, deferred, disableFeeMode(deferred)]) {
    await writeFile(path, JSON.stringify(state));
    assert.deepEqual(await readMajorEntryCycle(path), state);
  }
  for (const delay of [119_999, 300_000, 720_001]) {
    await writeFile(path, JSON.stringify({ ...normal, pending: [{ after: 0, at: delay }] }));
    await assert.rejects(readMajorEntryCycle(path), /invalid major-entry/);
  }
});

test('above-target hours top up to two major submissions including gap-scheduled ones', () => {
  const minute = 60_000;
  const fee = enableFeeMode(prepareMajorEntryCycle(null), 100, true);
  const above = updateFeeBalance(fee, 100.01, 0);
  assert.equal(above.ordersPerMajor, 4);
  assert.equal(hourlyMajorDue(above, 100.01, 15 * minute - 1), false);
  assert.equal(hourlyMajorDue(above, 100.01, 15 * minute), true);
  const first = countMajorSend(above, 15 * minute);
  assert.equal(hourlyMajorDue(first, 101, 44 * minute), false);
  assert.equal(hourlyMajorDue(first, 101, 45 * minute), true);
  const second = countMajorSend(first, 45 * minute);
  assert.equal(hourlyMajorDue(second, 101, 59 * minute), false);
  assert.equal(hourlyMajorDue(second, 101, 74 * minute), false);
  assert.equal(hourlyMajorDue(second, 101, 75 * minute), true);
  assert.equal(second.count, fee.count);
  assert.deepEqual(second.pending, fee.pending);
  assert.equal(hourlyMajorDue(first, null, 46 * minute), false);
  assert.equal(hourlyMajorDue(first, 100, 46 * minute), false);
  const below = updateFeeBalance(first, 99, 46 * minute);
  assert.equal(below.feeMode.hour, null);
  assert.equal(countMajorSend(below, 47 * minute), below);
  const resumed = updateFeeBalance(below, 101, 50 * minute);
  assert.deepEqual(resumed.feeMode.hour, { start: 50 * minute, sent: 0 });
  assert.equal(hourlyMajorDue(resumed, 101, 60 * minute), false);
  assert.equal(hourlyMajorDue(disableFeeMode(resumed), 101, 80 * minute), false);
});

test('fee mode captures one target per activation and includes both ten-percent boundaries', () => {
  const normal = setMajorOrderCount(prepareMajorEntryCycle(null), 11);
  const fee = enableFeeMode(normal, 100, true);
  assert.equal(enableFeeMode(fee, 200), fee);
  for (const [balance, count] of [[110, 2], [109.999, 4], [90.001, 4], [90, 8]]) {
    const next = updateFeeBalance(fee, balance);
    assert.equal(next.ordersPerMajor, count);
    assert.equal(next.feeMode.target, 100);
  }
  assert.equal(updateFeeBalance(fee, null), fee);
  assert.deepEqual(disableFeeMode(fee), normal);
  const custom = setMajorOrderCount(fee, 7);
  assert.equal(custom.ordersPerMajor, 4);
  assert.equal(disableFeeMode(custom).ordersPerMajor, 7);
});

test('a shorter fee interval queues one major when the existing counter qualifies', () => {
  const fee = { ...enableFeeMode(prepareMajorEntryCycle(null), 100), count: 3 };
  const next = updateFeeBalance(fee, 111);
  assert.equal(next.count, 0);
  assert.equal(next.pending.length, 1);
  assert.equal(updateFeeBalance(next, 115), next);
  assert.deepEqual(disableFeeMode(next).pending, next.pending);
});

test('old major leverage settings preserve the custom count and pending entries only', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lbank-major-cycle-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'cycle.json');
  const pending = [{ after: 1000, at: 181000 }];
  await writeFile(path, JSON.stringify({ ordersPerMajor: 6, majorLeverage: 45, count: 3, pending }));
  const saved = await readMajorEntryCycle(path);
  assert.deepEqual(saved, { ordersPerMajor: 6, customOrderCount: true, count: 3, pending });
  assert.deepEqual(setMajorOrderCount(saved, 8), { ...saved, ordersPerMajor: 8 });
});

test('only venue-acknowledged gap opens count toward a delayed major entry', () => {
  const initial = prepareMajorEntryCycle(null);
  const ack = { event: 'order_ack', phase: 'open', random: false,
    status: 'accepted', orderId: 'venue-id', ackAt: { wallMs: 1000.5 } };
  for (const ignored of [{ phase: 'close' }, { random: true }, { status: 'unconfirmed' },
    { orderId: null }, { event: 'order_fill' }, { event: 'order_send_attempt' }]) {
    assert.equal(countGapOrder(initial, { ...ack, ...ignored }), initial);
  }

  let state = initial;
  for (let count = 1; count <= 20; count++) {
    state = countGapOrder(state, { ...ack, orderId: String(count) }, (min, max) => {
      assert.deepEqual([min, max], [120_000, 240_001]);
      return 180_000;
    });
    assert.equal(state.count, count % ordersPerMajor);
    assert.equal(state.pending.length, Math.floor(count / ordersPerMajor));
    assert.equal(state.ordersPerMajor, 10);
  }
  assert.deepEqual(state.pending[0], { after: 1000, at: 181_000 });
});

test('the first startup on the ten-order policy clears the old counter and queue only once', () => {
  const previous = { ordersPerMajor: 6, count: 3, pending: [{ after: 1000, at: 181_000 }] };
  const reset = prepareMajorEntryCycle(previous);
  assert.deepEqual(reset, { ordersPerMajor: 10, count: 0, pending: [] });
  const resumed = { ...reset, count: 9 };
  assert.equal(prepareMajorEntryCycle(resumed), resumed);
});

test('a queued major entry re-verifies unknown exposure before proceeding', async () => {
  let account;
  let checks = 0;
  const strategy = {
    exposureState: 'unknown',
    async accountAfterFailure(symbol) {
      assert.equal(symbol, 'SOLUSDT');
      checks++;
      return account;
    },
    markExposureReady(reason) {
      assert.equal(reason, 'major_entry_account_verified');
      this.exposureState = 'ready';
    },
  };
  for (account of [null, { flat: false, openOrderCount: 0 }, { flat: true, openOrderCount: 1 }]) {
    assert.equal(await verifyMajorEntryExposure(strategy, 'SOLUSDT'), false);
    assert.equal(strategy.exposureState, 'unknown');
  }
  account = { flat: true, openOrderCount: 0 };
  assert.equal(await verifyMajorEntryExposure(strategy, 'SOLUSDT'), true);
  assert.equal(strategy.exposureState, 'ready');
  assert.equal(checks, 4);
});

test('deferring a major entry adds orders before and after it is queued', () => {
  const ack = { event: 'order_ack', phase: 'open', random: false,
    status: 'accepted', orderId: 'venue-id', ackAt: { wallMs: 2000 } };
  const count = state => countGapOrder(state, ack, () => 180_000);
  let state = deferMajorEntry({ ...prepareMajorEntryCycle(null), count: 9 });
  state = count(state);
  assert.equal(state.count, 10);
  assert.equal(state.pending.length, 0);
  state = count(state);
  assert.equal(state.count, 0);
  assert.equal(state.extraOrders, undefined);
  state = deferMajorEntry(deferMajorEntry(state));
  assert.equal(state.pending[0].ordersRemaining, 2);
  state = count(state);
  assert.equal(state.pending[0].ordersRemaining, 1);
  state = countGapOrder(state, { ...ack, ackAt: { wallMs: 5000 } }, () => 180_000);
  assert.deepEqual(state.pending, [{ after: 5000, at: 185_000 }]);
  assert.equal(state.count, 0);
});
