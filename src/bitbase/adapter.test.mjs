import test from 'node:test';
import assert from 'node:assert/strict';
import { createBitbaseAdapter, sizeEntry } from './adapter.mjs';
import { entryMarginPlan } from '../live/entry-margin.mjs';

const order = { symbol: 'beat_usdt', side: 'short', price: 0.06987, quantity: 2032,
  leverage: 20, requiredMargin: 7, expiresAt: 123456 };

test('Bitbase sizing uses the LBank balance range and high-balance caps', () => {
  assert.deepEqual(entryMarginPlan(50), { minUsdt: 30, maxUsdt: 45, leverage: 20 });
  assert.deepEqual(entryMarginPlan(600), { minUsdt: 360, maxUsdt: 500, leverage: 20 });
  assert.deepEqual(entryMarginPlan(1000), { minUsdt: 100, maxUsdt: 500, leverage: 20 });
  const contract = { availableMargin: 50, leverage: 10, price: 7, contractSize: 1,
    minQty: 1, minNotional: 5, maxNotional: 10000 };
  assert.equal(sizeEntry({ ...contract, marginDraw: 0 }).quantity, 42);
  assert.equal(sizeEntry({ ...contract, marginDraw: 1 }).quantity, 64);
  assert.equal(sizeEntry({ ...contract, marginDraw: 1 }).marginBudget, 45);
});

test('Bitbase floors the order quantity at the leverage bracket cap', () => {
  const sizing = sizeEntry({ availableMargin: 400, leverage: 20, price: 0.5535,
    contractSize: 10, minQty: 1, minNotional: 5, maxNotional: 35568,
    leverageMaxNotional: 5000, marginDraw: 1 });
  assert.equal(sizing.quantity, 903);
  assert(sizing.notional <= 5000);
  assert((sizing.quantity + 1) * 0.5535 * 10 > 5000);
  assert.equal(sizeEntry({ availableMargin: 400, leverage: 20, price: 1, contractSize: 10,
    minQty: 1, minNotional: 5, maxNotional: 35568, leverageMaxNotional: 0, marginDraw: 1 }), null);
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

test('Bitbase defers and coalesces routine browser reads during order work', async () => {
  const adapter = createBitbaseAdapter({ browserSession: {} });
  const reads = [];
  const first = Promise.withResolvers();
  const active = adapter.backgroundRead('account_status', () => {
    reads.push('account_status');
    return first.promise;
  });
  const order = adapter.beginOrderWork();
  const settings = adapter.backgroundRead('leverage_settings', () => reads.push('leverage_settings'));
  const brackets = adapter.backgroundRead('leverage_brackets', () => reads.push('leverage_brackets'));
  const duplicate = adapter.backgroundRead('leverage_settings', () => assert.fail('Duplicate poll'));
  assert.equal(duplicate, settings);
  assert.equal(order.snapshot().inFlightAtStart.name, 'account_status');
  assert.deepEqual(order.snapshot().deferred, ['leverage_settings', 'leverage_brackets']);
  first.resolve();
  await active;
  assert.deepEqual(reads, ['account_status']);
  assert.equal(order.snapshot().inFlightNow, null);
  order.release();
  await Promise.all([settings, brackets]);
  assert.deepEqual(reads, ['account_status', 'leverage_settings', 'leverage_brackets']);
});
