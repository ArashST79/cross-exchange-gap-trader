import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { countGapOrder, deferMajorEntry, ordersPerMajor, prepareMajorEntryCycle, readMajorEntryCycle,
  setMajorOrderCount, verifyMajorEntryExposure } from './major-entry-cycle.mjs';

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
