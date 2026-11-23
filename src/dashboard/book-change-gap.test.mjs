import assert from 'node:assert/strict';
import test from 'node:test';
import { bookChangeGap } from './book-change-gap.mjs';

test('captured gap uses the first changed LBank touch and the preceding Binance exchange print', () => {
  const attempt = { side: 'sell', dispatchAt: 1000, touch: 104, fillPrice: 102, fillPriceVerified: true };
  const rows = [
    { venue: 'lbank', kind: 'depth', receiptMs: 999, exchangeMs: 998, bid: 105, ask: 106 },
    { venue: 'lbank', kind: 'depth', receiptMs: 1010, exchangeMs: 1005, bid: 104, ask: 107 },
    { venue: 'binance', kind: 'trade', receiptMs: 1020, exchangeMs: 1015, price: 100 },
    { venue: 'lbank', kind: 'depth', receiptMs: 1025, exchangeMs: 1022, bid: 102, ask: 103 },
    { venue: 'binance', kind: 'trade', receiptMs: 1026, exchangeMs: 1023, price: 101 },
    { venue: 'lbank', kind: 'depth', receiptMs: 1027, exchangeMs: 1026, bid: 103, ask: 104 },
  ];
  const gap = bookChangeGap(attempt, rows);
  assert.equal(gap.lbankExchangeMs, 1022);
  assert.equal(gap.binanceExchangeMs, 1015);
  assert.equal(gap.lbankTouchAfter, 102);
  assert.ok(Math.abs(gap.bps - 200) < 1e-8);
  assert.equal(bookChangeGap({ ...attempt, fillPriceVerified: false }, rows), null);
  assert.equal(bookChangeGap(attempt, rows.filter(row => row.price !== 100)), null);
});
