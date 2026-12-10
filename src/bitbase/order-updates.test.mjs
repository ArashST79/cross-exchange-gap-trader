import test from 'node:test';
import assert from 'node:assert/strict';
import { createOrderUpdates } from './order-updates.mjs';
import { reconcileLimitEntry } from './entry-reconciliation.mjs';

const symbol = 'br_usdt', orderId = '694360383845175680';
const frame = (overrides = {}) => ({ response: { payloadData: JSON.stringify({
  topic: 'order', event: 'order', data: { symbol, orderId, state: 'CANCELED', origQty: '234',
    executedQty: '0', version: 3, createdTime: 1000, updatedTime: 2078, ...overrides },
}) } });

const ioc = { symbol, orderId, side: 'sell', quantity: 290, nativeIoc: true };
const partial = { orderId, state: 'PARTIALLY_CANCELED', quantity: 290, filled: 43, fillPrice: 0.02182 };

test('a partial IOC cancellation settles the filled quantity without another cancel', async () => {
  let cancels = 0, reads = 0;
  const result = await reconcileLimitEntry({
    async orderDetail() { reads++; return partial; },
    async cancel() { cancels++; },
  }, ioc, { sleep: async () => {} });
  assert.deepEqual(result, { ...partial, source: 'order_detail' });
  assert.equal(cancels, 0);
  assert.equal(reads, 1);
});

test('a private partial cancellation needs a matching position when the price is missing', async () => {
  const updates = createOrderUpdates();
  updates.receive(frame({ state: 'PARTIALLY_CANCELED', origQty: '290', executedQty: '43' }));
  const result = await reconcileLimitEntry({
    orderUpdate: updates.get,
    async orderDetail() { throw Error('unavailable'); },
    async positions() { return [{ symbol, side: 'SHORT', quantity: 43, entryPrice: 0.02182 }]; },
  }, ioc, { sleep: async () => {} });
  assert.equal(result.source, 'private_websocket_position');
  assert.equal(result.filled, 43);
  assert.equal(result.fillPrice, 0.02182);
});

test('a late history response survives a faster stale detail response and a timer', async () => {
  let answer, reads = 0, now = 0;
  const result = await reconcileLimitEntry({
    async orderDetail() { return { ...partial, state: 'PARTIALLY_FILLED' }; },
    orders() { reads++; return new Promise(resolve => { answer = resolve; }); },
  }, { ...ioc, cancelAfterMs: 60_000 }, {
    clock: () => now,
    sleep: async ms => {
      now += ms;
      if (answer && ms === 250) answer({ rows: [{ ...partial, symbol, source: 'order_history' }] });
    },
  });
  assert.equal(result.source, 'order_history');
  assert.equal(result.filled, 43);
  assert.equal(reads, 1);
});

test('ambiguous partial cancellations and resting partial fills cannot be mistaken for final fills', async () => {
  for (const changes of [{ filled: 0 }, { filled: 290 }, { fillPrice: null }, { state: 'PARTIALLY_FILLED' }]) {
    let now = 0;
    await assert.rejects(reconcileLimitEntry({
      async orderDetail() { return { ...partial, ...changes }; },
    }, { ...ioc, cancelAfterMs: 60_000 }, { clock: () => now, sleep: async ms => { now += ms; } }),
    /entry outcome unresolved/);
  }
});

test('a private cancel update settles the exact order even when the REST endpoint is stale', async () => {
  const updates = createOrderUpdates();
  let cancels = 0, reads = 0;
  const result = await reconcileLimitEntry({
    orderUpdate: updates.get,
    async cancel() {
      cancels++;
      updates.receive(frame({ orderId: '999' }));
      updates.receive(frame());
      updates.receive(frame({ version: 2, state: 'NEW' }));
      return new Promise(() => {});
    },
    async orderDetail() { reads++; throw Error('order detail unavailable'); },
  }, { symbol, orderId, quantity: 234 }, { sleep: async () => {} });
  assert.equal(cancels, 1);
  assert.equal(reads, 0);
  assert.equal(result.orderId, orderId);
  assert.equal(result.state, 'CANCELED');
  assert.equal(result.filled, 0);
  assert.equal(result.source, 'private_websocket');
});

test('a private fill without a price uses the matching verified position', async () => {
  const updates = createOrderUpdates();
  updates.receive(frame({ state: 'FILLED', executedQty: '234' }));
  const result = await reconcileLimitEntry({
    orderUpdate: updates.get,
    async cancel() { assert.fail('the private update already confirmed the full fill'); },
    async orderDetail() { throw Error('order detail unavailable'); },
    async positions() { return [{ symbol, side: 'SHORT', quantity: 234, entryPrice: 0.381 }]; },
  }, { symbol, orderId, quantity: 234, side: 'sell' }, { sleep: async () => {} });
  assert.equal(result.fillPrice, 0.381);
  assert.equal(result.source, 'private_websocket_position');
});

test('order history verifies an exact cancellation when the detail call stalls', async () => {
  const result = await reconcileLimitEntry({
    async cancel() {},
    orderDetail: () => new Promise(() => {}),
    async orders() {
      return { rows: [
        { symbol, orderId: '999', state: 'CANCELED', quantity: 234, filled: 0 },
        { symbol, orderId, state: 'CANCELED', quantity: 234, filled: 0, source: 'order_history' },
      ] };
    },
  }, { symbol, orderId, quantity: 234 }, { sleep: async () => {} });
  assert.equal(result.orderId, orderId);
  assert.equal(result.source, 'order_history');
});
