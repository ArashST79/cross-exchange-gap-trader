import test from 'node:test';
import assert from 'node:assert/strict';
import { PaperComparison, visibleFill } from './engine.mjs';
import { lbankDepthEvent, decodePublicFrame } from './public-feeds.mjs';

const EPOCH = 1_790_000_000_000;
const pair = symbol => ({ symbol, binance: { symbol }, lbank: { symbol,
  priceTick: 0.01, quantityStep: 0.001, minQuantity: 0.001, volumeMultiple: 1 } });
function setup(options = {}) {
  let current = EPOCH, id = 0;
  const events = [];
  const engine = new PaperComparison({ pairs: [pair('BTCUSDT')], startedAt: current,
    now: () => current, seed: 'repeatable-comparison', onEvent: event => events.push(event), ...options });
  const book = (at, bid = 100, ask = 100.02, { referenceBid = 101, referenceAsk = 101.02, quantity = 100 } = {}) => {
    current = at;
    engine.ingest({ type: 'lbankBook', symbol: 'BTCUSDT', at, exchangeMs: at,
      bids: [[bid, quantity]], asks: [[ask, quantity]] });
    engine.ingest({ type: 'binanceBook', symbol: 'BTCUSDT', at, exchangeMs: at,
      bid: referenceBid, ask: referenceAsk });
  };
  const trade = (at, price) => {
    current = at;
    engine.ingest({ type: 'binanceTrade', symbol: 'BTCUSDT', at, exchangeMs: at, id: ++id, price });
  };
  const gap = at => {
    book(at); trade(at, 100); trade(at + 100, 101);
  };
  return { engine, events, book, trade, gap, time: value => { current = value; } };
}

test('both arms receive one shared signal and identical fixed-size entry and policy draws', () => {
  const { engine, gap } = setup();
  gap(EPOCH);
  const a = engine.arms.withScheduled.position, b = engine.arms.gapOnly.position;
  assert.ok(a && b);
  assert.equal(a.id, b.id);
  for (const key of ['quantity', 'entryPrice', 'entryFeeUsdt', 'maxHoldMs', 'gapMode', 'gapGateMs', 'stopBps']) assert.equal(a[key], b[key]);
  assert.equal(a.requestedNotionalUsdt, 100);
  assert.ok(a.entryValueUsdt <= 100);
  assert.equal(engine.snapshot().feed.sharedSignals, 1);
});

test('closed paper PnL uses actual simulated entry/exit values and both fees', () => {
  const { engine, gap, book } = setup();
  gap(EPOCH);
  const entry = { ...engine.arms.gapOnly.position };
  book(EPOCH + 11_000, 102, 102.02);
  const result = engine.arms.gapOnly.trades[0];
  assert.ok(result);
  const gross = entry.quantity * (102 - entry.entryPrice);
  const fees = (entry.quantity * entry.entryPrice + entry.quantity * 102) * 0.0006;
  assert.ok(Math.abs(result.grossUsdt - gross) < 1e-8);
  assert.ok(Math.abs(result.feesUsdt - fees) < 1e-8);
  assert.ok(Math.abs(result.netAfterFeesUsdt - (gross - fees)) < 1e-8);
  assert.deepEqual(engine.arms.withScheduled.trades[0], { ...result, arm: 'withScheduled' });
  assert.equal(engine.snapshot().arms.gapOnly.netPnlUsdt, null);
});

test('a scheduled position consumes only its arm and can displace a later gap opportunity', () => {
  const { engine, gap, book } = setup({ durationMs: 600_000, ordersPerMajor: 1 });
  gap(EPOCH);
  book(EPOCH + 11_000, 102, 102.02);
  const due = engine.arms.withScheduled.pendingMajors[0].at;
  book(due + 1000);
  assert.equal(engine.arms.withScheduled.position?.strategy, 'scheduled');
  assert.equal(engine.arms.gapOnly.position, null);
  gap(due + 1200);
  assert.equal(engine.arms.withScheduled.position?.strategy, 'scheduled');
  assert.equal(engine.arms.gapOnly.position?.strategy, 'gap');
  assert.equal(engine.arms.withScheduled.rejects.position_busy, 1);
});

test('duration stops new entries and preserves an unresolved position when exit quotes are missing', () => {
  const { engine, gap, time } = setup({ durationMs: 1000 });
  gap(EPOCH);
  time(EPOCH + 1001); engine.tick();
  assert.equal(engine.state, 'draining');
  assert.ok(engine.arms.gapOnly.position);
  engine.finish(EPOCH + 1_300_000, 'paper_exit_data_unavailable');
  const report = engine.report();
  assert.equal(report.state, 'incomplete');
  assert.equal(report.arms.gapOnly.tradeCount, 0);
  assert.equal(report.comparison.winner, null);
  assert.equal(report.arms.gapOnly.unresolved, true);
});

test('draining waits for the normal maximum hold, then produces completed flat results', () => {
  const { engine, gap, time, book } = setup({ durationMs: 1000 });
  gap(EPOCH);
  const due = engine.arms.gapOnly.position.entryAt + engine.arms.gapOnly.position.maxHoldMs;
  time(EPOCH + 1001); engine.tick();
  assert.equal(engine.state, 'draining');
  book(due + 1, 100, 100.02, { referenceBid: 100, referenceAsk: 100.02 });
  assert.equal(engine.state, 'completed');
  assert.equal(engine.arms.gapOnly.trades[0].reason, 'maximum_hold');
  assert.equal(engine.snapshot().comparison.interpretation, 'no_scheduled_trade_observed');
});

test('no observations never fabricates trades or names a winning strategy', () => {
  const { engine, time } = setup({ durationMs: 1000 });
  time(EPOCH + 1000); engine.tick();
  const result = engine.report();
  assert.equal(result.state, 'no_data');
  assert.equal(result.comparison.winner, null);
  assert.equal(result.arms.withScheduled.tradeCount, 0);
  assert.equal(result.arms.gapOnly.tradeCount, 0);
});

test('partial universe coverage or a detected stream interruption prevents a completed comparison', () => {
  for (const missingSymbol of [true, false]) {
    const { engine, book, trade } = setup({ pairs: missingSymbol ? [pair('BTCUSDT'), pair('ETHUSDT')] : [pair('BTCUSDT')] });
    book(EPOCH); trade(EPOCH, 100);
    if (!missingSymbol) engine.ingest({ type: 'disconnect', symbol: 'BTCUSDT', venue: 'lbank', at: EPOCH + 1 });
    engine.finish(EPOCH + 1000);
    const report = engine.report();
    assert.equal(report.state, 'incomplete');
    assert.equal(report.reason, 'partial_public_data');
    assert.equal(report.feed.coverage.status, 'partial');
    assert.equal(report.comparison.complete, false);
    assert.equal(report.comparison.winner, null);
    if (missingSymbol) assert.deepEqual(report.feed.coverage.missingSymbols, ['ETHUSDT']);
  }
});

test('visible depth respects IOC price cap and does not invent unavailable quantity', () => {
  assert.deepEqual(visibleFill([[100, 0.2], [101, 0.3]], 1, 'buy', 100.5), { quantity: 0.2, value: 20, price: 100 });
  const filled = visibleFill([[100, 0.2], [101, 0.3]], 1, 'buy');
  assert.equal(filled.quantity, 0.5);
  assert.equal(filled.value, 50.3);
});

test('duplicate venue depth cannot replenish a partially closed position', () => {
  const { engine, gap } = setup();
  gap(EPOCH);
  const position = engine.arms.gapOnly.position;
  const quantity = position.remaining;
  const partial = (receiptOffset, exchangeOffset = 1000, depth = 0.2) => engine.ingest({
    type: 'lbankBook', symbol: 'BTCUSDT', at: EPOCH + receiptOffset,
    exchangeMs: EPOCH + exchangeOffset, bids: [[97, depth]], asks: [[97.02, 1]],
  });
  partial(1000);
  assert.ok(Math.abs(position.remaining - (quantity - 0.2)) < 1e-9);
  for (let offset = 1001; offset < 1006; offset++) partial(offset);
  assert.ok(Math.abs(position.remaining - (quantity - 0.2)) < 1e-9);
  assert.equal(engine.arms.gapOnly.trades.length, 0);
  partial(1006, 1000, 0.1);
  assert.ok(Math.abs(position.remaining - (quantity - 0.3)) < 1e-9);
  partial(1007); // Re-delivering the earlier depth at the same source time is still a duplicate.
  assert.ok(Math.abs(position.remaining - (quantity - 0.3)) < 1e-9);
  partial(1008, 1008);
  assert.ok(Math.abs(position.remaining - (quantity - 0.5)) < 1e-9);
  assert.equal(engine.arms.withScheduled.position.remaining, position.remaining);
});

test('paper loss-threshold experiment is independent, uses 5% of hypothetical balance and cannot fabricate missing quotes', () => {
  const { engine, book } = setup();
  assert.throws(() => engine.startLossExperiment({ balanceUsdt: 40, symbol: 'BTCUSDT', side: 'buy' }), /quote_or_size_unavailable/);
  book(EPOCH);
  const opened = engine.startLossExperiment({ balanceUsdt: 40, symbol: 'BTCUSDT', side: 'buy' }, EPOCH);
  assert.equal(opened.openPosition.lossTargetUsdt, 2);
  assert.equal(opened.openPosition.deadlineAt, EPOCH + 600_000);
  book(EPOCH + 1000, 97, 97.02);
  assert.equal(engine.lossExperiment.trades[0].reason, 'paper_loss_threshold');
  assert.ok(engine.lossExperiment.trades[0].netAfterFeesUsdt < -2, 'an observed price jump can overshoot the threshold');
  assert.equal(engine.arms.gapOnly.trades.length, 0);
  assert.equal(engine.arms.withScheduled.trades.length, 0);
});

test('paper experiment may end with a profit at its deadline; a loss is not forced', () => {
  const { engine, book, trade } = setup();
  book(EPOCH);
  trade(EPOCH, 100);
  engine.startLossExperiment({ balanceUsdt: 40, symbol: 'BTCUSDT', side: 'buy' }, EPOCH);
  engine.stopEntries('operator_stop', EPOCH + 1);
  book(EPOCH + 600_000, 102, 102.02);
  assert.equal(engine.state, 'completed');
  assert.equal(engine.lossExperiment.trades[0].reason, 'maximum_hold');
  assert.ok(engine.lossExperiment.trades[0].netAfterFeesUsdt > 0);
});

test('public depth parser uses verified unit-compatible quantities and rejects stale/malformed books', () => {
  const frame = { x: 3, z: 3, w: EPOCH,
    b: Array.from({ length: 25 }, (_, i) => [String(100 - i * 0.01), '2']),
    s: Array.from({ length: 25 }, (_, i) => [String(100.02 + i * 0.01), '3']) };
  const event = lbankDepthEvent(frame, pair('BTCUSDT'), EPOCH);
  assert.equal(event.bids[0][1], 2);
  assert.equal(event.asks[0][1], 3);
  assert.equal(lbankDepthEvent(frame, pair('BTCUSDT'), EPOCH + 751), null);
  assert.equal(lbankDepthEvent({ ...frame, b: [] }, pair('BTCUSDT'), EPOCH), null);
  assert.equal(lbankDepthEvent(frame, { ...pair('BTCUSDT'), lbank: { ...pair('BTCUSDT').lbank, volumeMultiple: 0.001 } }, EPOCH), null);
  assert.deepEqual(decodePublicFrame(Buffer.from(JSON.stringify(frame)).toString('base64')), frame);
});
