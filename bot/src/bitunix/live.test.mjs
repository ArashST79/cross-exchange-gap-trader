import assert from 'node:assert/strict';
import test from 'node:test';
import { accountExposure, BITUNIX_STOP_BPS, drawActionDelayMs, drawOrderValue, planLiveEntry, planScheduledEntry, tradeOnce, venueStopPrice } from './live.mjs';
import { bitunixModel } from './dashboard-model.mjs';
import { moveOverTenMinutes, rankFastMovers, rankMovers } from './market.mjs';
import { decideExit } from '../strategy.mjs';

const symbol = 'ETHUSDT';
const signal = { symbol, side: 'buy', at: { wallMs: 1000, monoMs: 1000 }, moveBps: 120, eventMs: 990 };
const rule = { priceDigits: 2, qtyDigits: 3, minQuantity: 0.001, maxQuantity: 3 };
const quantity = 0.003;
const quote = {
  targetMs: 1000, usable: true, lbankUsable: true, directionalGapBps: 100, spreadBps: 10,
  binance: { lastTrade: 101 }, lbank: { executablePrice: 100, ask: 100, bid: 99.9, levels: { asks: [[100, 1]], bids: [[99.9, 1]] } },
};
const plan = planLiveEntry({ signal, snapshot: quote, rule, quantity, minGapBps: 70 });
const openPosition = { positionId: '301', symbol, side: 2, amount: '0.002', openPrice: '100' };
const standard = data => ({ status: 200, body: { code: 0, data } });

function scenario({ submit, recover, latest = quote, stopAtExit = false, direction = signal,
  initialPlan = plan, position = openPosition, closePrice = '101', wait = async () => {}, venueStop = true }) {
  const calls = [], events = [];
  let closed = false, dispatched = false;
  let elapsed = 0;
  let tpSl;
  const client = {
    async submitLimitEntry(params) {
      assert.equal(params.effectType, 1);
      const fresh = params.beforeSend();
      if (!fresh) return { notSent: true };
      dispatched = true;
      if (venueStop) tpSl = { stopLossPrice: fresh.stopLossPrice, stopLossType: 2 };
      calls.push(['submit', fresh.price, params.amount, params.side]);
      return submit;
    },
    async observeLimitEntry(params) {
      calls.push(['observe', params.orderId]);
      return recover;
    },
    async positions() { return standard(closed || !position ? [] : [{ ...position, tpSl }]); },
    async orders() { return standard({ records: [] }); },
    async pendingStops() { return standard({ records: [] }); },
    async call(path) {
      assert.equal(path, '/position/history');
      return standard({ records: [{ id: '301', symbol, side: position.side, closePrice, closeAmount: '0.002',
        positionFee: '0.0002', profitReal: '0.0018', fundingAmount: '0' }] });
    },
    async closePositionMarket(market, id) {
      calls.push(['close', market, id]);
      closed = true;
      throw Error('close response lost');
    },
  };
  return {
    calls, events, client,
    run: () => tradeOnce({ client, market: { snapshot: () => latest }, signal: direction, rule, plan: initialPlan, quantity, minGapBps: 70,
      write: event => events.push(event), now: () => ({ wallMs: 1000 + elapsed, monoMs: 1000 + elapsed }),
      wait: async ms => { elapsed += ms; await wait(ms); },
      entryDeadlineMs: 10, stopping: () => dispatched &&
        (typeof stopAtExit === 'function' ? stopAtExit(events) : stopAtExit) }),
  };
}

test('a buy entry caps the price at the fresh midpoint', () => {
  assert.equal(plan.price, 100.50);
  assert.equal(plan.quantity, 0.003);
});

test('scheduled planning uses only Bitunix book and caps an IOC at 50 bps with full size available', () => {
  const args = { side: 'buy', snapshot: { ...quote, usable: false, binance: null, directionalGapBps: null },
    rule, notionalUsdt: 10, entryKind: 'ioc' };
  const planned = planScheduledEntry(args);
  assert.equal(planned.price, 100.5);
  assert.equal(planned.quantity, 0.099);
  assert.equal(planned.reference, null);
  args.snapshot.lbank = { ...quote.lbank, levels: { asks: [[100, 0.001]] } };
  assert.equal(planScheduledEntry(args).reason, 'scheduled_depth_insufficient');
  assert.equal(planScheduledEntry({ ...args, entryKind: 'market' }).quantity, 0.099);
});

test('dashboard retention percentage uses the same dispatch reference for the touch and fill', () => {
  for (const [side, touch, fill] of [['buy', 90, 95], ['sell', 110, 105]]) {
    const sign = side === 'buy' ? 1 : -1;
    const reference = 100;
    const retainedBps = sign * (reference / fill - 1) * 10000;
    const { attempts: [attempt] } = bitunixModel([['sample', { rows: [
      { event: 'limit_entry_outcome', symbol, side, sentQuote: {
        reference, touch, gapBps: sign * (reference / touch - 1) * 10000,
      } },
      { event: 'position_confirmed', symbol, entryPrice: fill, entryGapAgainstDispatchReferenceBps: retainedBps },
    ] }]]);
    assert.equal(attempt.captureBps, retainedBps);
    assert.equal(attempt.capturePct, 50);
  }
});

test('scheduled action jitter includes both bounds of the 700–1300ms GTC window', () => {
  assert.equal(drawActionDelayMs(1000, () => 0), 700);
  assert.equal(drawActionDelayMs(1000, () => 0.5), 1000);
  assert.equal(drawActionDelayMs(1000, () => 0.999999), 1300);
  assert.equal(drawActionDelayMs(60000, () => 0), 59700);
});

test('the exchange stop uses the worst IOC fill, fees and inward tick rounding for both sides', () => {
  assert.equal(venueStopPrice('buy', 0.4887, 4), 0.4820);
  assert.equal(venueStopPrice('sell', 100, 2), 101.37);
  assert.equal(venueStopPrice('buy', 1, 0), null);
});

test('a confirmed fill without a verified exchange stop is flattened and trading halts', async () => {
  const s = scenario({ submit: { settled: true, filledAmount: 0.002 }, venueStop: false });
  s.client.pendingStops = async () => standard({ records: [{
    symbol, positionId: '999', type: 'POSITION_TPSL', stopLossPrice: '99.12', stopLossType: 2,
  }] });
  assert.equal(await s.run(), 'flat_unprotected');
  assert.equal(s.events.find(x => x.event === 'exit_decision').exitReason, 'venue_stop_unverified');
  assert.deepEqual(s.calls.at(-1), ['close', symbol, '301']);
});

test('a market stop listed for the exact position and full fill quantity verifies protection', async () => {
  const s = scenario({ submit: { settled: true, filledAmount: 0.002 }, venueStop: false,
    stopAtExit: events => events.some(row => row.event === 'venue_stop_verified') });
  s.client.pendingStops = async () => standard({ records: [{
    symbol, positionId: '301', slQty: '0.002',
    stopLossPrice: String(venueStopPrice('buy', 100.50, 2)), stopLossType: 2, slOrderType: 2,
  }] });
  assert.equal(await s.run(), 'flat');
  assert.equal(s.events.find(x => x.event === 'venue_stop_verified').positionId, '301');
  assert.equal(s.events.find(x => x.event === 'exit_decision').exitReason, 'operator_stop');
});

test('margin sizing scales past 400 USDT and quantity stays within the selected order value', () => {
  assert.equal(drawOrderValue(30, 10, () => 0), 210);
  assert.equal(drawOrderValue(30, 10, () => 1), 300);
  assert.equal(drawOrderValue(80, 10, () => 0), 560);
  assert.equal(drawOrderValue(80, 10, () => 1), 800);
  assert.equal(drawOrderValue(800, 10, () => 1), 8000);
  assert.equal(drawOrderValue(80, 5, () => 1), 400);
  const orderValue = 80;
  const dynamic = planLiveEntry({ signal, snapshot: quote, rule, notionalUsdt: orderValue, minGapBps: 70 });
  assert.equal(dynamic.quantity, 0.796);
  assert.ok(dynamic.quantity * dynamic.price <= orderValue);
});

test('failed dispatch recheck sends no order', async () => {
  const s = scenario({ latest: { ...quote, directionalGapBps: 1 } });
  assert.equal(await s.run(), 'skip');
  assert.deepEqual(s.calls, []);
});

test('confirmed no fill skips immediately', async () => {
  const empty = scenario({ submit: { settled: true, noFill: true, filledAmount: 0 } });
  assert.equal(await empty.run(), 'no_fill');
  assert.ok(!empty.events.find(x => x.entryDeadlineReached));
});

test('an acknowledged order resolves a partial fill and verifies flat after a lost close response', async () => {
  const latest = { ...quote, binance: { lastTrade: 101.4 } };
  const s = scenario({
    submit: { accepted: true, orderId: '101', unresolved: true },
    recover: { settled: true, filledAmount: 0.002, unresolved: false },
    latest, stopAtExit: true,
  });
  assert.equal(await s.run(), 'flat');
  assert.deepEqual(s.calls, [['submit', '100.70', '0.003', 2], ['observe', '101'], ['close', symbol, '301']]);
  assert.equal(s.events.find(x => x.event === 'position_confirmed').quantity, 0.002);
  assert.equal(s.events.find(x => x.event === 'venue_stop_verified').triggerPrice, venueStopPrice('buy', 100.70, 2));
  const attempt = bitunixModel([['test', { rows: s.events }]]).attempts[0];
  assert.equal(attempt.flatConfirmed, true);
  assert.equal(attempt.closePrice, 101);
  assert.equal(attempt.economics.netUsdt, 0.0018);
  assert.equal(attempt.economics.feeCostBps, 10);
  assert.equal(attempt.gapAtExecutionBps, null);
});

test('deadline dispatches cancel by acknowledged ID and verifies terminal zero fill', async () => {
  const s = scenario({ submit: { accepted: true, orderId: '101' }, recover: { settled: false }, position: null });
  let canceled = false;
  s.client.orders = async () => standard({ records: canceled ? [] : [
    { orderId: '102', symbol }, { orderId: '101', symbol },
  ] });
  s.client.cancel = async (id, market, options) => {
    options.onDispatch();
    s.calls.push(['cancel', id, market]);
    canceled = true;
    return standard(null);
  };
  s.client.call = async () => standard({ records: [
    { orderId: '101', symbol, orderStatus: 'CANCELED', dealAmount: '0' },
  ] });
  s.client.isTerminal = status => status === 'CANCELED';
  assert.equal(await s.run(), 'no_fill');
  assert.deepEqual(s.calls, [['submit', '100.50', '0.003', 2], ['observe', '101'], ['cancel', '101', symbol]]);
  assert.equal(s.events.find(x => x.event === 'limit_entry_outcome').entryDeadlineReached, true);
  assert.equal(s.events.find(x => x.event === 'gtc_cancel_dispatch').cancelDelayMs, 10);
  assert.equal(s.events.find(x => x.event === 'limit_entry_recovery').status, 'CANCELED');
});

test('a GTC fill racing a failed cancel is managed using confirmed cumulative quantity', async () => {
  const s = scenario({ submit: { accepted: true, orderId: '101' }, recover: { settled: false }, stopAtExit: true });
  s.client.cancel = async (id, market) => {
    s.calls.push(['cancel', id, market]);
    return { status: 200, body: { code: 10004 } };
  };
  const call = s.client.call;
  s.client.call = async path => path !== '/order/history' ? call(path) : standard({ records: [
    { orderId: '101', symbol, orderStatus: 'PART_FILLED_CANCELED', dealAmount: '0.002', positionId: '301' },
  ] });
  s.client.isTerminal = status => status === 'PART_FILLED_CANCELED';
  assert.equal(await s.run(), 'flat');
  assert.deepEqual(s.calls, [['submit', '100.50', '0.003', 2], ['observe', '101'], ['cancel', '101', symbol], ['close', symbol, '301']]);
});

test('lost GTC ack recovers and cancels a unique pending order with the matching stop', async () => {
  const s = scenario({ submit: new Promise(() => {}), position: null });
  const row = { orderId: '101', symbol, side: 2, amount: '0.003', price: '100.50', effectType: 1,
    reductionOnly: false, ctime: '1970-01-01T00:00:01Z', orderStatus: 'CANCELED', dealAmount: '0',
    tpSl: { stopLossPrice: String(venueStopPrice('buy', 100.50, 2)), stopLossType: 2 } };
  let canceled = false;
  s.client.orders = async () => standard({ records: canceled ? [] : [row] });
  s.client.cancel = async (id, market) => {
    s.calls.push(['cancel', id, market]);
    canceled = true;
    return standard(null);
  };
  s.client.call = async () => standard({ records: [row] });
  s.client.isTerminal = status => status === 'CANCELED';
  assert.equal(await s.run(), 'no_fill');
  assert.deepEqual(s.calls, [['submit', '100.50', '0.003', 2], ['cancel', '101', symbol]]);
});

test('a lost ack keeps checking through empty and zero-fill history, then manages a linked late fill', async () => {
  let reads = 0;
  const s = scenario({ submit: new Promise(() => {}), stopAtExit: true,
    position: { ...openPosition, amount: '0.003' },
    wait: async () => assert.ok(reads < 6),
  });
  const row = { orderId: '101', symbol, side: 2, amount: '0.003', price: '100.50',
    effectType: 1, reductionOnly: false, ctime: '1970-01-01T00:00:17Z' };
  s.client.call = async path => {
    if (path !== '/order/history') return standard({ records: [] });
    reads++;
    if (reads === 1) return standard({ records: [] });
    if (reads === 2) return standard({ records: [{ ...row, orderStatus: 'CANCELED', dealAmount: '0' }] });
    return standard({ records: [{ ...row, orderStatus: 'FILLED', dealAmount: '0.003',
      positionId: reads === 3 ? '999' : '301' }] });
  };
  s.client.isTerminal = status => ['FILLED', 'CANCELED'].includes(status);
  assert.equal(await s.run(), 'flat');
  assert.equal(reads, 4);
  assert.deepEqual(s.calls, [['submit', '100.50', '0.003', 2], ['close', symbol, '301']]);
  assert.equal(s.events.find(x => x.event === 'limit_entry_recovery').orderId, '101');
});

test('a short uses a midpoint floor, opens with side 1 and closes against ask depth', async () => {
  const direction = { ...signal, side: 'sell', moveBps: -120 };
  const latest = { ...quote, binance: { lastTrade: 99.007 }, lbank: {
    executablePrice: 100, bid: 100, ask: 100.1, levels: { asks: [[100.1, 1]], bids: [[100, 1]] },
  } };
  const initialPlan = planLiveEntry({ signal: direction, snapshot: latest, rule, quantity, minGapBps: 70 });
  assert.equal(initialPlan.price, 99.51);
  const sized = planLiveEntry({ signal: direction, snapshot: latest, rule, notionalUsdt: 80, minGapBps: 70 });
  assert.equal(sized.quantity, 0.8);
  const s = scenario({ submit: { settled: true, filledAmount: 0.002 }, latest, direction, initialPlan,
    position: { ...openPosition, side: 1 }, closePrice: '99', stopAtExit: true });
  assert.equal(await s.run(), 'flat');
  assert.deepEqual(s.calls, [['submit', '99.51', '0.003', 1], ['close', symbol, '301']]);
  assert.equal(s.events.find(x => x.event === 'exit_decision').estimatedExitPrice, 100.1);
  const attempt = bitunixModel([['test', { rows: s.events }]]).attempts[0];
  assert.equal(attempt.side, 'sell');
  assert.ok(attempt.captureBps > 0);
  assert.ok(Math.abs(attempt.tradeMoveBps - 100) < 1e-9);
});

test('a rejected account read cannot prove flat', async () => {
  await assert.rejects(accountExposure({
    positions: async () => ({ status: 200, body: { code: 10005 } }),
    orders: async () => standard({ records: [] }),
  }), /bitunix_account_request_failed/);
});

test('Bitunix stops at 150 bps after fees on both sides', () => {
  const common = { entryPrice: 100, quantity: 1, entryFees: 0.06, feeRate: 0.0006,
    elapsedMs: 1000, maxHoldMs: 300000, stopBps: BITUNIX_STOP_BPS };
  for (const [side, before, after] of [['buy', 98.65, 98.60], ['sell', 101.35, 101.40]]) {
    assert.equal(decideExit({ ...common, side, exitPrice: before }).reason, 'watch_75bps');
    assert.equal(decideExit({ ...common, side, exitPrice: after }).reason, 'stop_loss_150bps');
  }
});

test('movers rank the ten highest and lowest compatible non-pinned contracts', () => {
  const now = 500000;
  const ticker = [...Array.from({ length: 24 }, (_, i) => ({
    symbol: 'PAIR' + i, priceChangePercent: i < 12 ? i + 1 : -(i - 11), closeTime: now, count: 1,
  })), { symbol: 'STALE', priceChangePercent: 200, closeTime: 100, count: 1 },
  { symbol: 'UNSUPPORTED', priceChangePercent: -300, closeTime: now, count: 1 }];
  const instruments = new Map(ticker.filter(row => row.symbol !== 'UNSUPPORTED').map(row => [row.symbol, {}]));
  const movers = rankMovers(ticker, instruments, new Set(['PAIR11']), now);
  assert.equal(movers.gainers.length, 10);
  assert.equal(movers.losers.length, 10);
  assert.equal(movers.gainers[0].symbol, 'PAIR10');
  assert.equal(movers.losers[0].symbol, 'PAIR23');
  const snapshot = bitunixModel([['test', { rows: [
    { event: 'startup', symbols: ['PIN'] },
    { event: 'universe_rotated', symbols: ['PIN', 'PAIR10'], tradingSymbols: ['PIN'], movers, nextRotationAt: now },
  ] }]]);
  assert.deepEqual(snapshot.sessions[0].symbols, ['PIN', 'PAIR10']);
  assert.deepEqual(snapshot.sessions[0].tradingSymbols, ['PIN']);
  assert.equal(snapshot.sessions[0].nextRotationAt, now);
});

test('10-minute movers rank absolute close-to-close change and skip existing pairs', () => {
  const boundary = 3600000;
  const candles = Array.from({ length: 11 }, (_, i) => {
    const openAt = boundary - (11 - i) * 60000;
    return [openAt, '0', '0', '0', i === 10 ? '94' : '100', '0', openAt + 59999];
  });
  const move = moveOverTenMinutes(candles, boundary);
  assert.ok(Math.abs(move + 6) < 1e-9);
  assert.equal(moveOverTenMinutes(candles.slice(1), boundary), null);
  assert.equal(moveOverTenMinutes(candles, boundary + 60000), null);
  const ranked = rankFastMovers([
    { symbol: 'PIN', changePct: 20 }, { symbol: 'DAY', changePct: -10 },
    { symbol: 'DOWN', changePct: move }, { symbol: 'UP', changePct: 4 },
  ], new Set(['PIN', 'DAY']));
  assert.deepEqual(ranked.map(row => row.symbol), ['DOWN', 'UP']);
});
