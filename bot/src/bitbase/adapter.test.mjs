import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { createBitbaseAdapter, sizeEntry } from './adapter.mjs';
import { entryMarginPlan } from './entry-sizing.mjs';

const order = { symbol: 'beat_usdt', side: 'short', price: 0.06987, quantity: 2032,
  leverage: 20, requiredMargin: 7, expiresAt: 123456 };

function simulatedVenue(innerText = '') {
  const calls = [];
  const paths = { ORDER_CREATE: '/trade/v1/order/create', ORDER_CANCEL: '/trade/v1/order/cancel',
    POSITION_CLOSE_ALL: '/user/v1/position/close-all', POSITION_UPDATE_LV: '/user/v1/position/adjust-leverage',
    POSITION_LEVERAGE_LIST: '/user/v1/position/leverage/list' };
  const snapshot = { accountUid: '123', mode: 2, at: Date.now(), availableMargin: 1000, settings: [] };
  const client = {
    async get(path) {
      calls.push({ path });
      return ['LONG','SHORT'].map(positionSide => ({ symbol: order.symbol, positionSide, leverage: 25 }));
    },
    async post(path, body) {
      calls.push({ path, body });
      return path === paths.ORDER_CREATE ? '901' : true;
    },
  };
  const context = {
    location: { origin: 'https://www.bitbase.com', pathname: '/futures/trade/btc_usdt' },
    document: { body: { innerText } },
    window: { __bitbaseMarginSnapshot: snapshot, __next_require__: id => id === 92920 ? { E$: client } : { bl: paths } },
  };
  const browserSession = { run: fn => fn({ eval: expression => runInNewContext(expression, context) }) };
  return { adapter: createBitbaseAdapter({ browserSession }), paths, calls, snapshot, client };
}

test('entry does not rely on the position or order labels and still skips a reconnect', async () => {
  for (const [text, expected] of [['', 1], ['Position (0)', 1], ['Position (1)\nOpen Orders(2)', 1], ['Reconnecting...', 0]]) {
    const { adapter, calls } = simulatedVenue(text);
    const skipped = [];
    await adapter.limitEntry({ ...order, accountUid: '123', defaultLeverage: 20,
      expiresAt: Date.now() + 5000, recordSkip: reason => skipped.push(reason) });
    assert.equal(calls.length, expected);
    assert.deepEqual(skipped, expected ? [] : ['browser_reconnecting']);
  }
});

test('expired browser entry records the pre-send stage and sends no order', async () => {
  const { adapter, calls } = simulatedVenue();
  let skip;
  assert.equal(await adapter.limitEntry({
    ...order, recordSkip: (reason, timing) => { skip = { reason, timing }; },
  }), null);
  assert.equal(calls.length, 0);
  assert.equal(skip.reason, 'browser_entry_expired');
  assert.equal(skip.timing.stage, 'before_checks');
  assert.ok(skip.timing.evalStartedAt >= skip.timing.evalRequestedAt);
});

test('entry uses cached leverage and one order request, even above the old local margin cap', async () => {
  const { adapter, paths, calls, snapshot } = simulatedVenue();
  const entry = { ...order, defaultLeverage: 20, requiredMargin: 900, accountUid: '123', expiresAt: Date.now() + 5000 };
  assert.equal(await adapter.limitEntry(entry), '901');
  assert.deepEqual(calls.map(c => c.path), [paths.ORDER_CREATE]);
  assert.equal('accountUid' in calls[0].body, false);
  assert.equal('defaultLeverage' in calls[0].body, false);
  assert.equal(await adapter.limitEntry({ ...entry, requiredMargin: 900.01 }), null);
  assert.equal(await adapter.limitEntry({ ...entry, accountUid: '456' }), null);
  snapshot.settings = null;
  assert.equal(await adapter.limitEntry(entry), null);
  assert.equal(calls.length, 1);
});

test('background leverage update reads back both sides and stale sizing cannot dispatch', async () => {
  const { adapter, paths, calls } = simulatedVenue();
  const change = { symbol: order.symbol, leverage: 25, mode: 2, positionSide: 'BOTH', accountUid: '123' };
  assert.equal(await adapter.adjustLeverage(change), 'verified');
  assert.deepEqual(calls.map(c => c.path), [paths.POSITION_UPDATE_LV, paths.POSITION_LEVERAGE_LIST]);
  const entry = { ...order, accountUid: '123', defaultLeverage: 20, expiresAt: Date.now() + 5000 };
  assert.equal(await adapter.limitEntry(entry), null);
  assert.equal(await adapter.limitEntry({ ...entry, leverage: 25 }), '901');
  assert.equal(calls.length, 3);
});

test('a slow account poll cannot restore old leverage over a verified adjustment', async () => {
  const { adapter, paths, client } = simulatedVenue();
  const originalGet = client.get.bind(client);
  const pending = Promise.withResolvers(), release = Promise.withResolvers();
  client.get = async (path, params) => {
    if (path === paths.POSITION_LEVERAGE_LIST && !params) {
      pending.resolve();
      return release.promise;
    }
    return originalGet(path, params);
  };
  const poll = adapter.status();
  await pending.promise;
  const change = { symbol: order.symbol, leverage: 25, mode: 2, positionSide: 'BOTH', accountUid: '123' };
  assert.equal(await adapter.adjustLeverage(change), 'verified');
  release.resolve([]);
  await assert.rejects(poll, /refresh superseded/);
  assert.equal(await adapter.limitEntry({ ...order, leverage: 25, accountUid: '123',
    defaultLeverage: 20, expiresAt: Date.now() + 5000 }), '901');
});

test('Bitbase budgets 90 percent without a local USDT ceiling, flooring to contracts', () => {
  assert.equal(entryMarginPlan(0), null);
  assert.equal(entryMarginPlan(50).maxUsdt, 45);
  assert.equal(entryMarginPlan(1000).minUsdt, 900);
  assert.equal(entryMarginPlan(1000).maxUsdt, 900);
  const market = { availableMargin: 1000, leverage: 10, price: 7, contractSize: 1,
    minQty: 1, minNotional: 5, maxNotional: 10000 };
  const size = sizeEntry(market);
  assert.equal(size.quantity, 1285);
  assert.equal(size.marginBudget, 900);
  assert(size.estimatedMargin <= 900);
  assert.equal(sizeEntry({ ...market, minNotional: 0.1, maxNotional: 0.3, price: 0.09 }).quantity, 3);
});

test('Bitbase buffers the tighter exchange cap once and uses less margin when capped', () => {
  const market = { availableMargin: 500, leverage: 20, price: 1, contractSize: 1,
    minQty: 1, minNotional: 5, maxNotional: 5000, leverageMaxNotional: 10000 };
  const size = sizeEntry(market);
  assert.equal(size.notional, 4500);
  assert.equal(size.estimatedMargin, 225);
  assert.equal(sizeEntry({ ...market, leverageMaxNotional: 5000 }).notional, 4500);
  assert.equal(sizeEntry({ ...market, leverageMaxNotional: 3000 }).notional, 2700);
  assert.equal(sizeEntry({ ...market, availableMargin: 100 }).notional, 1800);
  assert.equal(sizeEntry({ ...market, maxQty: 101 }).quantity, 90);
  assert.equal(sizeEntry({ ...market, minNotional: 4501 }), null);
  assert.equal(sizeEntry({ ...market, minQty: 4501 }), null);
});

test('Bitbase floors whole contracts after reserving 10 percent of the leverage bracket cap', () => {
  const sizing = sizeEntry({ availableMargin: 400, leverage: 20, price: 0.5535,
    contractSize: 10, minQty: 1, minNotional: 5, maxNotional: 35568,
    leverageMaxNotional: 5000 });
  assert.equal(sizing.quantity, 813);
  assert(sizing.notional <= 4500);
  assert((sizing.quantity + 1) * 0.5535 * 10 > 4500);
  assert.equal(sizeEntry({ availableMargin: 400, leverage: 20, price: 1, contractSize: 10,
    minQty: 1, minNotional: 5, maxNotional: 35568, leverageMaxNotional: 0 }), null);
});

for (const [status, expected] of [['acknowledged', '9001'], ['skipped', null]]) {
  test('an interrupted browser submission recovers a ' + status + ' result without posting again', async () => {
    let attemptId, submissions = 0, reads = 0;
    const browserSession = {
      run: fn => fn({ reattach: async () => true, eval(expression) {
        const args = JSON.parse(expression.match(/const args = ({.*});/)[1]);
        if (expression.includes('client.post(paths.ORDER_CREATE')) {
          submissions++;
          attemptId = args.attempt;
          assert.equal(args.expiresAt, order.expiresAt);
          assert.match(expression, /Date\.now\(\) > expiresAt/);
          throw Error('cdp_timeout');
        }
        reads++;
        assert.equal(args.attempt, attemptId);
        return { status, orderId: '9001' };
      } }),
    };
    const adapter = createBitbaseAdapter({ browserSession });
    assert.equal(await adapter.limitEntry(order), expected);
    assert.equal(submissions, 1);
    assert.equal(reads, 1);
  });
}
