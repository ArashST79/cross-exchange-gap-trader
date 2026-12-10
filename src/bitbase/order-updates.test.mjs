import test from 'node:test';
import assert from 'node:assert/strict';
import { createOrderUpdates } from './order-updates.mjs';
import { reconcileLimitEntry } from './entry-reconciliation.mjs';

const symbol = 'br_usdt', orderId = '694360383845175680';
const frame = (overrides = {}) => ({ response: { payloadData: JSON.stringify({
  topic: 'order', event: 'order', data: { symbol, orderId, state: 'CANCELED', origQty: '234',
    executedQty: '0', version: 3, createdTime: 1000, updatedTime: 2078, ...overrides },
}) } });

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

test('a direct private update wakes reconciliation before a pending REST lookup', async () => {
  const updates = createOrderUpdates();
  const result = await reconcileLimitEntry({
    orderUpdate: updates.get,
    waitForOrderUpdate: updates.waitForNew,
    orderDetail: () => {
      setImmediate(() => updates.receive(frame({ state: 'PARTIALLY_CANCELED', executedQty: '7', avgPrice: '0.381' })));
      return new Promise(() => {});
    },
  }, { symbol, orderId, quantity: 234, nativeIoc: true }, { sleep: () => new Promise(() => {}) });
  assert.equal(result.source, 'private_websocket');
  assert.equal(result.filled, 7);
});
