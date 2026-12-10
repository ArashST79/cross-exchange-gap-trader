import test from 'node:test';
import assert from 'node:assert/strict';
import { traceOrderLatency } from './order-latency.mjs';

test('the trace matches only the intended form submission and reports Chrome timing', () => {
  const handlers = new Map();
  let now = 100;
  const trace = traceOrderLatency({ on(name, fn) { handlers.set(name, fn); return () => handlers.delete(name); } },
    { symbol: 'hmstr_usdt', side: 'long', price: 0.000145, quantity: 94 }, () => now);
  const send = handlers.get('Network.requestWillBeSent');
  const request = { url: 'https://www.bitbase.com/fapi/trade/v1/order/create', method: 'POST',
    postData: 'symbol=hmstr_usdt&price=0.000145&origQty=94&orderType=LIMIT&orderSide=BUY' };
  send({ requestId: 'wrong', request: { ...request, postData: request.postData.replace('94', '95') }, timestamp: 1 });
  assert.equal(trace.read(), null);
  now = 130;
  send({ requestId: 'right', request, timestamp: 1 });
  now = 390;
  handlers.get('Network.responseReceived')({ requestId: 'right', timestamp: 1.26,
    response: { protocol: 'h3', connectionReused: true,
      timing: { requestTime: 1, sendStart: 4, sendEnd: 6, receiveHeadersStart: 257 } } });
  now = 400;
  assert.deepEqual(trace.read(), { transportToRequestObservedMs: 30, requestToHeadersMs: 260,
    requestToHttpSendMs: 4, httpSendEndToFirstHeaderMs: 251, headersObservedToAckMs: 10,
    connectionReused: true, protocol: 'h3' });
  trace.stop();
  assert.equal(handlers.size, 0);
});
