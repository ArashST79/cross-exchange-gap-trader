import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

// Frozen strategy thresholds. Live authorization may not weaken these.
export const SIGNAL_MOVE_BPS = 150;
export const MOVE_WINDOW_MS = 100;
export const MIN_EXECUTABLE_GAP_BPS = 30;
export const MAX_LBANK_SPREAD_BPS = 15;

// Entry pricing scales with the size of the Binance jump instead of using fixed
// bps. Bigger move -> room to pay more through the touch and to tolerate a wider
// LBank spread. Coefficients are deliberately named so they can be tuned.
export const ENTRY_LIMIT_SHARE_OF_JUMP = 0.5;   // limit gap = half the jump
export const ENTRY_SPREAD_SHARE_OF_JUMP = 0.25; // spread cap = quarter of the jump, floored at 15 bps
export const ENTRY_LIMIT_MIN_BPS = 5;
export const ENTRY_LIMIT_MAX_BPS = 50;
export const ENTRY_SPREAD_MIN_BPS = 15; // owner floor: never tighter than the old fixed cap
export const ENTRY_SPREAD_MAX_BPS = 30;
// Used only when a signal carries no move size (fixtures, replays).
export const ENTRY_DEFAULT_MOVE_BPS = 40;
// After paying the limit offset, the trade must still keep this much edge over
// Binance. Half the jump goes to the limit, so a fixed 30 bps floor would reject
// every jump below 60 bps; the floor scales with the jump instead.
export const ENTRY_MIN_EDGE_BPS = 15;
export const ENTRY_MIN_EDGE_SHARE_OF_JUMP = 0.25;

export function entryMinEdgeBps(moveBps) {
  const move = Number.isFinite(moveBps) ? Math.abs(moveBps) : ENTRY_DEFAULT_MOVE_BPS;
  const raw = Math.round(move * ENTRY_MIN_EDGE_SHARE_OF_JUMP);
  return Math.min(MIN_EXECUTABLE_GAP_BPS, Math.max(ENTRY_MIN_EDGE_BPS, raw));
}

export function entryLimitThroughBps(moveBps) {
  const move = Number.isFinite(moveBps) ? Math.abs(moveBps) : ENTRY_DEFAULT_MOVE_BPS;
  const raw = Math.round(move * ENTRY_LIMIT_SHARE_OF_JUMP);
  return Math.min(ENTRY_LIMIT_MAX_BPS, Math.max(ENTRY_LIMIT_MIN_BPS, raw));
}

export function entryMaxSpreadBps(moveBps) {
  const move = Number.isFinite(moveBps) ? Math.abs(moveBps) : ENTRY_DEFAULT_MOVE_BPS;
  const raw = Math.round(move * ENTRY_SPREAD_SHARE_OF_JUMP);
  return Math.min(ENTRY_SPREAD_MAX_BPS, Math.max(ENTRY_SPREAD_MIN_BPS, raw));
}

const clock = () => ({
  wallMs: performance.timeOrigin + performance.now(),
  monoMs: performance.now(),
});
const positive = n => Number.isFinite(n) && n > 0;
const duration = (from, to) => to && from && to.monoMs - from.monoMs;

export class Market {
  constructor({ historyLimit = 8192 } = {}) {
    this.historyLimit = historyLimit;
    this.rows = new Map();
  }

  push(symbol, venue, quote) {
    const row = this.rows.get(symbol) ?? { binance: [], lbank: [], binanceBook: [] };
    this.rows.set(symbol, row);
    const series = row[venue];
    const previous = series.at(-1);
    if (!positive(quote.at.wallMs) || (previous && quote.at.wallMs < previous.at.wallMs)) return;
    if (!quote.invalid && previous && !previous.invalid &&
        ((venue === 'binance' && quote.id <= previous.id) ||
         (venue === 'binanceBook' && quote.exchangeMs < previous.exchangeMs) ||
         (venue === 'lbank' && quote.exchangeMs < previous.exchangeMs))) return;
    series.push(quote);
    // Retain recent receipts for retrospective fill joins. A missing sample stays missing.
    if (series.length >= this.historyLimit) series.splice(0, Math.floor(this.historyLimit / 2));
  }

  invalidate(symbol, venue, at = clock()) {
    this.push(symbol, venue, { at, invalid: true });
  }

  snapshot(symbol, side, targetMs) {
    const row = this.rows.get(symbol);
    const latest = series => {
      if (!series) return null;
      let low = 0, high = series.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (series[mid].at.wallMs <= targetMs) low = mid + 1;
        else high = mid;
      }
      return series[low - 1] ?? null;
    };
    const trade = latest(row?.binance);
    const book = latest(row?.lbank);
    const binanceBook = latest(row?.binanceBook);
    const quote = side === 'buy' ? book?.ask : book?.bid;
    const binanceAgeMs = trade ? targetMs - trade.at.wallMs : null;
    const lbankAgeMs = book ? targetMs - book.at.wallMs : null;
    const binanceExchangeAgeMs = trade?.exchangeMs ? targetMs - trade.exchangeMs : null;
    const lbankExchangeAgeMs = book?.exchangeMs ? targetMs - book.exchangeMs : null;
    // LBank-only freshness is enough to exit a known position. Binance freshness
    // is required for entries because the entry decision needs the cross-venue gap.
    const lbankUsable = Boolean(book && !book.invalid && positive(book.bid) && positive(book.ask) &&
      book.bid < book.ask && lbankAgeMs !== null && lbankAgeMs <= 500 &&
      lbankExchangeAgeMs !== null && lbankExchangeAgeMs >= -500 && lbankExchangeAgeMs <= 750);
    const binanceUsable = Boolean(trade && !trade.invalid && positive(trade.price) &&
      binanceAgeMs !== null && binanceAgeMs <= 500 &&
      binanceExchangeAgeMs !== null && binanceExchangeAgeMs >= -500 && binanceExchangeAgeMs <= 1000);
    const usable = lbankUsable && binanceUsable;
    const sign = side === 'buy' ? 1 : -1;
    // Binance top of book, needed for the exit gap (bid against bid, ask against ask).
    const bbAgeMs = binanceBook ? targetMs - binanceBook.at.wallMs : null;
    const bbExchangeAgeMs = binanceBook?.exchangeMs ? targetMs - binanceBook.exchangeMs : null;
    const binanceBookUsable = Boolean(binanceBook && positive(binanceBook.bid) && positive(binanceBook.ask) &&
      bbAgeMs !== null && bbAgeMs <= 500 && bbExchangeAgeMs !== null &&
      bbExchangeAgeMs >= -500 && bbExchangeAgeMs <= 1000);
    return {
      targetMs, side, usable, lbankUsable,
      binanceBook: binanceBook ? { bid: binanceBook.bid, ask: binanceBook.ask,
        bidQty: binanceBook.bidQty ?? null, askQty: binanceBook.askQty ?? null,
        receiptMs: binanceBook.at.wallMs, exchangeMs: binanceBook.exchangeMs,
        ageMs: bbAgeMs, exchangeAgeMs: bbExchangeAgeMs, usable: binanceBookUsable } : null,
      binance: trade && !trade.invalid ? { lastTrade: trade.price, receiptMs: trade.at.wallMs,
        exchangeMs: trade.exchangeMs, eventMs: trade.eventMs, ageMs: binanceAgeMs, exchangeAgeMs: binanceExchangeAgeMs } : null,
      lbank: book && !book.invalid ? { bid: book.bid, ask: book.ask, executablePrice: quote,
        levels: book.levels ?? null,
        receiptMs: book.at.wallMs, exchangeMs: book.exchangeMs, ageMs: lbankAgeMs, exchangeAgeMs: lbankExchangeAgeMs } : null,
      spreadBps: lbankUsable ? 20000 * (book.ask - book.bid) / (book.ask + book.bid) : null,
      directionalGapBps: usable ? sign * 10000 * (trade.price / quote - 1) : null,
      gapUsdt: usable ? trade.price - quote : null,
    };
  }
}

// Matches the supplied research engine's exchange-trade-time window and aggregate-ID reset.
export class Signals {
  constructor({ moveThresholdBps = SIGNAL_MOVE_BPS } = {}) {
    if (!(Number.isFinite(moveThresholdBps) && moveThresholdBps > 0)) throw Error('invalid_move_threshold');
    this.moveThresholdBps = moveThresholdBps;
    this.bySymbol = new Map();
  }

  invalidate(symbol) {
    this.bySymbol.delete(symbol);
  }

  observe(symbol, trade) {
    const state = this.bySymbol.get(symbol) ?? { window: [], lastSignalMs: -Infinity };
    this.bySymbol.set(symbol, state);
    if (trade.id <= state.id) return null;
    if (state.id !== undefined && trade.id !== state.id + 1) state.window = [];
    state.id = trade.id;
    const age = trade.at.wallMs - trade.exchangeMs;
    if (age < -500 || age > 1000 || trade.exchangeMs < (state.window.at(-1)?.exchangeMs ?? 0)) {
      state.window = [];
      return null;
    }
    while (state.window.length && state.window[0].exchangeMs < trade.exchangeMs - MOVE_WINDOW_MS) state.window.shift();
    const baseline = state.window[0];
    state.window.push(trade);
    if (!baseline || trade.at.wallMs - state.lastSignalMs < 2000) return null;
    const move = trade.price / baseline.price - 1;
    if (Math.abs(move) < this.moveThresholdBps / 10000) return null;
    state.lastSignalMs = trade.at.wallMs;
    return { id: randomUUID(), symbol, side: move > 0 ? 'buy' : 'sell',
      at: trade.at, moveBps: move * 10000, baseline: baseline.price, signalPrice: trade.price };
  }
}

// Exit policy: gap thresholds tighten with time, a hard 50 bps net stop applies
// from the first fill, and a drawn maximum-hold deadline forces the close.
export const EXIT_MIN_HOLD_MS = 10000; // owner: no exit action at all in the first 10 s
export const EXIT_GAP_EARLY_BPS = 60; // hard early: 60 bps for the first 10 minutes
export const EXIT_GAP_LATE_BPS = 15;
export const EXIT_GAP_TIGHTEN_MS = 600000; // thresholds relax after 10 minutes
// Half of the trades only become eligible for a gap exit after one minute.
export const EXIT_LATE_GAP_SHARE = 0.5;
// Deadline draws are skewed to the long end: sqrt(u) averages 2/3 of the window,
// so a 5-20 min range averages ~15 min instead of ~12.5.
export const HOLD_SKEW = 0.5;
export const EXIT_LATE_GAP_GATE_MS = 600000; // late mode: no gap exit at all before 10 minutes
export const EXIT_STOP_BPS = 100; // safety net at 1% of notional
export const EXIT_WATCH_BPS = 50;  // monitoring level: logged, never closes

export function requiredExitGapBps(elapsedMs) {
  return elapsedMs < EXIT_GAP_TIGHTEN_MS ? EXIT_GAP_EARLY_BPS : EXIT_GAP_LATE_BPS;
}

// Long: LBank bid must exceed Binance bid. Short: LBank ask must sit below
// Binance ask. Bid-against-bid and ask-against-ask, never last trade.
export function exitGapBps({ side, lbankBid, lbankAsk, binanceBid, binanceAsk }) {
  // No Binance book means the gap is unknown, not zero and not a reason to exit.
  if (side === 'buy') {
    if (!positive(lbankBid) || !positive(binanceBid)) return null;
    return (lbankBid / binanceBid - 1) * 10000;
  }
  if (!positive(lbankAsk) || !positive(binanceAsk)) return null;
  return (1 - lbankAsk / binanceAsk) * 10000;
}

// Net P&L in bps of entry notional, after actual entry fees and an estimated
// exit fee. Exit value uses the price we could actually get for this size.
export function estimateNetBps({ side, entryPrice, quantity, entryFees, exitPrice, feeRate }) {
  if (!positive(entryPrice) || !positive(quantity) || !positive(exitPrice)) return null;
  const entryValue = entryPrice * quantity;
  const exitValue = exitPrice * quantity;
  const gross = side === 'buy' ? exitValue - entryValue : entryValue - exitValue;
  const fees = (Number.isFinite(entryFees) ? entryFees : 0) + exitValue * (Number.isFinite(feeRate) ? feeRate : 0);
  return { netBps: ((gross - fees) / entryValue) * 10000, gross, fees, entryValue, exitValue };
}

// Priority: stop loss, then maximum hold, then the normal favourable gap.
export function decideExit({ side, entryPrice, quantity, entryFees, feeRate, exitPrice,
  lbankBid, lbankAsk, binanceBid, binanceAsk, elapsedMs, maxHoldMs,
  stopBps = EXIT_STOP_BPS, minHoldMs = EXIT_MIN_HOLD_MS,
  gapGateMs = EXIT_MIN_HOLD_MS, gapBpsOverride = null }) {
  const pnl = estimateNetBps({ side, entryPrice, quantity, entryFees, exitPrice, feeRate });
  const gap = exitGapBps({ side, lbankBid, lbankAsk, binanceBid, binanceAsk });
  // The stop is the safety net and applies from the first fill, inside the 10 s
  // window too. It is a software close, never a resting stop order at the venue.
  if (pnl && pnl.netBps <= -stopBps) {
    return { reason: 'stop_loss_' + stopBps + 'bps', ...pnl, gapBps: gap };
  }
  // Half the stop distance is a watch level only: it is recorded so a deteriorating
  // trade is visible, but it never closes the position.
  if (pnl && pnl.netBps <= -EXIT_WATCH_BPS) {
    return { reason: 'watch_50bps', ...pnl, gapBps: gap };
  }
  if (elapsedMs >= maxHoldMs) return { reason: 'maximum_hold', ...pnl, gapBps: gap };
  // Gap exits are gated by time. Half of the trades use the standard gate (from
  // the 10 s minimum hold, 10 bps until 60 s); the other half allow no gap exit at
  // all until 1 minute, then require the late threshold.
  if (elapsedMs >= gapGateMs) {
    const required = gapBpsOverride ?? requiredExitGapBps(elapsedMs);
    if (gap !== null && gap >= required) return { reason: 'opposite_gap', ...pnl, gapBps: gap, requiredGapBps: required };
  }
  return null;
}

// An extended hold exits early when price moves this far against the entry.
export { clock };
