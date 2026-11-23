import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { createLbankTransport } from './lbank-transport.mjs';

const path = '/cfd/cff/v1/SendOrderInsert';

test('a late order acknowledgement survives the normal transport deadline', async () => {
  let calls = 0;
  const library = {
    async pageApi() {
      calls++;
      await wait(25);
      return { status: 200, body: '{"code":200,"data":{"orderId":"123"}}' };
    },
    takeNetworkTiming: () => null,
  };
  const transport = await createLbankTransport({ library, requestTimeoutMs: 5, orderAckTimeoutMs: 500 });
  const result = await transport.request({ path, method: 'POST' });
  assert.equal(result.data.orderId, '123');
  assert.equal(calls, 1);
});

test('an order with no response still expires without resubmitting', async () => {
  let calls = 0;
  const library = { pageApi() { calls++; return new Promise(() => {}); } };
  const transport = await createLbankTransport({ library, requestTimeoutMs: 5, orderAckTimeoutMs: 15 });
  await assert.rejects(transport.request({ path, method: 'POST' }), /transport_request_timeout/);
  assert.equal(calls, 1);
});
