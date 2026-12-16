import { darkexPublicAdapter } from './public-adapter.mjs';
import { ConfirmedJumpSignals, readJumpThreshold } from '../live/confirmed-jump-signals.mjs';
import { ENTRY_GAP_BPS, jumpGapEntry, readEntryPriceWeight } from '../live/jump-gap-entry.mjs';
import { PaperBasket } from '../paper.mjs';
import { clock } from '../strategy.mjs';

const symbol = 'ETHUSDT';
const threshold = await readJumpThreshold('config/darkex-jump-threshold.json');
const weight = await readEntryPriceWeight('entry-price-weight.json') / 100;
const fresh = (book, at, limit) => book && Number.isSafeInteger(book.exchangeMs) &&
  at.wallMs - book.exchangeMs >= -500 && at.wallMs - book.exchangeMs <= limit &&
  at.monoMs - book.at.monoMs <= limit && book.bid > 0 && book.ask > book.bid;

function createSession({ venue, referenceVenue, symbols, mode, emit }) {
  const detector = new ConfirmedJumpSignals({ confirmations: 1 });
  detector.setThreshold(threshold);
  let darkex, binance, lastTrade;
  let counters = { bookUpdates: 0, referenceBookUpdates: 0, tradeUpdates: 0, candidates: 0 };
  const record = row => emit({ at: clock(), ...row });
  const basket = mode === 'paper' ? new PaperBasket({
    delayMs: 350, seed: 1, maxNotional: 20, now: clock, book: () => darkex, journal: record,
    quote: () => ({ binance: { lastTrade: lastTrade?.price } }),
  }) : null;

  function evaluate(at) {
    if (!detector.hasPendingConfirmation(symbol, at) || !fresh(darkex, at, 2000) ||
        !fresh(binance, at, 500)) return;
    const view = { lbankUsable: true, lbank: darkex, binanceBook: { ...binance, usable: true } };
    const signal = detector.take(symbol, at, side => jumpGapEntry({ side }, view).ok);
    if (!signal) return;
    const plan = jumpGapEntry(signal, view, { priceTick: 0.01 }, weight);
    if (!plan.ok) {
      record({ event: 'signal_skipped', symbol, signalId: signal.id, side: signal.side, reason: plan.reason });
      return;
    }
    counters.candidates++;
    record({ event: 'entry_candidate', symbol, signalId: signal.id, side: signal.side,
      moveBps: signal.moveBps, gapBps: plan.gapBps, referencePrice: plan.reference,
      spreadBps: 20000 * (darkex.ask - darkex.bid) / (darkex.ask + darkex.bid), price: plan.price });
    basket?.signal({ ...signal, limitPrice: plan.price }, false);
  }

  record({ event: 'startup', venue, referenceVenue, mode, symbols, tradingSymbols: symbols,
    moveThresholdBps: threshold, minGapBps: ENTRY_GAP_BPS, triggerMode: 'confirmed_binance_jump' });
  return {
    trade(_, trade) {
      lastTrade = trade;
      counters.tradeUpdates++;
      detector.observe(symbol, trade);
      evaluate(trade.at);
    },
    book(_, book) {
      darkex = { ...book, ...book.levels };
      counters.bookUpdates++;
      basket?.onBook(symbol, darkex);
      evaluate(book.at);
    },
    referenceBook(_, book) {
      binance = book;
      counters.referenceBookUpdates++;
      evaluate(book.at);
    },
    down(feed) {
      if (feed === 'execution') darkex = undefined;
      if (feed === 'referenceBook') binance = undefined;
      if (feed === 'reference') {
        lastTrade = undefined;
        detector.invalidate(symbol);
      }
    },
    heartbeat() {
      record({ event: 'heartbeat', ...counters, confirmed: detector.stats.confirmed, ordersSubmitted: 0,
        tradingState: basket ? 'simulating' : 'waiting' });
      counters = { bookUpdates: 0, referenceBookUpdates: 0, tradeUpdates: 0, candidates: 0 };
    },
    finish() {
      basket?.finish();
      this.heartbeat();
      record({ event: 'summary', ordersSubmitted: 0 });
    },
  };
}

export default { ...darkexPublicAdapter(symbol), id: 'binance-darkex-confirmed', createSession };
