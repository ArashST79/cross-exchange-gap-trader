import test from 'node:test';
import assert from 'node:assert/strict';
import { LbankFuturesBroker } from './lbank-broker.mjs';
import { FixtureExchange, fakeClock } from './fixtures.mjs';

const authorization = { approved: true,
  scope: { symbols: ['BTCUSDT'], maxBaseQuantity: 100, maxOrderNotionalUsdt: 1e6,
    maxTotalNotionalUsdt: 1e6, leveragePolicy: 'accept_current' },
  grants: { submitOrders: true, cancelOrders: true, setLeverage: true } };
const order = { clientOrderId: 'test-order', symbol: 'BTCUSDT', side: 'buy',
  price: 100, quantity: 1, phase: 'open', orderKind: 'ioc', reduceOnly: false };
const rules = { priceTick: 0.1, volumeTick: 0.1, minOrderVolume: 0.1, volumeMultiple: 1 };
const reply = data => ({ status: 200, code: 200, data });
const setup = (transport, extra = {}) => {
  const rows = [];
  const broker = new LbankFuturesBroker({ transport, authorization, volumeMultiple: 1,
    journal: async row => rows.push(row), ...extra });
  return { broker, rows };
};

test('concurrent rule refreshes share one read, and a mutation invalidates an in-flight rule cache write', async () => {
  let reads = 0, resolveRead;
  const pending = new Promise(resolve => { resolveRead = resolve; });
  const { broker } = setup({ request: async ({ method }) => {
    if (method === 'POST') return reply({});
    reads++;
    return pending;
  } });
  const first = broker.rules('BTCUSDT');
  const second = broker.rules('BTCUSDT', { refresh: true });
  assert.equal(reads, 1);
  await broker.setLeverage('BTCUSDT', 20);
  resolveRead(reply(rules));
  assert.deepEqual(await first, await second);
  assert.equal(broker.cachedRules('BTCUSDT'), null);
});

test('concurrent fill lookups coalesce but a later lookup still observes new fills', async () => {
  let calls = 0, release;
  const wait = new Promise(resolve => { release = resolve; });
  const trades = [{ TradeID: 't1', OrderSysID: 'o1', InstrumentID: 'BTCUSDT',
    Volume: 0.4, Price: 100, Fee: 0.01, TradeTime: 1 }];
  const { broker } = setup({ request: async () => {
    calls++;
    await wait;
    return reply({ data: [...trades] });
  } });
  const a = broker.fillsForOrder('o1', { symbol: 'BTCUSDT' });
  const b = broker.fillsForOrder('o1', { symbol: 'BTCUSDT' });
  release();
  assert.deepEqual(await a, await b);
  assert.equal(calls, 1);
  trades.push({ ...trades[0], TradeID: 't2', Volume: 0.6 });
  const later = await broker.fillsForOrder('o1', { symbol: 'BTCUSDT' });
  assert.equal(calls, 2);
  assert.equal(later.fills.length, 2);
  assert.equal(later.fills.reduce((sum, fill) => sum + fill.quantity, 0), 1);
  assert.equal(later.complete, true);
});

for (const finishReadFirst of [true, false]) {
  test(`a rule read begun during leverage mutation cannot survive settlement (read first: ${finishReadFirst})`, async () => {
    let releaseWrite, releaseRead, markWriteStarted, reads = 0;
    const write = new Promise(resolve => { releaseWrite = resolve; });
    const read = new Promise(resolve => { releaseRead = resolve; });
    const writeStarted = new Promise(resolve => { markWriteStarted = resolve; });
    const { broker } = setup({ request: async ({ method }) => {
      if (method === 'POST') { markWriteStarted(); return write; }
      reads++;
      return reads === 1 ? read : reply(rules);
    } });
    const mutation = broker.setLeverage('BTCUSDT', 20);
    await writeStarted;
    const overlapping = broker.rules('BTCUSDT');
    if (finishReadFirst) {
      releaseRead(reply(rules));
      await overlapping;
    }
    releaseWrite(reply({}));
    await mutation;
    assert.equal(broker.cachedRules('BTCUSDT'), null);
    const fresh = broker.rules('BTCUSDT');
    assert.equal(reads, 2, 'post-ack lookup must not share a pre-ack read');
    if (!finishReadFirst) releaseRead(reply({ ...rules, maxOrderVolume: 5 }));
    await overlapping;
    await fresh;
    assert.equal(broker.cachedRules('BTCUSDT').maxVolume, null,
      'late stale response must not overwrite the newer rule cache');
  });
}

test('a fill lookup begun during a send is not shared by post-ack reconciliation', async () => {
  let releaseWrite, releaseRead, markWriteStarted, reads = 0;
  const write = new Promise(resolve => { releaseWrite = resolve; });
  const read = new Promise(resolve => { releaseRead = resolve; });
  const writeStarted = new Promise(resolve => { markWriteStarted = resolve; });
  const { broker } = setup({ request: async ({ method }) => {
    if (method === 'POST') { markWriteStarted(); return write; }
    reads++;
    return reads === 1 ? read : reply({ data: [] });
  } });
  const mutation = broker.submitIoc(order);
  await writeStarted;
  const overlapping = broker.fillsForOrder('o1', { symbol: 'BTCUSDT' });
  releaseWrite(reply({ orderSysID: 'o1' }));
  await mutation;
  const fresh = broker.fillsForOrder('o1', { symbol: 'BTCUSDT' });
  assert.equal(reads, 2);
  releaseRead(reply({ data: [] }));
  await Promise.all([overlapping, fresh]);
});

test('leverage setup skips a redundant write only when both directions are verified', async () => {
  const exchange = new FixtureExchange({ volumeMultiple: 1 });
  const { broker } = setup(exchange.transport);
  const ready = [{ InstrumentID: 'BTCUSDT', PosiDirection: '0', Leverage: 20 },
    { InstrumentID: 'BTCUSDT', PosiDirection: '1', Leverage: 20 }];
  assert.equal((await broker.ensureLeverage('BTCUSDT', 20, { positions: ready })).changed, false);
  assert.equal(exchange.requests.length, 0);
  assert.equal((await broker.ensureLeverage('BTCUSDT', 20, { positions: [ready[0]] })).changed, true);
  assert.equal(exchange.requests.filter(row => row.kind === 'leverage').length, 1);
  assert.equal((await broker.ensureLeverage('BTCUSDT', 20,
    { positions: [{ InstrumentID: 'BTCUSDT', longLeverage: 20, shortLeverage: 20 }] })).changed, false);
});

test('leverage skip preserves authorization and actual changes invalidate cached limits', async () => {
  const exchange = new FixtureExchange({ volumeMultiple: 1 });
  const { broker } = setup(exchange.transport);
  const rows = [{ InstrumentID: 'ETHUSDT', longLeverage: 20, shortLeverage: 20 }];
  await assert.rejects(broker.ensureLeverage('ETHUSDT', 20, { positions: rows }),
    error => error.code === 'authorization_symbol_mismatch');
  await broker.rules('BTCUSDT');
  assert.ok(broker.cachedRules('BTCUSDT'));
  await broker.setLeverage('BTCUSDT', 20);
  assert.equal(broker.cachedRules('BTCUSDT'), null);
});

test('a restriction discovered while journaling prevents an opening send but not a reduce-only close', async () => {
  let restricted = false;
  const guard = { assertCanOpen() {
    if (restricted) throw Object.assign(new Error('venue_entries_restricted'),
      { code: 'venue_entries_restricted', definitive: true, entryNotSent: true });
  }, async observe() {} };
  const exchange = new FixtureExchange({ volumeMultiple: 1 });
  const { broker } = setup(exchange.transport, { entryGuard: guard,
    journal: async row => { if (row.event === 'order_send_attempt') restricted = true; } });
  await assert.rejects(broker.submitIoc(order), error => error.entryNotSent === true);
  assert.equal(exchange.sends().length, 0);
  const close = await broker.submitIoc({ ...order, clientOrderId: 'test-close', side: 'sell',
    phase: 'close_stop', reduceOnly: true, orderKind: 'market', stopLoss: true });
  assert.equal(close.accepted, true);
  assert.equal(exchange.sends().length, 1);
});

test('scheduler refusal before send stays definitive instead of becoming an ambiguous submission', async () => {
  const { broker, rows } = setup({ async request() {
    throw Object.assign(new Error('request_budget_unavailable'),
      { code: 'request_budget_unavailable', entryNotSent: true, definitive: true });
  } });
  await assert.rejects(broker.submitIoc(order), error =>
    error.entryNotSent === true && error.definitive === true && error.code === 'request_budget_unavailable');
  assert.equal(rows.find(row => row.event === 'order_send_returned').reason, 'request_budget_unavailable');
});

test('shutdown during the journal await blocks a new entry while leaving protective closes available', async () => {
  let stopping = false;
  const exchange = new FixtureExchange({ volumeMultiple: 1 });
  const { broker } = setup(exchange.transport, {
    journal: async row => { if (row.event === 'order_send_attempt') stopping = true; },
    beforeEntrySend() {
      if (stopping) throw Object.assign(new Error('runner_stopping'),
        { code: 'runner_stopping', definitive: true, entryNotSent: true });
    },
  });
  await assert.rejects(broker.submitIoc(order), error => error.entryNotSent && error.code === 'runner_stopping');
  assert.equal(exchange.sends().length, 0);
  await broker.submitIoc({ ...order, clientOrderId: 'shutdown-close', side: 'sell',
    phase: 'close_stop', reduceOnly: true, orderKind: 'market', stopLoss: true });
  assert.equal(exchange.sends().length, 1);
});

test('a known unsent cancel remains eligible after fresh order verification, but an unknown cancel does not', async () => {
  const exchange = new FixtureExchange({ volumeMultiple: 1 });
  const clock = fakeClock();
  let denyCancel = true;
  const events = [];
  const { broker, rows } = setup({ async request(request) {
    events.push(request.path);
    if (request.path.includes('SendOrderAction') && denyCancel) {
      denyCancel = false;
      throw Object.assign(new Error('request_budget_unavailable'),
        { code: 'request_budget_unavailable', entryNotSent: true, definitive: true });
    }
    return exchange.transport.request(request);
  } }, { now: clock.now, sleep: clock.sleep });
  const submitted = await broker.submitIoc(order);
  const unsent = await broker.cancelOrder(submitted.orderId);
  assert.equal(unsent.state, 'not_sent');
  assert.equal(broker.cancelAttempted.has(submitted.orderId), false);
  assert.equal(rows.find(row => row.event === 'order_cancel_result').entryNotSent, true);
  exchange.cancelPlan = () => ({ code: 200, remove: true });
  events.length = 0;
  const reconciled = await broker.reconcile({ ...order, orderId: submitted.orderId });
  assert.equal(reconciled.terminal, true);
  assert.ok(events[0].startsWith('/cfd/query/v1.0/Order'));
  assert.equal(exchange.cancels().length, 1);

  exchange.cancelPlan = () => ({ timeout: true });
  const uncertain = await broker.cancelOrder('unknown-order');
  assert.equal(uncertain.state, 'unknown');
  assert.equal(broker.cancelAttempted.has('unknown-order'), true);
});

test('an explicit venue rejection retains its category and sanitized reason', async () => {
  const { broker, rows } = setup({ async request() {
    return { status: 403, code: 777, message: 'Account restricted for risk control. token=secret-value', data: null };
  } });
  const result = await broker.submitIoc(order);
  assert.equal(result.accepted, false);
  assert.notEqual(result.venueCategory, 'success');
  assert.equal(result.venueCode, 777);
  assert.ok(!JSON.stringify(rows).includes('secret-value'));
});

test('HTTP failure cannot establish a flat account even if the body claims code 200', async () => {
  for (const status of [401, 403, 429, 503]) {
    const { broker } = setup({ async request() {
      return { status, code: 200, data: { data: [] } };
    } });
    await assert.rejects(broker.account('BTCUSDT'), /positions_unavailable|orders_unavailable/);
  }
});

test('malformed position quantities cannot establish a flat account', async () => {
  for (const quantity of [undefined, null, '', ' ', 'unknown', {}, false]) {
    const { broker } = setup({ async request({ path }) {
      return reply({ data: path.includes('/Position')
        ? [{ InstrumentID: 'BTCUSDT', Position: quantity }] : [] });
    } });
    await assert.rejects(broker.account('BTCUSDT'), /position_quantity_unverified/);
  }
  const { broker } = setup({ async request({ path }) {
    return reply({ data: path.includes('/Position')
      ? [{ InstrumentID: 'BTCUSDT', Position: '0' }] : [] });
  } });
  assert.equal((await broker.account('BTCUSDT')).flat, true);
});

test('malformed resting-order quantities are counted as unresolved open exposure', async () => {
  for (const remaining of [undefined, null, '', ' ', 'unknown', {}, false, -1]) {
    const { broker } = setup({ async request({ path }) {
      return reply({ data: path.includes('/Order')
        ? [{ OrderSysID: 'resting', InstrumentID: 'BTCUSDT', VolumeRemain: remaining }] : [] });
    } });
    assert.equal((await broker.account('BTCUSDT')).openOrderCount, 1);
  }
});
