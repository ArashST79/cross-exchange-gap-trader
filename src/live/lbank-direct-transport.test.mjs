import test from 'node:test';
import assert from 'node:assert/strict';
import { createLbankTransport } from './lbank-transport.mjs';
import { SEND, ORDERS } from './lbank-broker.mjs';

test('LBank sizing reads spendable futures balance from the order panel', async () => {
  const library = { pageRun: async code => new Function('document', code)({
    body: { innerText: 'Margin balance:\n77.63 USDT\nAvailable balance: 55.12 USDT' },
  }) };
  const transport = await createLbankTransport({ library });
  assert.equal(await transport.marginBalance(), 55.12);
  library.pageRun = async code => new Function('document', code)({
    body: { innerText: 'Margin balance:\n77.63 USDT' },
  });
  assert.equal(await transport.marginBalance(), null);
});

test('only order submissions leave through Node in direct mode', async () => {
  const body = { InstrumentID: 'BTCUSDT', Volume: 0.01 };
  const calls = [];
  let sessionReads = 0;
  const library = {
    warmPage: async () => {},
    closePage: async () => {},
    readSigningSession: async () => {
      sessionReads++;
      return { headers: { 'ex-token': 'fixture' }, userAgent: 'fixture-agent', origin: 'https://www.lbank.com' };
    },
    signSessionRequest: (session, path, method) => {
      assert.equal(path, SEND);
      assert.equal(method, 'POST');
      return session;
    },
    pageApi: async (path, method) => {
      calls.push(['browser', path, method]);
      return { status: 200, body: JSON.stringify({ code: 200, data: [] }) };
    },
    takeNetworkTiming: () => null,
  };
  const transport = await createLbankTransport({ library, directOrders: true,
    fetchOrder: async (url, request) => {
      calls.push(['node', new URL(url).pathname, request.method]);
      assert.deepEqual(JSON.parse(request.body), body);
      assert.equal(request.headers['ex-token'], 'fixture');
      assert.equal(request.redirect, 'error');
      return new Response(JSON.stringify({ code: 200, data: { OrderID: '1' } }));
    },
  });
  await transport.warm();
  assert.equal((await transport.request({ path: SEND, method: 'POST', body })).data.OrderID, '1');
  assert.equal(sessionReads, 1);
  assert.equal((await transport.request({ path: ORDERS, gapMs: 0 })).code, 200);
  assert.deepEqual(calls, [['node', SEND, 'POST'], ['browser', ORDERS, 'GET']]);
  await transport.close();
});

test('a late signature cannot send after the submission deadline', async () => {
  let finishSigning, sends = 0;
  const transport = await createLbankTransport({
    directOrders: true, orderAckTimeoutMs: 5,
    library: { readSigningSession: () => new Promise(resolve => { finishSigning = resolve; }) },
    fetchOrder: async () => { sends++; },
  });
  await assert.rejects(transport.request({ path: SEND, method: 'POST' }), /transport_request_timeout/);
  finishSigning({});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sends, 0);
});
