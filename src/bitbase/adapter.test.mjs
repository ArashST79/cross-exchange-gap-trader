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
