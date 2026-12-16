const FEE = .0006;
const ENTRY_WINDOW_MS = 500;
const EXIT_LIMIT_MS = 30000;
const INITIAL_CASH = 250;
const positive = x => Number.isFinite(x) && x > 0;

function walk(levels, quantity, side, limit) {
  let filled = 0, value = 0;
  for (const [price, available] of levels) {
    if (limit !== undefined && (side === 'buy' ? price > limit : price < limit)) break;
    const size = Math.min(available, quantity - filled);
    if (size <= 0) break;
    filled += size;
    value += size * price;
  }
  return { quantity: filled, value };
}

function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function bookFresh(book, now, receiptLimit, exchangeLimit) {
  if (!book) return false;
  const receiveAge = now.monoMs - book.at.monoMs;
  const exchangeAge = now.wallMs - book.exchangeMs;
  return receiveAge >= 0 && receiveAge <= receiptLimit && exchangeAge >= -500 && exchangeAge <= exchangeLimit;
}

function entryGate(signal, book, now) {
  if (!bookFresh(book, now, 500, 750)) return 'missing_or_stale_entry_book';
  const bid = book.bids[0][0], ask = book.asks[0][0];
  if (2 * (ask - bid) / (ask + bid) > .0015) return 'spread_above_0_15pct';
  const sign = signal.side === 'buy' ? 1 : -1;
  const quote = sign === 1 ? ask : bid;
  if (sign * (signal.signalPrice / quote - 1) < .003) return 'cross_venue_gap_below_0_30pct';
  return null;
}

export class PaperBasket {
  constructor({ delayMs, seed, now, book, quote, journal, maxNotional = 1000, schedule = setTimeout, cancel = clearTimeout }) {
    Object.assign(this, { delayMs, seed, now, book, quote, journal, maxNotional, schedule, cancel });
    this.cash = INITIAL_CASH;
    this.id = delayMs + 'ms';
    this.random = random(seed);
    this.holds = [];
    this.position = null;
    this.pending = null;
    this.nextEntryAt = -Infinity;
    this.nextBySymbol = new Map();
    this.reasons = {};
    this.signals = 0;
    this.intents = 0;
    this.fills = 0;
    this.closed = 0;
    this.canceled = 0;
    this.fees = 0;
    this.realized = 0;
    this.recent = [];
  }

  record(event, fields) {
    const row = { event, basket: this.id, ...fields };
    this.journal(row);
    if (event !== 'paper_rejected') {
      this.recent.push(row);
      if (this.recent.length > 16) this.recent.shift();
    }
  }

  reject(signal, reason) {
    this.reasons[reason] = (this.reasons[reason] ?? 0) + 1;
    this.record('paper_rejected', { signalId: signal.id, symbol: signal.symbol, reason, at: this.now() });
  }

  signal(signal, paused) {
    this.signals++;
    const at = signal.at.monoMs;
    const reason = paused ? 'paused' : this.halted ? 'unresolved_position' :
      this.pending || this.position ? 'basket_busy' :
      at < this.nextEntryAt ? 'global_cooldown' :
      at < (this.nextBySymbol.get(signal.symbol) ?? -Infinity) ? 'pair_cooldown' :
      entryGate(signal, this.book(signal.symbol), signal.at);
    if (reason) { this.reject(signal, reason); return; }
    const notional = Math.min(this.maxNotional, .95 * 18 * this.cash);
    if (notional < 5) { this.reject(signal, 'insufficient_paper_capital'); return; }
    const limit = signal.limitPrice ?? signal.signalPrice * (signal.side === 'buy' ? .9988 : 1.0012);
    this.pending = { signal, notional, limit, quantity: notional / limit,
      arrival: at + this.delayMs, expires: at + this.delayMs + ENTRY_WINDOW_MS };
    this.intents++;
    this.record('paper_order', { signalId: signal.id, symbol: signal.symbol, side: signal.side,
      signalAt: signal.at, orderArrivalMs: this.pending.arrival, expiresMs: this.pending.expires,
      limit, requestedQuantity: this.pending.quantity, requestedNotional: notional });
    this.entryTimer = this.schedule(() => this.cancelEntry('no_new_book_within_500ms'),
      Math.max(0, this.pending.expires - this.now().monoMs));
  }

  cancelEntry(reason, at = this.now()) {
    if (!this.pending) return;
    const { signal } = this.pending;
    this.pending = null;
    this.cancel(this.entryTimer);
    this.canceled++;
    this.reasons[reason] = (this.reasons[reason] ?? 0) + 1;
    this.record('paper_cancel', { signalId: signal.id, symbol: signal.symbol, at, reason });
  }

  onBook(symbol, book, paused) {
    const pending = this.pending;
    if (pending?.signal.symbol === symbol) {
      if (paused) this.cancelEntry('paused', book.at);
      else if (book.at.monoMs > pending.expires) this.cancelEntry('entry_window_expired', book.at);
      else if (book.at.monoMs >= pending.arrival) this.fillEntry(pending, book);
    }
    const pos = this.position;
    if (pos?.signal.symbol !== symbol || !pos.extended || pos.exiting ||
        !bookFresh(book, book.at, 1000, 1500)) return;
    const long = pos.signal.side === 'buy';
    const exitQuote = long ? book.bids[0][0] : book.asks[0][0];
    if ((long ? 1 : -1) * (exitQuote / pos.entryPrice - 1) <= -.005) {
      const stopDue = book.at.monoMs + this.delayMs;
      if (stopDue < pos.due) {
        pos.due = stopDue;
        pos.exitReason = 'extended_stop';
        this.record('paper_stop', { signalId: pos.signal.id, symbol, at: book.at, exitQuote });
        this.queueExit(pos, pos.due);
      }
    }
  }

  fillEntry(pending, book) {
    const { signal, quantity, limit } = pending;
    const at = book.at;
    const reason = entryGate(signal, book, at);
    if (reason) { this.cancelEntry(reason, at); return; }
    const result = walk(signal.side === 'buy' ? book.asks : book.bids, quantity, signal.side, limit);
    if (!positive(result.quantity)) { this.cancelEntry('limit_not_marketable', at); return; }
    this.cancel(this.entryTimer);
    this.pending = null;
    this.fills++;
    const entryFee = result.value * FEE;
    this.fees += entryFee;
    this.realized -= entryFee;
    this.cash -= entryFee;
    if (!this.holds.length) {
      this.holds = Array(5).fill(false);
      this.holds[Math.floor(5 * this.random())] = true;
    }
    const extended = this.holds.pop();
    const holdMs = extended ? 600000 : 3000 + Math.floor(2001 * this.random());
    const entryPrice = result.value / result.quantity;
    const pos = { signal, entryPrice, extended, holdMs, remaining: result.quantity,
      entryAt: at, due: at.monoMs + holdMs + this.delayMs, exitReason: 'holding_period', lastExitBook: null };
    this.position = pos;
    this.nextEntryAt = at.monoMs + 300000;
    this.nextBySymbol.set(signal.symbol, at.monoMs + 600000);
    const quote = this.quote(signal.symbol, signal.side, at.wallMs);
    const gapToFillBps = quote?.usable ? (signal.side === 'buy' ? 1 : -1) *
      10000 * (quote.binance.lastTrade / entryPrice - 1) : null;
    this.record('paper_entry', { signalId: signal.id, symbol: signal.symbol, side: signal.side,
      price: entryPrice, quantity: result.quantity, remainderCanceled: Math.max(0, quantity - result.quantity),
      fee: entryFee, at, signalToFillMs: at.monoMs - signal.at.monoMs,
      arrivalToFillMs: at.monoMs - pending.arrival, holdMs, extended, quote, gapToFillBps });
    this.queueExit(pos, pos.due);
  }

  queueExit(pos, due) {
    this.cancel(this.exitTimer);
    this.exitTimer = this.schedule(() => this.tryExit(pos), Math.max(0, due - this.now().monoMs));
  }

  tryExit(pos) {
    if (this.halted || this.position !== pos) return;
    const at = this.now();
    if (at.monoMs < pos.due) { this.queueExit(pos, pos.due); return; }
    pos.exiting = true;
    const { symbol, id: signalId } = pos.signal;
    const book = this.book(symbol);
    const long = pos.signal.side === 'buy';
    const side = long ? 'sell' : 'buy';
    if (bookFresh(book, at, 1000, 1500) && book !== pos.lastExitBook) {
      const fill = walk(long ? book.bids : book.asks, pos.remaining, side);
      if (positive(fill.quantity)) {
        const fee = fill.value * FEE;
        const net = (long ? 1 : -1) * (fill.value - fill.quantity * pos.entryPrice) - fee;
        pos.remaining = Math.max(0, pos.remaining - fill.quantity);
        pos.lastExitBook = book;
        this.cash += net;
        this.realized += net;
        this.fees += fee;
        const flat = pos.remaining <= 1e-9;
        this.record('paper_exit', { signalId, symbol, side, at, price: fill.value / fill.quantity,
          quantity: fill.quantity, fee, net, flat, remaining: flat ? 0 : pos.remaining,
          reason: pos.exitReason, exitDelayBeyondScheduledMs: at.monoMs - pos.due,
          quote: this.quote(symbol, side, at.wallMs) });
        if (flat) { this.closed++; this.position = null; return; }
      }
    }
    if (at.monoMs - pos.due >= EXIT_LIMIT_MS) {
      this.halted = true;
      this.record('paper_unresolved', { signalId, symbol, remaining: pos.remaining, at, reason: 'exit_timeout' });
      return;
    }
    this.queueExit(pos, at.monoMs + 100);
  }

  finish() {
    this.cancelEntry('collector_stopped');
    this.cancel(this.exitTimer);
    const pos = this.position;
    if (pos && !this.halted) this.record('paper_unresolved', { signalId: pos.signal.id,
      symbol: pos.signal.symbol, remaining: pos.remaining, at: this.now(), reason: 'collector_stopped' });
  }

  snapshot() {
    const pos = this.position, now = this.now();
    const book = pos && this.book(pos.signal.symbol);
    const long = pos?.signal.side === 'buy';
    return { id: this.id, delayMs: this.delayMs, seed: this.seed,
      initialCash: INITIAL_CASH, cash: this.cash, signals: this.signals, intents: this.intents,
      fills: this.fills, closed: this.closed, canceled: this.canceled,
      fees: this.fees, realized: this.realized, halted: Boolean(this.halted), reasons: this.reasons,
      pending: this.pending ? { symbol: this.pending.signal.symbol, side: this.pending.signal.side,
        quantity: this.pending.quantity, limit: this.pending.limit } : null,
      position: pos ? { symbol: pos.signal.symbol, side: pos.signal.side, remaining: pos.remaining,
        entryPrice: pos.entryPrice, holdMs: pos.holdMs, extended: pos.extended,
        markLevels: bookFresh(book, now, 1000, 1500) ? (long ? book.bids : book.asks) : null } : null,
      recent: this.recent.map(({ quote, ...row }) => row),
    };
  }
}

export function markPaper(basket) {
  const { position } = basket;
  if (!position) return { ...basket, unrealized: 0 };
  const { markLevels, ...publicPosition } = position;
  const long = position.side === 'buy';
  const mark = markLevels ? walk(markLevels, position.remaining, long ? 'sell' : 'buy') : null;
  const unrealized = mark && mark.quantity >= position.remaining - 1e-9 ?
    (long ? 1 : -1) * (mark.value - mark.quantity * position.entryPrice) - mark.value * FEE : null;
  return { ...basket, position: publicPosition, unrealized };
}
