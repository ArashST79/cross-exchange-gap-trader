import test from 'node:test';
import assert from 'node:assert/strict';
import { jumpLimit } from './jump-limit.mjs';

for (const side of ['buy', 'sell']) {
  test(side + ' IOC uses the triggering trade alone and rounds away from Binance', () => {
    const plan = jumpLimit({ side, signalPrice: 100 }, { decimals: 2 });
    assert.ok(plan.limitEdgeBps >= 30 - 1e-8);
    assert.ok(Math.abs(plan.price - (side === 'buy' ? 99.70 : 100.30)) <= 0.011);
  });
}
test('rejects a buy where tick rounding would produce a zero price', () => {
  assert.equal(jumpLimit({ side: 'buy', signalPrice: .001 }, { decimals: 2 }), null);
});
