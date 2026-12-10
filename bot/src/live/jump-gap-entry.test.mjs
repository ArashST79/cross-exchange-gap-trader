import assert from 'node:assert/strict';
import test from 'node:test';
import { jumpGapEntry } from './jump-gap-entry.mjs';

test('the LBank weighted limit moves 40 percent toward Binance for either side', () => {
  const rules = { priceTick: 0.001 };
  const buy = jumpGapEntry({ side: 'buy', moveBps: 100 }, {
    lbankUsable: true, lbank: { bid: 0.999, ask: 1 },
    binanceBook: { usable: true, bid: 1.1, ask: 1.101 },
  }, rules, 0.4);
  const sell = jumpGapEntry({ side: 'sell', moveBps: -100 }, {
    lbankUsable: true, lbank: { bid: 1.1, ask: 1.101 },
    binanceBook: { usable: true, bid: 0.999, ask: 1 },
  }, rules, 0.4);
  assert.equal(buy.price, 1.04);
  assert.equal(sell.price, 1.06);
});

test('the weighted limit preserves the minimum executable gap after tick rounding', () => {
  const plan = jumpGapEntry({ side: 'buy', moveBps: 100 }, {
    lbankUsable: true, lbank: { bid: 0.999, ask: 1 },
    binanceBook: { usable: true, bid: 1.004, ask: 1.005 },
  }, { priceTick: 0.0001 }, 0.4);
  assert.ok(plan.ok);
  assert.ok(plan.price < 1.0016);
  assert.ok(plan.retainedGapBps >= 30);
});
