import { Market, Signals, clock } from '../strategy.mjs';
import { PaperBasket } from '../paper.mjs';

export function createMarketSession({ venue, referenceVenue, symbols, emit, mode = 'monitor',
  moveBps = 60, minGapBps = 70, maxSpreadBps = 15, paperDelayMs = 200, now = clock }) {
  const supported = new Set(symbols);
  const market = new Market({ historyLimit: 256 });
  const signals = new Signals({ moveThresholdBps: moveBps });
  const books = new Map();
  const record = row => emit({ ...row, at: row.at ?? now() });
  const paper = mode === 'paper' ? new PaperBasket({
    delayMs: paperDelayMs, seed: 1, now, book: symbol => books.get(symbol),
    quote: (symbol, side, ms) => market.snapshot(symbol, side, ms), journal: record,
  }) : null;
  let bookUpdates = 0;
  let tradeUpdates = 0;
  record({ event: 'startup', mode, venue, referenceVenue, symbols,
    tradingSymbols: paper ? symbols : [], moveThresholdBps: moveBps, minGapBps });

  return {
    trade(symbol, trade) {
      if (!supported.has(symbol) || !Number.isSafeInteger(trade.id) || !Number.isSafeInteger(trade.exchangeMs) ||
          !(trade.price > 0) || !Number.isFinite(trade.price)) return;
      market.push(symbol, 'binance', trade);
      tradeUpdates++;
      const signal = signals.observe(symbol, trade);
      if (!signal) return;
      const quote = market.snapshot(symbol, signal.side, now().wallMs);
      const reason = !quote.usable ? 'quote_not_usable'
        : quote.directionalGapBps < minGapBps ? 'gap_below_minimum'
        : quote.spreadBps > maxSpreadBps ? 'spread_above_cap' : null;
      record({ event: reason ? 'signal_skipped' : 'entry_candidate', symbol, side: signal.side, signalId: signal.id,
        moveBps: signal.moveBps, gapBps: quote.directionalGapBps, spreadBps: quote.spreadBps,
        referencePrice: quote.binance?.lastTrade ?? null, reason });
      if (!reason) paper?.signal(signal, false);
    },
    book(symbol, book) {
      const { bid, ask, levels, exchangeMs } = book;
      if (!supported.has(symbol) || !Number.isSafeInteger(exchangeMs) || !(bid > 0 && ask > bid) ||
          !levels?.bids?.length || !levels?.asks?.length) return;
      market.push(symbol, 'lbank', book);
      const previous = books.get(symbol);
      if (previous && previous.exchangeMs > exchangeMs) return;
      books.set(symbol, { ...book, ...levels });
      bookUpdates++;
      paper?.onBook(symbol, books.get(symbol));
    },
    down(feed) {
      for (const symbol of symbols) {
        market.invalidate(symbol, feed === 'reference' ? 'binance' : 'lbank', now());
        if (feed === 'reference') signals.invalidate(symbol);
        else books.delete(symbol);
      }
    },
    heartbeat() {
      record({ event: 'heartbeat', bookUpdates, tradeUpdates, ordersSubmitted: 0, tradingState: paper ? 'simulating' : 'waiting' });
      bookUpdates = tradeUpdates = 0;
    },
    finish() {
      paper?.finish();
      this.heartbeat();
      record({ event: 'summary', ordersSubmitted: 0 });
    },
  };
}
