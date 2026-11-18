import assert from 'node:assert/strict';
import test from 'node:test';
import { open } from './bitunix-lib.mjs';

const orderId = '2122639096119394304';
const order = { symbol: 'ETHUSDT', side: 2, price: '1800.25', amount: '0.003' };
const rows = records => ({ code: 0, data: { records } });
const orderRow = (orderStatus, dealAmount) => ({
  ...order, orderId, orderStatus, dealAmount,
});
const deal = (dealId, amount) => ({ orderId, dealId, amount, price: '1794.66' });

async function mockClient({
  submit = { code: 0, data: { orderId } },
  history = rows([]),
  deals = rows([]),
  sessionError,
} = {}) {
  let writes = 0;
  let sessionReads = 0;
  const client = await open({
    connectBrowser: async () => ({
      attachPage: async () => {},
      evaluate: async (expression, isFetch) => {
        if (!isFetch) {
          sessionReads++;
          if (sessionError) throw sessionError;
          return JSON.stringify({ userid: 'fixture' });
        }
        let body;
        if (expression.includes('/order/limit"') || expression.includes('/order/market"')) {
          writes++;
          if (submit instanceof Error) throw submit;
          body = submit;
        } else if (expression.includes('/order/history?')) {
          body = history;
        } else if (expression.includes('/order/deals/page?')) {
          body = deals;
        } else if (expression.includes('/order/pending/page?')) {
          body = rows([]);
        } else {
          throw new Error('Unexpected mocked request');
        }
        return JSON.stringify({ status: 200, ms: 1, body });
      },
    }),
  });
  return { client, writes: () => writes, sessionReads: () => sessionReads };
}

const ambiguous = [
  ['lost ack with empty history', new Error('lost ack'), rows([]), true],
  ['lost ack with an HTTP 200 application error', new Error('lost ack'), { code: 10005 }, false],
  ['lost ack with malformed history', new Error('lost ack'), { code: 0, data: {} }, false],
  ['lost ack with a matching order shape', new Error('lost ack'), rows([orderRow('FILLED', '0.003')]), true],
  ['rate-limited write', { code: 110006 }, rows([]), true],
  ['success response without a venue order ID', { code: 0, data: {} }, rows([]), true],
];

test('browser timeout during session preparation never dispatches an order', async () => {
  const { client, writes } = await mockClient({ sessionError: new Error('browser session lookup timed out') });
  const result = await client.submitIoc(order);
  assert.equal(writes(), 0);
  assert.equal(result.notSent, true);
  assert.equal(result.ackMs, undefined);
  assert.equal(result.transportError, 'browser session lookup timed out');
});

test('the browser drops a queued IOC before fetch if its dispatch deadline passed', async () => {
  let fetches = 0;
  let submittedBody;
  let browserTime = 1001;
  const client = await open({
    connectBrowser: async () => ({
      attachPage: async () => {},
      evaluate: async (expression, isFetch) => {
        if (!isFetch) return JSON.stringify({ userid: 'fixture' });
        return Function('Date', 'performance', 'fetch', 'return ' + expression)(
          { now: () => browserTime },
          { now: () => 0, timeOrigin: 0 },
          async (url, options) => {
            fetches++;
            assert.ok(url.endsWith('/order/limit'));
            submittedBody = JSON.parse(options.body);
            return { status: 200, text: async () => JSON.stringify({ code: 0, data: { orderId } }) };
          },
        );
      },
    }),
  });
  const params = { ...order, effectType: 1, ackOnly: true,
    beforeSend: () => ({ ...order, stopLossPrice: '1775.40', fetchDeadlineMs: 1000 }) };
  const expired = await client.submitLimitEntry(params);
  assert.equal(expired.notSent, true);
  assert.equal(expired.deadlineExpired, true);
  assert.equal(fetches, 0);
  browserTime = 999;
  const accepted = await client.submitLimitEntry(params);
  assert.equal(accepted.orderId, orderId);
  assert.equal(fetches, 1);
  assert.equal(submittedBody.stopLossPrice, '1775.40');
  assert.equal(submittedBody.effectType, 1);
  assert.equal(submittedBody.stopLossType, 2);
  assert.equal(submittedBody.slOrderPrice, undefined);
});

test('rate limiting does not cause a blind repeat of a GTC entry', async () => {
  const { client, writes } = await mockClient({ submit: { code: 110006 } });
  const result = await client.submitLimitEntry({ ...order, effectType: 1, ackOnly: true });
  assert.equal(result.accepted, false);
  assert.equal(writes(), 1);
});

test('scheduled market entry sends the refreshed amount and stop without a limit price', async () => {
  let payload;
  const client = await open({
    connectBrowser: async () => ({
      attachPage: async () => {},
      evaluate: async (expression, isFetch) => {
        if (!isFetch) return JSON.stringify({ userid: 'fixture' });
        return Function('fetch', 'return ' + expression)(async (url, options) => {
          assert.ok(url.endsWith('/order/market'));
          payload = JSON.parse(options.body);
          return { status: 200, text: async () => JSON.stringify({ code: 0, data: { orderId } }) };
        });
      },
    }),
  });
  const response = await client.submitMarketEntry({ ...order, ackOnly: true,
    beforeSend: () => ({ price: '1800.00', amount: '0.004', stopLossPrice: '1783.00' }) });
  assert.equal(response.orderId, orderId);
  assert.equal(payload.amount, '0.004');
  assert.equal(payload.frontAmount, '0.004');
  assert.equal(payload.price, undefined);
  assert.equal(payload.effectType, undefined);
  assert.equal(payload.stopLossPrice, '1783.00');
});

test('warm IOC reuses browser session and skipped rechecks spend no request pacing', async () => {
  const { client, writes, sessionReads } = await mockClient({
    history: rows([orderRow('CANCELED', '0')]),
  });
  const skipped = await client.submitIoc({ ...order, beforeSend: () => false });
  assert.equal(skipped.notSent, true);
  assert.equal(writes(), 0);
  const result = await client.submitIoc(order);
  assert.equal(result.pacingMs, 0);
  assert.equal(writes(), 1);
  assert.equal(sessionReads(), 1);
});

for (const [name, submit, history, historyOk] of ambiguous) {
  test(name, async () => {
    const { client, writes } = await mockClient({ submit, history });
    const result = await client.submitIoc(order);
    assert.equal(writes(), 1);
    assert.equal(result.reconcile.ok, historyOk);
    assert.equal(result.safeToRetry, false);
    assert.equal(result.reconcile.safeToRetry, false);
    assert.equal(result.uncertain, true);
    assert.equal(result.filledAmount, null);
    assert.equal(result.noFill, false);
  });
}

test('terminal full fill with delayed deal rows still exposes the filled quantity', async () => {
  const { client } = await mockClient({ history: rows([orderRow('FILLED', '0.003')]) });
  const result = await client.submitIoc(order);
  assert.equal(result.settled, true);
  assert.equal(result.filledAmount, 0.003);
  assert.equal(result.noFill, false);
  assert.equal(result.fillDetailsComplete, false);
});

test('settlement uses the amount refreshed immediately before dispatch', async () => {
  const { client } = await mockClient({
    history: rows([{ ...orderRow('FILLED', '0.002'), amount: '0.002' }]),
  });
  const result = await client.submitIoc({
    ...order, beforeSend: () => ({ price: '1801.00', amount: '0.002' }),
  });
  assert.equal(result.orderAmount, 0.002);
  assert.equal(result.filledAmount, 0.002);
  assert.equal(result.partial, false);
});

test('FILLED with matching venue order quantity can settle when history omits dealAmount', async () => {
  const { client } = await mockClient({ history: rows([orderRow('FILLED')]) });
  const result = await client.submitIoc(order);
  assert.equal(result.settled, true);
  assert.equal(result.filledAmount, 0.003);
});

test('terminal partial uses cumulative exposure and deduplicates available deals', async () => {
  const first = deal('101', '0.001');
  const { client } = await mockClient({
    history: rows([orderRow('CANCELED', '0.002')]),
    deals: rows([first, first, { ...deal('102', '0.003'), orderId: '998' }]),
  });
  const result = await client.submitIoc(order);
  assert.equal(result.settled, true);
  assert.equal(result.partial, true);
  assert.equal(result.noFill, false);
  assert.equal(result.filledAmount, 0.002);
  assert.equal(result.observedFilledAmount, 0.001);
  assert.equal(result.fills.length, 1);
  assert.equal(result.fillDetailsComplete, false);
  assert.equal(result.respectsLimit, null);
});

test('an exact canceled IOC with zero cumulative quantity is a confirmed no-fill', async () => {
  const { client } = await mockClient({ history: rows([orderRow('CANCELED', '0')]) });
  const result = await client.submitIoc(order);
  assert.equal(result.settled, true);
  assert.equal(result.filledAmount, 0);
  assert.equal(result.noFill, true);
});

for (const [name, history, deals] of [
  ['empty history', rows([])],
  ['canceled without cumulative quantity', rows([orderRow('CANCELED')])],
  ['nonterminal partial', rows([orderRow('PART_FILLED', '0.001')])],
  ['canceled zero conflicts with a deal', rows([orderRow('CANCELED', '0')]), rows([deal('101', '0.001')])],
  ['filled status conflicts with cumulative zero', rows([orderRow('FILLED', '0')])],
]) {
  test(name + ' remains unresolved after polling', async () => {
    const { client } = await mockClient({ history, deals });
    const result = await client.submitIoc({ ...order, fillTimeoutMs: 80 });
    assert.equal(result.unresolved, true);
    assert.equal(result.filledAmount, null);
    assert.equal(result.noFill, false);
  });
}

test('exact-ID lookup stays uncertain on an empty result or application error', async () => {
  for (const history of [rows([]), { code: 10005 }]) {
    const { client, writes } = await mockClient({ history });
    const result = await client.reconcile({ orderId });
    assert.equal(result.failed, history.code !== 0);
    assert.equal(result.exists, false);
    assert.equal(result.uncertain, true);
    assert.equal(result.safeToRetry, false);
    assert.equal(writes(), 0);
  }
});
