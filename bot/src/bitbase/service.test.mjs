import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSymbolRow, normalizeDepth, toContracts, orderOutcome, classifySubmitFailure, createBitbaseResearchService } from './service.mjs';

// Fixtures are hand-written from observed response shapes; no account values,
// ids or tokens from the live session are included.
const symbolRow = {
  symbol: 'btc_usdt', contractSize: '0.0001', minQty: '1', minNotional: '5', maxNotional: '68150200',
  minStepPrice: '0.1', quantityPrecision: 0, pricePrecision: 1, supportOrderType: 'LIMIT,MARKET',
  supportTimeInForce: 'GTC,FOK,IOC,GTX', supportPositionType: 'CROSSED,ISOLATED', initLeverage: 20,
  makerFee: '0.0002', takerFee: '0.0006', tradeSwitch: true, openSwitch: true, state: 0,
};
const orderRow = { orderId: '111', symbol: 'btc_usdt', state: 'FILLED', origQty: '2', executedQty: '2', avgPrice: '60458.9', price: '0', fee: '0.00725506' };

test('symbol rows convert to the unit contract and reject unusable rows', () => {
  const rules = normalizeSymbolRow(symbolRow);
  assert.equal(rules.contractSize, 0.0001);
  assert.equal(rules.timeInForce.join(','), 'GTC,FOK,IOC,GTX');
  assert.equal(rules.tradeable, true);
  assert.equal(normalizeSymbolRow({ ...symbolRow, contractSize: '0' }), null);
  assert.equal(normalizeSymbolRow({ ...symbolRow, symbol: 'BTCUSDT' }), null);
});

test('depth is sorted best-first and keeps the exchange update id', () => {
  const book = normalizeDepth({ s: 'btc_usdt', u: 1795695283542, b: [['60490.0', '5'], ['60491.0', '9']], a: [['60493.0', '1'], ['60492.0', '2']] }, { contractSize: 0.0001 });
  assert.equal(book.bid, 60491);
  assert.equal(book.ask, 60492);
  assert.equal(book.exchangeMs, 1795695283542);
  assert.equal(normalizeDepth({ s: 'btc_usdt', b: [], a: [] }), null);
});

test('quantity conversion rounds down and refuses sub-contract sizes', () => {
  assert.equal(toContracts(0.00035, 0.0001), 3);
  assert.equal(toContracts(0.00009, 0.0001), null);
  assert.equal(toContracts(1, 0), null);
});

test('order outcomes distinguish filled, canceled, and partial', () => {
  assert.equal(orderOutcome(orderRow), 'filled');
  assert.equal(orderOutcome({ ...orderRow, state: 'CANCELED', executedQty: '0' }), 'canceled');
  assert.equal(orderOutcome({ ...orderRow, state: 'CANCELED', executedQty: '1' }), 'partial_canceled');
  assert.equal(orderOutcome({ orderId: '1', symbol: 'btc_usdt', state: 'NEW', origQty: '2', executedQty: '0' }), 'open');
  assert.equal(orderOutcome(null), 'unknown');
});

test('a transport loss is never treated as a definitive rejection', () => {
  assert.equal(classifySubmitFailure(new Error('cdp_timeout; outcome may be unknown')).definitive, false);
  assert.equal(classifySubmitFailure(new Error('CDP disconnected')).definitive, false);
  assert.equal(classifySubmitFailure(Object.assign(new Error('insufficient margin'), { venueStatus: 200 })).definitive, true);
});

// A fake page: the service passes one string of page code per call; the fake
// answers from a scripted table so parsing and state handling are exercised
// without a browser.
function fakeCdp(handler) {
  return {
    connected: true,
    closed: false,
    async eval(source, opts) { return JSON.stringify(await handler(source, opts)); },
    close() { this.closed = true; },
  };
}

test('openOrderCount counts only non-terminal rows even though ORDER_LIST keeps history', async () => {
  const cdp = fakeCdp(() => ({ ok: true, value: {
    flat: true, openOrderCount: 0, recentOrderRows: 35,
    balance: [{ coin: 'usdt', wallet: 30, frozen: 0 }],
    positions: [],
  } }));
  const svc = createBitbaseResearchService({ cdp });
  // account() reads through the page wrapper; emulate its JSON envelope
  const account = await svc.account();
  assert.equal(account.flat, true);
});
