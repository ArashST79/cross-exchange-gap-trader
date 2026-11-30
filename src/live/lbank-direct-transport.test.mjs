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

test('warm-up routes the first submissions through the browser before switching to node', async () => {
  const calls = [];
  const library = {
    warmPage: async () => {}, closePage: async () => {},
    readSigningSession: async () => ({ headers: { 'ex-token': 'fixture' }, userAgent: 'ua',
      origin: 'https://www.lbank.com' }),
    signSessionRequest: session => session,
    pageApi: async (path, method) => {
      calls.push(['browser', path]);
      return { status: 200, body: JSON.stringify({ code: 200, data: { OrderSysId: '9' } }) };
    },
    takeNetworkTiming: () => null,
  };
  const transport = await createLbankTransport({
    directOrders: true, directAfterEntries: 2, library,
    fetchOrder: async (url, request) => {
      calls.push(['node', new URL(url).pathname]);
      return new Response(JSON.stringify({ code: 200, data: { OrderID: '10' } }));
    },
  });
  // First two order submissions ride the browser; queries never count.
  await transport.request({ path: SEND, method: 'POST', body: {} });
  await transport.request({ path: ORDERS, gapMs: 0 });
  await transport.request({ path: SEND, method: 'POST', body: {} });
  assert.deepEqual(calls, [['browser', SEND], ['browser', ORDERS], ['browser', SEND]]);
  // The third submission leaves through node fetch from then on.
  await transport.request({ path: SEND, method: 'POST', body: {} });
  assert.equal(calls.at(-1)[0], 'node');
});

test('with direct h2, only orders leave through node and queries keep using the browser', async () => {
  const calls = [];
  let sessionReads = 0;
  const signedSession = {
    headers: { 'Content-Type': 'application/json', 'Accept-language': 'fa',
      'ex-token': 'fixture', 'ex-device-id': 'd1', 'ex-client-version-code': '20251120',
      'ex-client-source': 'WEB', 'ex-client-type': 'WEB' },
    userAgent: 'Mozilla/5.0 fixture', origin: 'https://www.lbank.com',
    referer: 'https://www.lbank.com/futures/',
    uaData: { brands: [{ brand: 'Google Chrome', version: '157' }], mobile: false, platform: 'Windows' },
  };
  const library = {
    warmPage: async () => {},
    closePage: async () => {},
    readSigningSession: async () => { sessionReads++; return signedSession; },
    signSessionRequest: session => session,
    pageApi: async (path, method) => {
      calls.push(['browser', path, method]);
      return { status: 200, body: JSON.stringify({ code: 200, data: [] }) };
    },
    takeNetworkTiming: () => null,
  };
  const h2Calls = [];
  const h2Client = {
    warm: async () => {},
    close: async () => {},
    post: async ({ path, headers, body }) => {
      calls.push(['h2', path, headers]);
      h2Calls.push(headers);
      assert.equal(JSON.parse(body).InstrumentID, 'BTCUSDT');
      return { status: 200, body: JSON.stringify({ code: 200, data: { OrderID: 'h2' } }), protocol: 'h2',
        timing: { response_body_ms: 1 } };
    },
  };
  const transport = await createLbankTransport({
    directOrders: true, directH2: true, library, h2Client,
  });
  await transport.warm();
  assert.equal((await transport.request({ path: SEND, method: 'POST', body: { InstrumentID: 'BTCUSDT', Volume: 0.01 } })).data.OrderID, 'h2');
  assert.equal((await transport.request({ path: ORDERS, gapMs: 0 })).code, 200);
  assert.deepEqual(calls.map(call => [call[0], call[1]]),
    [['h2', SEND], ['browser', ORDERS]], 'order submissions leave through h2, queries through the browser');
  // Chrome-lookalike header block in a stable order.
  const keys = Object.keys(h2Calls[0]);
  assert.equal(keys[0], 'content-type');
  assert.ok(keys.includes('sec-ch-ua'));
  assert.equal(h2Calls[0]['sec-ch-ua'], '"Google Chrome";v="157"');
  assert.equal(h2Calls[0]['sec-ch-ua-mobile'], '?0');
  assert.equal(h2Calls[0]['sec-ch-ua-platform'], '"Windows"');
  assert.equal(h2Calls[0]['sec-fetch-site'], 'cross-site');
  assert.equal(keys.at(-1), 'user-agent');
  for (const key of keys) assert.equal(key, key.toLowerCase());
  // Timing keeps the broker's expected field names.
  const timed = await transport.request({ path: SEND, method: 'POST', body: { InstrumentID: 'BTCUSDT', Volume: 0.01 } });
  for (const key of ['auth_sign_ms', 'fetch_started_wall_ms', 'fetch_to_headers_ms', 'response_body_ms', 'node_total_ms']) {
    assert.equal(typeof timed.timing[key], 'number');
  }
  assert.equal(timed.timing.direct_h2, true);
  await transport.close();
});
