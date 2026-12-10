import { randomUUID } from 'node:crypto';
export class BookSignals {
  constructor({ thresholdBps = 100, windowMs = 100, cooldownMs = 2000 } = {}) {
    this.thresholdBps = thresholdBps;
    this.windowMs = windowMs;
    this.cooldownMs = cooldownMs;
    this.states = new Map();
  }
  invalidate(symbol) { this.states.delete(symbol); }
  observe(symbol, book) {
    if (!(book.bid > 0 && book.ask > book.bid && Number.isSafeInteger(book.id) &&
          Number.isFinite(book.exchangeMs) && Number.isFinite(book.at?.wallMs))) {
      this.invalidate(symbol);
      return null;
    }
    let state = this.states.get(symbol);
    if (!state) { state = { rows: [], lastSignal: -Infinity, id: -Infinity }; this.states.set(symbol, state); }
    if (book.id <= state.id) return null;
    state.id = book.id;
    const age = book.at.wallMs - book.exchangeMs;
    if (age < -500 || age > 1000 || book.exchangeMs < (state.rows.at(-1)?.exchangeMs ?? 0)) {
      state.rows = [];
      return null;
    }
    while (state.rows.length && state.rows[0].exchangeMs < book.exchangeMs - this.windowMs) state.rows.shift();
    const baseline = state.rows[0];
    state.rows.push(book);
    if (!baseline || book.at.wallMs - state.lastSignal < this.cooldownMs) return null;
    const up = 10000 * (book.bid / baseline.bid - 1);
    const down = 10000 * (book.ask / baseline.ask - 1);
    const side = up >= this.thresholdBps ? 'buy' : down <= -this.thresholdBps ? 'sell' : null;
    if (!side) return null;
    state.lastSignal = book.at.wallMs;
    return { id: randomUUID(), symbol, side, at: book.at, exchangeMs: book.exchangeMs,
      moveBps: side === 'buy' ? up : down, bid: book.bid, ask: book.ask,
      baselineBid: baseline.bid, baselineAsk: baseline.ask };
  }
}
