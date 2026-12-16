import { kharakiHold, kharakiClock } from './live/lbank-kharaki.mjs';
import { drawLbankExitPolicy, stagedExitGapBps } from './live/lbank-exit-policy.mjs';
import {runCycleEntries} from './live/cycle-retries.mjs';
import {LbankCycleClock,awaitEntryCycle} from './live/cycle-entry.mjs';
import { jumpGapEntry, ENTRY_GAP_BPS } from './live/jump-gap-entry.mjs';
import { randomInt, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { MultiWindowSignals } from './live/multi-window-signals.mjs';
import { ConfirmedJumpSignals } from './live/confirmed-jump-signals.mjs';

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

// The trade list may publish an IOC's executions separately. The strategy owns
// one entry from flat. Bound any position it adopts by the actual order sent.
function verifiedKharakiPosition(account, entryState) {
  const sent = entryState.entry?.submittedQuantity;
  return Boolean(entryState.orderId && positive(sent) && account?.flat === false &&
    account.accountPositionCount === 1 && account.openOrderCount === 0 &&
    account.positionSide === entryState.side && positive(account.positionQuantity) &&
    account.positionQuantity <= sent * (1 + 1e-12));
}
const isStopLoss = reason => /^stop_loss_\d+bps$/.test(reason ?? '');
const duration = (from, to) => to && from && to.monoMs - from.monoMs;

export class Market {
  constructor({ historyMs = Infinity } = {}) {
    this.rows = new Map();
    this.historyMs = historyMs;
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
    const cutoff = quote.at.wallMs - this.historyMs;
    if (series[0].at.wallMs < cutoff - 1000) {
      const keepFrom = series.findIndex(sample => sample.at.wallMs >= cutoff);
      if (keepFrom > 0) series.splice(0, keepFrom);
    }
    if (series.length >= 8192) series.splice(0, 4096);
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
  gapGateMs = EXIT_MIN_HOLD_MS, gapBpsOverride = null, gapBeforeWatch = false, gapSteps = null }) {
  const pnl = estimateNetBps({ side, entryPrice, quantity, entryFees, exitPrice, feeRate });
  const gap = exitGapBps({ side, lbankBid, lbankAsk, binanceBid, binanceAsk });
  // The stop applies from the first fill, before any gap-exit holding gate. It is a software close, never a resting stop order at the venue.
  if (pnl && pnl.netBps <= -stopBps) {
    return { reason: 'stop_loss_'+stopBps+'bps', ...pnl, gapBps: gap };
  }
  // Monitoring only. Widening the stop moves this threshold proportionally.
  const watchBps = Math.floor(stopBps / 2);
  const watching = pnl && pnl.netBps <= -watchBps;
  if (watching && !gapBeforeWatch && !gapSteps) {
    return { reason: 'watch_' + watchBps + 'bps', watchBps, ...pnl, gapBps: gap };
  }
  if (elapsedMs >= maxHoldMs) return { reason: 'maximum_hold', ...pnl, gapBps: gap };
  // Staged LBank plans use their elapsed-time tiers; older venue plans retain
  // their existing gate and optional threshold override.
  if (elapsedMs >= gapGateMs) {
    const required = gapSteps ? stagedExitGapBps(gapSteps, elapsedMs) : gapBpsOverride ?? requiredExitGapBps(elapsedMs);
    if (gap !== null && gap >= required) return { reason: 'opposite_gap', ...pnl, gapBps: gap, requiredGapBps: required };
  }
  if (watching) return { reason: 'watch_' + watchBps + 'bps', watchBps, ...pnl, gapBps: gap };
  return null;
}

// An extended hold exits early when price moves this far against the entry.
export function adverseStopHit(side, entryPrice, executablePrice, stopBps) {
  if (!positive(entryPrice) || !positive(executablePrice) || !(stopBps > 0)) return false;
  const move = (executablePrice / entryPrice - 1) * 10000;
  // Tolerance absorbs float error at the exact threshold (99.5/100 is -49.9999...).
  return side === 'buy' ? move <= -stopBps + 1e-9 : move >= stopBps - 1e-9;
}

const acceptable = (quote, minGapBps, maxSpreadBps = MAX_LBANK_SPREAD_BPS) =>
  quote.usable && quote.spreadBps <= maxSpreadBps && quote.directionalGapBps >= minGapBps;

// Executable base quantity available at or inside a limit price.
export function depthBase(quote, side, limitPrice) {
  const levels = side === 'buy' ? quote?.lbank?.levels?.asks : quote?.lbank?.levels?.bids;
  if (!Array.isArray(levels) || !positive(limitPrice)) return null;
  let base = 0;
  for (const [price, quantity] of levels) {
    if (!positive(price) || !positive(quantity)) continue;
    if (side === 'buy' ? price > limitPrice : price < limitPrice) break;
    base += quantity;
  }
  return base;
}

function limits(rules, side, quote, quoteNotional, guardBps, maxBaseQuantity, referencePrice = false, plannedPrice = null) {
  if (![rules.priceTick, rules.volumeTick, rules.minVolume, rules.contractMultiplier].every(positive)) throw Error('invalid_instrument_rules');
  // Round inward so neither side crosses its approved slippage cap.
  const sign = side === 'buy' ? 1 : -1;
  const cap = quote * (1 + sign * (referencePrice ? -1 : 1) * guardBps / 10000);
  const units = cap / rules.priceTick;
  const price = plannedPrice ?? Number(((side === 'buy' ? Math.floor(units) : Math.ceil(units)) * rules.priceTick).toPrecision(15));
  let quantity = Number((Math.floor(quoteNotional / (price * rules.contractMultiplier * rules.volumeTick)) * rules.volumeTick).toPrecision(15));
  // A live authorization may cap base quantity (the micro test fixes 0.0001 BTC).
  if (positive(maxBaseQuantity)) {
    const contractCap = Math.floor(maxBaseQuantity / rules.contractMultiplier / rules.volumeTick + 1e-12) * rules.volumeTick;
    quantity = Math.min(quantity, Number(contractCap.toPrecision(15)));
  }
  if (!positive(price) || !positive(quantity) || quantity < rules.minVolume ||
      quantity * price * rules.contractMultiplier > quoteNotional ||
      (plannedPrice === null && sign * (price - cap) > 0) ||
      (!referencePrice && sign * (price - quote) < 0)) throw Error('size_or_price_outside_rules');
  return { price, quantity };
}

export class Strategy {
  constructor({ market = new Market(), broker, journal, now = clock, risk, canEnter = () => true,
    moveThresholdBps = SIGNAL_MOVE_BPS,
    globalCooldownMs = 300000, pairCooldownMs = 600000, minAttemptGapMs = 0, cooldownJitter = 0,
    readyMaxAgeMs = Infinity,
    sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
    if (typeof journal !== 'function') throw Error('journal_required');
    const holdValid = risk && (positive(risk.holdMs) ||
      (Number.isInteger(risk.holdMsMin) && Number.isInteger(risk.holdMsMax) &&
        risk.holdMsMin > 0 && risk.holdMsMax >= risk.holdMsMin));
    const leverageValid = risk?.leveragePolicy === 'accept_current' || positive(risk?.leverage);
    if (broker && (!risk || !positive(risk.maxNotionalUsdt) ||
        !Number.isFinite(risk.slippageBps) || risk.slippageBps < 0 ||
        risk.slippageBps >= 30 || !holdValid || !leverageValid)) throw Error('explicit_live_risk_required');
    this.market = market;
    this.broker = broker;
    this.journal = journal;
    this.now = now;
    this.risk = risk;
    this.signals = risk?.signalMode === 'confirmed_binance_jump'
      ? new ConfirmedJumpSignals({ confirmations: risk.jumpConfirmations })
      : risk?.entryPricing === 'binance_jump' ? new MultiWindowSignals() : new Signals({ moveThresholdBps });
    this.globalCooldownUntil = -Infinity;
    this.pairCooldownUntil = new Map();
    this.busy = false;
    this.halted = false;
    this.entriesBlocked = false;
    this.blockReason = null;
    this.canEnter = canEnter;
    this.sleep = sleep;
    this.incident = null;
    this.globalCooldownMs = globalCooldownMs;
    this.pairCooldownMs = pairCooldownMs;
    // LBank throttles its read endpoints hard, and every attempt costs several
    // verified account reads. Space attempts out instead of tripping 429s.
    this.minAttemptGapMs = minAttemptGapMs;
    this.cooldownJitter = cooldownJitter;
    this.attemptCooldownUntil = -Infinity;
    this.dispatchCooldownUntil = -Infinity;
    // Local exposure state machine. The bot is assumed to be the only actor on
    // this account; any uncertainty about that invalidates the local knowledge.
    //   unknown        - nothing verified, entries blocked
    //   ready          - verified flat, no order can fill
    //   entry_pending  - an entry is reserved/submitted, no second entry allowed
    //   open           - a position is held, quantity tracked from fills
    //   closing        - a close was sent but is not confirmed yet
    this.entryPricing = risk?.entryPricing ?? 'fixed';
    this.cycleClock = new LbankCycleClock();
    // 'standard' | 'late' | 'random'. Tests default to standard so they are
    // deterministic; the live runner sets 'random' for the 50/50 split.
    this.exitGapMode = risk?.exitGapMode ?? 'standard';
    // True while an exposure is being managed; the runner must not kill the
    // process out from under recovery, which is how a position was once left open.
    this.managing = false;
    this.exposureState = 'unknown';
    this.exposureReason = 'not_verified';
    this.stateVerifiedAt = null;
    this.localPosition = null;
    // No age limit by owner decision: a verified ready state is trusted until an
    // event invalidates it (fill, close, failure, unresolved outcome, feed loss).
    this.readyMaxAgeMs = Number.isFinite(readyMaxAgeMs) ? readyMaxAgeMs : Infinity;
    this.exposureRevision = 0;
  }

  markExposureUnknown(reason) {
    this.exposureRevision++;
    this.exposureState = 'unknown';
    this.exposureReason = reason;
    this.stateVerifiedAt = null;
    this.localPosition = null;
  }

  markExposureReady(reason) {
    this.exposureRevision++;
    this.exposureState = 'ready';
    this.exposureReason = reason;
    this.stateVerifiedAt = this.now().wallMs;
    this.localPosition = null;
  }

  hasFreshExposure() {
    return this.exposureState === 'ready' && this.stateVerifiedAt !== null &&
      this.now().wallMs - this.stateVerifiedAt <= this.readyMaxAgeMs;
  }

  // Entries proceed without a venue query only while the local state is ready
  // and recent. Anything else reconciles once, on the spot, before the entry.
  async ensureExposureReady(signal) {
    const age = this.stateVerifiedAt === null ? null : this.now().wallMs - this.stateVerifiedAt;
    if (this.exposureState === 'ready' && age !== null && age <= this.readyMaxAgeMs) {
      await this.journal({ event: 'exposure_state', signalId: signal.id, state: 'ready',
        source: 'local', ageMs: age, at: this.now() });
      return { source: 'local', ageMs: age };
    }
    const account = await this.accountAfterFailure(signal.symbol);
    if (!account) {
      this.markExposureUnknown('account_unverified');
      await this.journal({ event: 'exposure_state', signalId: signal.id, state: 'unknown',
        source: 'lbank_query', reason: 'account_unverified', at: this.now() });
      throw Error('exposure_state_unverified');
    }
    if (account.flat === true && account.openOrderCount === 0) {
      this.markExposureReady('lbank_query');
      await this.journal({ event: 'exposure_state', signalId: signal.id, state: 'ready',
        source: 'lbank_query', at: this.now() });
      return { source: 'lbank_query' };
    }
    this.exposureState = account.flat === true ? 'entry_pending' : 'open';
    this.exposureReason = 'account_not_flat_at_entry';
    await this.journal({ event: 'exposure_state', signalId: signal.id, state: this.exposureState,
      source: 'lbank_query', reason: this.exposureReason,
      positionQuantity: account.positionQuantity, openOrderCount: account.openOrderCount, at: this.now() });
    throw Error('account_not_ready_for_entry');
  }

  // Executable price for the whole remaining size, walked from the recorded
  // levels. Falls back to the touch when depth is thinner than the position.
  blendedExitPrice(snapshot, exitSide, quantity) {
    const levels = exitSide === 'buy' ? snapshot?.lbank?.levels?.asks : snapshot?.lbank?.levels?.bids;
    if (!Array.isArray(levels) || !positive(quantity)) return null;
    let remaining = quantity, cost = 0;
    for (const [price, size] of levels) {
      if (remaining <= 0) break;
      const take = Math.min(remaining, size);
      cost += take * price;
      remaining -= take;
    }
    if (remaining > 0) return snapshot?.lbank?.executablePrice ?? null;
    return cost / quantity;
  }

  checkForExternalClose(entryState, now) {
    const interval = this.risk?.manualClosePollMs;
    if (!positive(interval) || entryState.closeAccountCheck || entryState.externallyFlat) return;
    entryState.nextCloseAccountCheckAt ??= now.monoMs + interval;
    if (now.monoMs < entryState.nextCloseAccountCheckAt) return;
    const symbol = entryState.signal.symbol;
    const flat = account => account?.flat === true && account.openOrderCount === 0;
    entryState.closeAccountCheck = this.broker.account(symbol).then(async account => {
      if (!flat(account)) return;
      const confirmed = await this.broker.account(symbol);
      if (flat(confirmed)) entryState.externallyFlat = confirmed;
    }).catch(() => {
      // Account polling is independent of the exit policy and can retry later.
    }).finally(() => {
      entryState.nextCloseAccountCheckAt = this.now().monoMs + interval;
      entryState.closeAccountCheck = null;
    });
  }

  // Holds until the stop, deadline, reverse gap, or a confirmed external close.
  async runExitPolicy(entryState) {
    const plan = entryState.exitPlan;
    const { side, signal } = entryState;
    const symbol = signal.symbol;
    const exitSide = side === 'buy' ? 'sell' : 'buy';
    for (;;) {
      const now = this.now();
      const elapsed = now.wallMs - plan.clockStart;
      if (plan.gapMode === 'timed_market') {
        if (now.wallMs < plan.deadlineAt) { await this.sleep(plan.deadlineAt-now.wallMs); continue; }
        return {reason:'kharaki_deadline'};
      }
      if (positive(this.risk?.manualClosePollMs)) {
        this.checkForExternalClose(entryState, now);
        if (entryState.externallyFlat) {
          const reason = entryState.botCloseAttempted ? 'close_source_unverified' : 'manual_close';
          await this.journal({ event: 'exit_decision', signalId: signal.id, symbol, reason,
            elapsedMs: elapsed, at: now });
          return { reason, flatAccount: entryState.externallyFlat };
        }
      }
      const snapshot = this.market.snapshot(symbol, exitSide, now.wallMs);
      const lb = snapshot?.lbank ?? null;
      const bb = snapshot?.binanceBook ?? null;
      const bookUsable = Boolean(snapshot?.lbankUsable && positive(lb?.bid) && positive(lb?.ask));
      // Without the LBank book there is no price to judge the stop or to exit at,
      // so wait for it. Missing data is never itself a reason to close.
      if (!bookUsable) {
        await this.sleep(250);
        continue;
      }
      // The deadline is absolute in intent, but it still waits for a price: the
      // bot never sends an exit it cannot price.
      if (elapsed >= plan.maxHoldMs && !plan.gapSteps) {
        await this.journal({ event: 'exit_decision', signalId: signal.id, symbol, reason: 'maximum_hold',
          elapsedMs: elapsed, deadlineAt: plan.deadlineAt,
          binanceBookAvailable: Boolean(bb?.usable), at: now });
        return { reason: 'maximum_hold', gapBps: null, netBps: null, fees: 0 };
      }
      const exitPrice = this.blendedExitPrice(snapshot, exitSide, plan.quantity) ?? lb.executablePrice;
      const binanceBookUsable = Boolean(plan.gapMode !== 'none' && bb?.usable && positive(bb?.bid) && positive(bb?.ask));
      const decision = decideExit({ side, entryPrice: plan.entryPrice, quantity: plan.quantity,
        entryFees: plan.entryFees, feeRate: plan.feeRate, exitPrice,
        gapGateMs: plan.gapGateMs ?? (plan.gapMode === 'late' ? EXIT_LATE_GAP_GATE_MS : EXIT_MIN_HOLD_MS),
        gapSteps: plan.gapSteps,
        gapBpsOverride: plan.gapMode === 'late' ? EXIT_GAP_LATE_BPS : null,
        gapBeforeWatch: plan.gapMode === 'late' && positive(this.risk?.lateExitMaxHoldMs),
        lbankBid: lb.bid, lbankAsk: lb.ask,
        binanceBid: binanceBookUsable ? bb.bid : null,
        binanceAsk: binanceBookUsable ? bb.ask : null,
        elapsedMs: elapsed, maxHoldMs: plan.maxHoldMs, stopBps: plan.stopBps ?? EXIT_STOP_BPS });
      if (decision?.watchBps != null) {
        // Record the first breach without changing the position.
        if (entryState.watchLogged !== true) {
          entryState.watchLogged = true;
          await this.journal({ event: 'stop_watch', signalId: signal.id, symbol,
            netBps: +decision.netBps.toFixed(2), thresholdBps: -decision.watchBps, stopBps: plan.stopBps ?? EXIT_STOP_BPS,
            entryPrice: plan.entryPrice, exitPrice, elapsedMs: elapsed, at: now });
        }
        await this.sleep(250);
        continue;
      }
      if (decision) {
        await this.journal({ event: 'exit_decision', signalId: signal.id, symbol, reason: decision.reason,
          elapsedMs: elapsed, entryPrice: plan.entryPrice, quantity: plan.quantity,
          exitPrice, lbankBid: lb.bid, lbankAsk: lb.ask,
          lbankAgeMs: Number.isFinite(lb.ageMs) ? Math.round(lb.ageMs) : null,
          binanceBid: bb?.bid, binanceAsk: bb?.ask,
          binanceAgeMs: Number.isFinite(bb?.ageMs) ? Math.round(bb.ageMs) : null,
          gapBps: decision.gapBps === null || decision.gapBps === undefined ? null : +decision.gapBps.toFixed(2),
          requiredGapBps: decision.requiredGapBps ?? null,
          netBps: decision.netBps === null || decision.netBps === undefined ? null : +decision.netBps.toFixed(2),
          fees: decision.fees === undefined ? null : +decision.fees.toFixed(6),
          deadlineAt: plan.deadlineAt, at: now });
        return decision;
      }
      await this.sleep(250);
    }
  }

  async closeOnce(entryState, rules, reason, before = undefined) {
    const { signal, side, exitSide } = entryState;
    const symbol = signal.symbol;
    const plan = entryState.exitPlan;
    if (before === undefined) before = await this.accountAfterFailure(symbol);
    if (before?.flat === true && before.openOrderCount === 0) {
      return { closed: true, account: before, reason: positive(this.risk?.manualClosePollMs) && !entryState.botCloseAttempted
        ? 'manual_close' : reason };
    }
    const marketStop = this.risk?.marketStopExit === true && isStopLoss(reason);
    const fallback = entryState.closeIocAttempted === true;
    const timedMarketExit = this.risk?.preset === 'Kharaki' && reason === 'kharaki_deadline';
    const marketClose = marketStop || fallback || timedMarketExit;
    const firstIoc = !marketClose && positive(this.risk?.closeIocFallbackMs);
    if ((marketClose || firstIoc) && (!positive(before?.positionQuantity) || before.positionSide !== side ||
        ((firstIoc || fallback || timedMarketExit) && before.openOrderCount !== 0))) {
      return { closed: false, account: before };
    }
    if (timedMarketExit && before.positionQuantity > entryState.quantity * (1 + 1e-9) &&
        !verifiedKharakiPosition(before, entryState)) return { closed: false, account: before };
    const remaining = before && positive(before.positionQuantity) && before.positionSide === side
      ? before.positionQuantity : (plan?.quantity ?? 0);
    if (!positive(remaining)) return { closed: false, account: before };
    const quote = this.market.snapshot(symbol, exitSide, this.now().wallMs);
    if (!marketClose && (!quote?.lbankUsable || !positive(quote.lbank?.executablePrice))) {
      await this.journal({ event: 'close_attempt_skipped', signalId: signal.id, symbol,
        reason: 'quote_unusable', exitReason: reason, at: this.now() });
      return { closed: false, account: before };
    }
    const sign = exitSide === 'buy' ? 1 : -1;
    const slipBps = Math.max(this.risk.slippageBps, this.risk.emergencySlippageBps ?? 30);
    const reference = positive(quote?.lbank?.executablePrice) ? quote.lbank.executablePrice :
      (before?.positionOpenPrice ?? plan?.entryPrice);
    const cap = reference * (1 + sign * slipBps / 10000);
    const tick = rules?.priceTick;
    const price = marketClose ? reference : positive(tick)
      ? Number(((sign === 1 ? Math.floor(cap / tick) : Math.ceil(cap / tick)) * tick).toPrecision(15))
      : quote.lbank.executablePrice;
    const planRef = entryState.exitPlan;
    const orderKind = marketClose ? 'market' : firstIoc ? 'ioc' : 'limit';
    await this.journal({ event: 'exit_dispatch', signalId: signal.id, symbol,
      holdBasis: timedMarketExit?'venue_terminal_or_acknowledgement':'first_confirmed_entry_fill', holdPolicy: timedMarketExit?'timed_market':'exit_policy',
      holdMs: planRef ? this.now().wallMs - planRef.clockStart : null,
      ackToExitDispatchMs: entryState.entry?.ackAt ? duration(entryState.entry.ackAt, this.now()) : null,
      submitToExitDispatchMs: entryState.entry?.dispatch ? duration(entryState.entry.dispatch, this.now()) : null,
      fillToExitDispatchMs: entryState.entry?.observed ? duration(entryState.entry.observed, this.now()) : null,
      exitReason: reason, deadlineAt: planRef?.deadlineAt ?? null, maxHoldMs: planRef?.maxHoldMs ?? null,
      quantity: remaining, price: marketClose ? null : price, orderKind, at: this.now() });
    await this.journal({ event: 'close_attempt', signalId: signal.id, symbol, quantity: remaining,
      price: marketClose ? null : price, exitSide, exitReason: reason, iocFallback: fallback,
      orderKind, slippageBps: marketClose ? null : slipBps, at: this.now() });
    let started = this.now().monoMs;
    let audit;
    try {
      entryState.botCloseAttempted = true;
      if (firstIoc) {
        entryState.closeIocAttempted = true;
        entryState.exitReason = reason;
      }
      const attempt = await this.order(signal, 'close', { quantity: remaining, price, side: exitSide, reduceOnly: true,
        contractMultiplier: rules?.contractMultiplier, guardBps: slipBps,
        ...(marketClose ? { orderKind, stopLoss: marketStop, iocFallback: fallback, ...(timedMarketExit ? {timedMarketExit:true} : {}) } : firstIoc ? { orderKind } : {}) });
      if (firstIoc) {
        started = attempt?.dispatch?.monoMs ?? started;
        audit = attempt?.audit;
      }
    } catch (error) {
      await this.journal({ event: 'close_attempt_failed', signalId: signal.id, symbol,
        reason: String(error?.message ?? error).slice(0, 120), at: this.now() });
    }
    if (firstIoc) {
      // The native IOC cannot rest. Its fill-history lookup can finish after the
      // position check and must not delay the market close of a verified remainder.
      try {
        const delay = started + this.risk.closeIocFallbackMs - this.now().monoMs;
        if (delay > 0) await this.sleep(delay);
        return await this.closeOnce(entryState, rules, reason, await this.accountAfterFailure(symbol));
      } finally {
        await audit;
      }
    }
    await this.sleep(700);
    const after = await this.accountAfterFailure(symbol);
    const closed = Boolean(after && after.flat === true && after.openOrderCount === 0);
    await this.journal({ event: closed ? 'close_verified_flat' : 'close_not_filled',
      signalId: signal.id, symbol, exitReason: reason, flat: after?.flat ?? null,
      openOrderCount: after?.openOrderCount ?? null, positionQuantity: after?.positionQuantity ?? null,
      at: this.now() });
    if (closed && plan) { plan.quantity = 0; }
    else if (plan && after && positive(after.positionQuantity)) plan.quantity = after.positionQuantity;
    return { closed, account: after };
  }

  async exitWithPolicy(entryState, rules, firstDecision) {
    let stopDecision;
    for (let round = 1; round <= 60; round++) {
      const decision = (round === 1 ? firstDecision : null) ?? stopDecision ?? (entryState.closeIocAttempted
        ? { reason: entryState.exitReason } : await this.runExitPolicy(entryState));
      if (this.risk?.marketStopExit === true && isStopLoss(decision.reason)) stopDecision = decision;
      if (decision.flatAccount) return { closed: true, reason: decision.reason, rounds: round };
      if (round > 1) {
        await this.journal({ event: 'exit_retry', signalId: entryState.signal.id,
          symbol: entryState.signal.symbol, round, exitReason: decision.reason,
          remaining: entryState.exitPlan?.quantity ?? null, at: this.now() });
      }
      const result = await this.closeOnce(entryState, rules, decision.reason);
      if (result.closed) return { closed: true, reason: result.reason ?? decision.reason, rounds: round };
      if (entryState.closeIocAttempted) {
        await this.sleep(1000);
        continue;
      }
      const sinceLast = this.now().wallMs - (entryState.lastCloseAttemptAt ?? 0);
      entryState.lastCloseAttemptAt = this.now().wallMs;
      await this.journal({ event: 'exit_deferred', signalId: entryState.signal.id,
        symbol: entryState.signal.symbol, exitReason: decision.reason, sinceLastAttemptMs: sinceLast,
        reason: 'close_not_filled_waiting_for_conditions', at: this.now() });
      // Deliberate pause, then re-evaluate the stop, gap and deadline again.
      await this.sleep(2000);
    }
    return { closed: false, reason: 'exit_rounds_exhausted' };
  }

  // A deliberately random position on a major pair: direction is a coin flip,
  // the entry ignores the momentum gates, and it is held 10-30 minutes before the
  // deadline closes it. One position at a time and the stop still apply.
  async randomEntry({ symbol, orderKind = 'market', holdMsMin = 600000, holdMsMax = 1200000, majorLeverage, majorEntrySource = 'gap_count' }) {
    const feeTrade = majorEntrySource === 'kharaki_fee';
    if (feeTrade ? !this.risk.feeEntryAllowed?.(symbol) : this.risk?.entriesActive?.(this.now().wallMs) === false)
      return { skipped: 'schedule_idle' };
    const cooldown = this.entryCooldownReason(symbol, this.now());
    if (cooldown) return { skipped: cooldown };
    if (this.busy || this.halted || this.entriesBlocked) return { skipped: 'busy_or_blocked' };
    if (this.exposureState !== 'ready') return { skipped: 'exposure_not_ready' };
    this.busy = true;
    let entryState = null;
    try {
      let rules;
      if (this.risk.cachedOnlyPreflight === true) {
        if (!this.hasFreshExposure()) return { skipped: 'account_verification_pending' };
        rules = this.broker.cachedRules(symbol);
        if (rules?.contractMultiplier !== 1) return { skipped: 'instrument_rules_not_cached' };
      } else {
        const account = await this.accountAfterFailure(symbol);
        if (!account || account.flat !== true || account.openOrderCount !== 0) return { skipped: 'account_not_flat' };
        rules = await this.broker.rules(symbol);
      }
      const side = Math.random() < 0.5 ? 'buy' : 'sell';
      const quote = this.market.snapshot(symbol, side, this.now().wallMs);
      if (!quote?.lbankUsable || !positive(quote.lbank?.executablePrice)) return { skipped: 'quote_unusable' };
      const leverage = majorLeverage ?? (positive(this.risk.leverage) ? this.risk.leverage : 20);
      const price = quote.lbank.executablePrice;
      let quantity, notional, margin;
      if (feeTrade) {
        const size = this.risk.feeSize(symbol, price);
        if (!size) return { skipped: 'fee_size_unavailable' };
        ({ quantity, notional, margin } = size);
      } else {
        const plan = this.risk.majorMarginPlan ? this.risk.majorMarginPlan() : this.risk.marginPlan?.();
        margin = plan ? randomInt(Math.ceil(plan.minUsdt * 100), Math.floor(plan.maxUsdt * 100) + 1) / 100 : 20;
        notional = margin * leverage;
        const volumeTick = rules.volumeTick;
        quantity = Number((Math.floor(notional / (price * rules.contractMultiplier * volumeTick)) * volumeTick).toPrecision(15));
      }
      if (!positive(quantity)) return { skipped: 'size_invalid' };
      if (positive(rules.maxVolume) && quantity > rules.maxVolume) return { skipped: 'above_max_volume' };
      const tick = rules.priceTick;
      const sign = side === 'buy' ? 1 : -1;
      const cap = price * (1 + sign * 50 / 10000);
      const limit = Number(((sign === 1 ? Math.floor(cap / tick) : Math.ceil(cap / tick)) * tick).toPrecision(15));
      if (orderKind === 'ioc' && !(depthBase(quote, side, limit) >= quantity * rules.contractMultiplier)) {
        return { skipped: 'ioc_insufficient_executable_depth' };
      }
      const signal = { id: randomUUID(), symbol, side, at: this.now(), moveBps: 0, random: true };
      const holdMs = randomInt(Math.max(holdMsMin, 60000), holdMsMax + 1);
      await this.journal({ event: 'random_entry_planned', signalId: signal.id, symbol, side, orderKind, majorEntrySource,
        marginUsdt: margin, notionalUsdt: +notional.toFixed(2), quantity, leverage, maxHoldMs: holdMs, at: this.now() });
      this.exposureState = 'entry_pending';
      entryState = { signal, side, quantity, rules, entry: null, orderId: null,
        holdPolicy: { maxHoldMs: holdMs, gapMode: feeTrade ? 'timed_market' : 'none' }, exitSide: side === 'buy' ? 'sell' : 'buy' };
      const entry = await this.order(signal, 'open', { price: limit, quantity, side, reduceOnly: false,
        contractMultiplier: rules.contractMultiplier, guardBps: 50, random: true, orderKind, majorEntrySource });
      const filledQty = entry.fills.reduce((sum, f) => sum + f.quantity, 0);
      if (feeTrade) {
        entryState.entry = entry;
        entryState.orderId = entry.orderId;
        if (!filledQty && !entry.noExposure) throw Error('fee_entry_needs_reconciliation');
      }
      if (!(filledQty > 0)) {
        this.markExposureReady('random_entry_unfilled');
        return { skipped: 'unfilled' };
      }
      const entryPrice = entry.fills.reduce((sum, f) => sum + f.price * f.quantity, 0) / filledQty;
      const entryFees = entry.fills.reduce((sum, f) => sum + (Number.isFinite(f.fee) ? f.fee : 0), 0);
      entryState.entry = entry;
      entryState.orderId = entry.orderId ?? null;
      const gapMode = entryState.holdPolicy.gapMode;
      const stopPolicy = feeTrade ? {} : this.risk.stopPolicyFor?.(symbol, entry.observed.wallMs) ?? { stopBps: EXIT_STOP_BPS };
      entryState.exitPlan = { clockStart: entry.observed.wallMs, deadlineAt: entry.observed.wallMs + holdMs,
        maxHoldMs: holdMs, entryPrice, entryFees, feeRate: this.risk.feeRate ?? 0.0006,
        quantity: filledQty, side, gapMode, ...stopPolicy };
      this.exposureState = 'open';
      await this.journal({ event: 'exit_plan', signalId: signal.id, symbol, entryFillAt: entry.observed.wallMs,
        maxHoldMs: holdMs, deadlineAt: entryState.exitPlan.deadlineAt, quantity: filledQty, entryPrice,
        entryFees: +entryFees.toFixed(8), feeRate: entryState.exitPlan.feeRate, ...stopPolicy,
        minHoldMs: feeTrade ? holdMs : EXIT_MIN_HOLD_MS, gapMode, random: true, at: this.now() });
      const outcome = await this.exitWithPolicy(entryState, rules);
      if (outcome.closed !== true) throw Error('residual_or_unknown_exposure');
      this.recordPositionClose(symbol);
      await this.journal({ event: 'flat_verified', signalId: signal.id, symbol, random: true,
        exitReason: outcome.reason, attempts: outcome.attempts, at: this.now() });
      this.markExposureReady('random_closed_flat');
      return { closed: true, holdMs };
    } catch (error) {
      const raw = String(error?.message ?? error);
      if (error?.entryNotSent === true) {
        if (this.exposureState === 'entry_pending') this.exposureState = 'ready';
        return { skipped: raw };
      }
      await this.journal({ event: 'random_entry_failed', symbol, reason: raw.slice(0, 200), at: this.now() });
      if (entryState) {
        if (feeTrade && !entryState.entry && this.kharakiEntryAck?.signalId === entryState.signal.id)
          entryState.entry = { ...this.kharakiEntryAck, fills: [] };
        entryState.orderId ??= this.currentOrderId ?? null;
        await this.manageExposure(entryState, raw.slice(0, 80));
      }
      return { error: raw };
    } finally {
      this.busy = false;
    }
  }

  // When a venue cap forces a smaller order, do not sit exactly on the cap: draw
  // between 70% and 100% of it.
  drawWithinCap(cap) {
    if (!positive(cap)) return null;
    const u = 0.7 + Math.random() * 0.3;
    return Number((cap * u).toPrecision(12));
  }

  kharakiAnchor(entry) {
    return kharakiClock({dispatchMs:entry?.dispatch?.wallMs, acknowledgedMs:entry?.ackAt?.wallMs,
      observedMs:entry?.observed?.wallMs ?? this.now().wallMs,
      terminalMs:entry?.terminalMs}).at;
  }
  drawPositionPolicy() {
    if (this.risk.preset === 'Kharaki') return { maxHoldMs: kharakiHold(), gapMode: 'timed_market', gapGateMs: 0 };
    if (this.risk.lbankStagedExits === true) return drawLbankExitPolicy(this.exitGapMode);
    const gapMode = this.exitGapMode === 'random'
      ? (Math.random() < EXIT_LATE_GAP_SHARE ? 'late' : 'standard') : this.exitGapMode;
    const maxHoldMs = gapMode === 'late' && positive(this.risk.lateExitMaxHoldMs)
      ? this.risk.lateExitMaxHoldMs : this.drawHoldMs();
    const gapGateMs = gapMode === 'late' ? this.risk.lateExitMinHoldMs ?? EXIT_LATE_GAP_GATE_MS : EXIT_MIN_HOLD_MS;
    return { maxHoldMs, gapMode, gapGateMs };
  }

  drawHoldMs() {
    const min = this.risk.maxHoldMinMs ?? 300000;
    const max = this.risk.maxHoldMaxMs ?? 1200000;
    const u = Math.pow(Math.random(), HOLD_SKEW);
    return Math.round(min + (max - min) * u);
  }


  // A stop blocks new entries but never aborts an in-flight open/exit sequence.
  blockNewEntries(reason = 'operator_stop') {
    this.entriesBlocked = true;
    this.blockReason = reason;
  }

  drawCooldown(ms) {
    ms *= this.risk?.entryCooldownMultiplier?.() ?? 1;
    const spread = this.cooldownJitter;
    return ms > 0 && spread > 0
      ? randomInt(Math.ceil(ms * (1 - spread)), Math.floor(ms * (1 + spread)) + 1) : ms;
  }

  recordPositionClose(symbol) {
    const now = this.now().wallMs;
    this.globalCooldownUntil = now + this.drawCooldown(this.globalCooldownMs);
    this.pairCooldownUntil.set(symbol, now + this.drawCooldown(this.pairCooldownMs));
  }

  entryCooldownReason(symbol, at) {
    if (at.wallMs < this.globalCooldownUntil) return 'global_cooldown';
    if (at.wallMs < (this.pairCooldownUntil.get(symbol) ?? -Infinity)) return 'pair_cooldown';
    if (at.wallMs < this.attemptCooldownUntil || at.monoMs < this.dispatchCooldownUntil) return 'attempt_gap';
    return null;
  }

  async trade(symbol, trade) {
    this.market.push(symbol, 'binance', trade);
    if(this.risk?.signalMode==='lbank_cycle')return;
    const signal = this.signals.observe(symbol, trade);
    if (this.risk?.signalMode === 'confirmed_binance_jump') {
      const confirmed = this.takeConfirmedJump(symbol, trade.at);
      if (confirmed) await this.onSignal(confirmed);
      return;
    }
    if (signal) await this.onSignal(signal);
  }

  takeConfirmedJump(symbol, at) {
    if (!this.signals.hasPendingConfirmation(symbol, at)) return null;
    return this.signals.take(symbol, at,
      side => jumpGapEntry({ side }, this.market.snapshot(symbol, side, at.wallMs)).ok);
  }

  async onSignal(signal) {
    // Both the trade and book handlers can be first to detect the same gap.
    const preparation = this.risk?.prepareCandidate?.(signal);
    if (preparation) await preparation;
    const quote = this.market.snapshot(signal.symbol, signal.side, signal.at.wallMs);
    this.risk?.observeCandidate?.(signal, quote);
    // Jump-proportional pricing is implemented but NOT enabled: the entry guard
    // that runs between intent and dispatch still enforces the authorized
    // slippage cap, so a deeper limit is abandoned there. Enable only after that
    // guard is reconciled and the suite proves it.
    const binanceJump = this.entryPricing === 'binance_jump';
    const proportional = this.entryPricing === 'jump_proportional';
    const limitThroughBps = binanceJump ? Math.abs(signal.moveBps) / 2 : proportional ? entryLimitThroughBps(signal.moveBps) : this.risk.slippageBps;
    const maxSpreadBps = proportional ? entryMaxSpreadBps(signal.moveBps) : MAX_LBANK_SPREAD_BPS;
    const eligible = binanceJump ? jumpGapEntry(signal, quote).ok : acceptable(quote, MIN_EXECUTABLE_GAP_BPS, maxSpreadBps);
    const scheduleIdle = this.risk?.entriesActive?.(this.now().wallMs) === false;
    const cooldown = this.entryCooldownReason(signal.symbol, signal.at);
    if (!eligible || !this.broker || scheduleIdle || this.busy || this.halted || this.entriesBlocked ||
        this.canEnter(signal) !== true || cooldown) {
      await this.journal({ event: 'signal', signal, quote, eligible, entryPolicy: binanceJump ? 'jump_gap_lbank' : this.entryPricing, entryGapBps: binanceJump ? jumpGapEntry(signal,quote).gapBps : null, mode: this.broker ? 'staged' : 'shadow',
        disposition: !eligible ? 'quote_gate' : !this.broker ? 'shadow' :
          scheduleIdle ? 'schedule_idle' : cooldown ?? 'busy_halted_or_cooldown' });
      return;
    }
    this.busy = true;
    this.attemptCooldownUntil = signal.at.wallMs + this.drawCooldown(this.minAttemptGapMs);
    let entryState = null;
    try {
      await this.journal({ event: 'signal', signal, quote, eligible, entryPolicy: binanceJump ? 'jump_gap_lbank' : this.entryPricing, entryGapBps: binanceJump ? jumpGapEntry(signal,quote).gapBps : null, mode: 'broker' });
      // A real adapter must supply verified isolated-account state and current instrument rules.
      // Each pre-submission query is timed separately so preparation cost is
      // attributable rather than guessed at.
      const preflightStart = this.now();
      let accountMs = null, rulesMs = null, rulesCacheHit = null;
      let rules;
      // Accept-current deployments rely on the local state machine: it is verified
      // flat before this call and re-verified from LBank only when uncertain.
      let account = null, exposureSource = 'venue_query';
      if (this.risk.cachedOnlyPreflight === true) {
        rules = this.broker.cachedRules(signal.symbol);
        const reason = !this.hasFreshExposure() ? 'account_verification_pending'
          : !rules || rules.contractMultiplier !== 1 ? 'instrument_rules_not_cached' : null;
        if (reason) {
          await this.journal({ event: 'skipped_before_submit', signalId: signal.id,
            symbol: signal.symbol, reason, at: this.now() });
          return;
        }
        exposureSource = 'background_verified';
        rulesCacheHit = true;
      } else {
        const rulesPromise = this.broker.rules(signal.symbol).then(value => {
          rulesMs = +duration(preflightStart, this.now()).toFixed(3); return value;
        });
        if (this.risk.leveragePolicy === 'accept_current') {
          const exposureStart = this.now();
          const resolved = await this.ensureExposureReady(signal);
          exposureSource = resolved?.source ?? 'local';
          accountMs = +duration(exposureStart, this.now()).toFixed(3);
        } else {
          account = await this.broker.account(signal.symbol).then(value => {
            accountMs = +duration(preflightStart, this.now()).toFixed(3); return value;
          });
        }
        rules = await rulesPromise;
        if (this.broker.rulesCache?.has?.(signal.symbol)) rulesCacheHit = true;
      }
      await this.journal({ event: 'preflight_timing', signalId: signal.id, symbol: signal.symbol,
        signalToPreflightMs: +duration(signal.at, preflightStart).toFixed(3),
        accountMs, rulesMs, preflightMs: +duration(preflightStart, this.now()).toFixed(3),
        exposureSource,
        rulesCacheHit, at: this.now() });
      if (account && (account.flat !== true || account.openOrderCount !== 0 ||
          !positive(account.leverage) || account.leverage !== this.risk.leverage ||
          account.marginMode !== 'isolated')) throw Error('account_state_or_leverage_not_verified');
      const before = this.now();
      const current = this.market.snapshot(signal.symbol, signal.side, before.wallMs);
      // Keep at least 5 bps of edge beyond the price offset we are willing to pay.
      const minGapBps = Math.max(MIN_EXECUTABLE_GAP_BPS, limitThroughBps + 5);
      if ((binanceJump ? !jumpGapEntry(signal, current).ok : !acceptable(current, minGapBps, maxSpreadBps)) || duration(signal.at, before) > 500) {
        await this.journal({ event: 'skipped_before_submit', signalId: signal.id, at: before, quote: current,
          reason: !acceptable(current, minGapBps, maxSpreadBps) ? 'pre_dispatch_gate' : 'signal_stale',
          gate: { minGapBps, maxSpreadBps, limitThroughBps,
            gapBps: current?.directionalGapBps ?? null, spreadBps: current?.spreadBps ?? null,
            usable: current?.usable ?? null, lbankUsable: current?.lbankUsable ?? null,
            signalAgeMs: duration(signal.at, before) } });
        return;
      }
      let entryLimits, sizeNotional, entryLeverage;
      if (this.risk.preset === 'Kharaki') {
        const plan = jumpGapEntry(signal,current,rules,this.risk.entryReferenceShare);
        const size = plan.ok && this.risk.kharakiSize(signal.symbol,signal.side,plan.price);
        if (!size) {
          await this.journal({event:'skipped_before_submit',signalId:signal.id,symbol:signal.symbol,
            reason:plan.reason ?? 'kharaki_verified_size_unavailable',at:before});
          return;
        }
        entryLimits={price:plan.price,quantity:size.quantity};
        sizeNotional=size.notional; entryLeverage=size.leverage;
      } else {
        const marginPlan = typeof this.risk.marginPlan === 'function' ? this.risk.marginPlan(signal.symbol) : null;
        let selectedMargin = null, sizingLeverage = null;
        if (marginPlan && positive(marginPlan.minUsdt) && positive(marginPlan.maxUsdt) &&
            marginPlan.maxUsdt >= marginPlan.minUsdt && positive(marginPlan.leverage)) {
          const minCents = Math.ceil(marginPlan.minUsdt * 100);
          const maxCents = Math.floor(marginPlan.maxUsdt * 100);
          if (maxCents < minCents) throw Error('size_margin_range_invalid');
          selectedMargin = randomInt(minCents, maxCents + 1) / 100;
          sizingLeverage = marginPlan.leverage;
          sizeNotional = Number((selectedMargin * sizingLeverage).toFixed(2));
        } else if (positive(this.risk.notionalMinUsdt) && positive(this.risk.notionalMaxUsdt)) {
          sizeNotional = randomInt(this.risk.notionalMinUsdt, this.risk.notionalMaxUsdt + 1);
        } else {
          sizeNotional = this.risk.maxNotionalUsdt;
        }
        // Oversized size is a skip, not a reason to halt the whole run.
        if (!(sizeNotional > 0) || sizeNotional > this.risk.maxNotionalUsdt) {
          await this.journal({ event: 'skipped_before_submit', signalId: signal.id, symbol: signal.symbol,
            reason: 'size_above_notional_cap', notionalUsdt: +sizeNotional.toFixed(2),
            capUsdt: this.risk.maxNotionalUsdt, at: this.now() });
          this.markExposureReady('size_skipped');
          return;
        }
        // Size DOWN to the venue's per-symbol cap instead of skipping the trade.
        if (positive(rules.riskLimit) && sizeNotional > rules.riskLimit) {
          const chosen = this.drawWithinCap(rules.riskLimit) ?? rules.riskLimit;
          await this.journal({ event: 'size_clamped_to_risk_limit', signalId: signal.id, symbol: signal.symbol,
            requestedNotionalUsdt: +sizeNotional.toFixed(2), riskLimit: rules.riskLimit,
            clampedNotionalUsdt: +chosen.toFixed(2), at: this.now() });
          sizeNotional = chosen;
        }
        await this.journal({ event: 'size_selected', signalId: signal.id, symbol: signal.symbol,
          notionalUsdt: sizeNotional, marginUsdt: selectedMargin, sizingLeverage,
          moveBps: signal.moveBps, limitThroughBps, maxSpreadBps,
          at: before });
        const gapPlan = binanceJump ? jumpGapEntry(signal,current,rules,this.risk.entryReferenceShare) : null;
        if(gapPlan && !gapPlan.ok){await this.journal({event:'skipped_before_submit',signalId:signal.id,symbol:signal.symbol,reason:gapPlan.reason,at:this.now()});return;}

        try {
          // The gap planner already rounded and verified this price against its cap.
          entryLimits = limits(rules, signal.side, current.lbank.executablePrice,
            sizeNotional, limitThroughBps, this.risk.maxBaseQuantity, false, gapPlan?.price ?? null);
        } catch (error) {
          if (error?.message !== 'size_or_price_outside_rules') throw error;
          await this.journal({ event: 'skipped_before_submit', signalId: signal.id,
            symbol: signal.symbol, reason: error.message, at: this.now() });
          return;
        }
      }
      // Depth is recorded but never blocks an entry: a thin book simply means a
      // partial or unfilled order, which the reconciler already handles.
      {
        const cap = entryLimits.price;
        const availableBase = depthBase(current, signal.side, cap);
        const requiredBase = entryLimits.quantity * rules.contractMultiplier;
        if (availableBase === null || availableBase + 1e-12 < requiredBase) {
          await this.journal({ event: 'depth_below_size', signalId: signal.id, symbol: signal.symbol,
            requiredBase, availableBase, note: 'sending anyway', at: before });
        }
      }
      // Provisional management state exists before submission. If the order
      // outcome is unknown, the catch still checks the account and closes
      // any position up to the requested quantity.
      entryState = { signal, side: signal.side, quantity: entryLimits.quantity, rules,
        holdPolicy: this.drawPositionPolicy(),
        entry: null, orderId: null, exitSide: signal.side === 'buy' ? 'sell' : 'buy' };
      const entryNotional = entryLimits.quantity * entryLimits.price * rules.contractMultiplier;
      // Clamp to the venue's max order volume rather than skipping the trade.
      if (positive(rules.maxVolume) && entryLimits.quantity > rules.maxVolume) {
        const targetVolume = this.drawWithinCap(rules.maxVolume) ?? rules.maxVolume;
        const clamped = Number((Math.floor(targetVolume / rules.volumeTick) * rules.volumeTick).toPrecision(15));
        if (positive(clamped)) {
          await this.journal({ event: 'size_clamped_to_max_volume', signalId: signal.id,
            symbol: signal.symbol, requestedQuantity: entryLimits.quantity, maxVolume: rules.maxVolume,
            clampedQuantity: clamped, at: this.now() });
          entryLimits.quantity = clamped;
        }
      }
      // Never skip on the venue notional cap: shrink the quantity to fit it.
      if (positive(rules.riskLimit) && entryNotional > rules.riskLimit) {
        const capQty = this.drawWithinCap(rules.riskLimit / (entryLimits.price * rules.contractMultiplier))
          ?? (rules.riskLimit / (entryLimits.price * rules.contractMultiplier));
        const maxQty = Number((Math.floor(capQty / rules.volumeTick) * rules.volumeTick).toPrecision(15));
        if (positive(maxQty)) {
          await this.journal({ event: 'size_clamped_to_risk_limit', signalId: signal.id,
            symbol: signal.symbol, requestedQuantity: entryLimits.quantity, riskLimit: rules.riskLimit,
            clampedQuantity: maxQty, at: this.now() });
          entryLimits.quantity = maxQty;
        }
      }
      if (positive(rules.minNotional) && entryNotional < rules.minNotional) {
        await this.journal({ event: 'skipped_before_submit', signalId: signal.id, at: this.now(),
          reason: 'notional_below_min_order_cost', notionalUsdt: entryNotional, minNotional: rules.minNotional });
        return;
      }
      // Reserve the account before anything is awaited: a second signal must never
      // be able to submit while this one is in flight.
      this.exposureState = 'entry_pending';
      this.exposureReason = 'entry_reserved';
      await this.journal({ event: 'exposure_state', signalId: signal.id, state: 'entry_pending',
        source: 'local_reservation', at: this.now() });
      const submitEntry = binanceJump && this.risk.cycleRetries===true ? (sig,phase,order)=>runCycleEntries(this,sig,order) : this.order.bind(this);
      const entry = await submitEntry(signal, 'open', { ...entryLimits, side: signal.side, reduceOnly: false,
        contractMultiplier: rules.contractMultiplier, guardBps: limitThroughBps,
        ...(binanceJump && this.risk.gapEntryOrderKind ? { orderKind: this.risk.gapEntryOrderKind } : {}),
        ...(entryLeverage ? {preset:'Kharaki',entryLeverage} : {}),
        ...(binanceJump ? { jumpGapRules: rules, notionalCap: sizeNotional } : {}) });
      let filled = entry.fills.reduce((sum, fill) => sum + fill.quantity, 0);
      if (this.risk.preset === 'Kharaki') {
        entryState.entry = entry;
        entryState.orderId = entry.orderId;
      }
      if (filled > 0) {
        entryState.quantity = filled; entryState.entry = entry; entryState.orderId = entry.orderId;
        this.exposureState = 'open';
        this.exposureReason = 'position_held';
        this.localPosition = { side: signal.side, quantity: filled, orderId: entry.orderId };
        await this.journal({ event: 'exposure_state', signalId: signal.id, state: 'open',
          side: signal.side, quantity: filled, at: this.now() });
      }
      // A terminal cancel that the adapter verified as flat with zero open orders
      // is proof of no exposure. Re-reading here only adds another rate-limited
      // call that can turn a clean unfilled entry into a fake incident.
      if (entry.noExposure === true && filled === 0) {
        // The adapter proved flat with no open order, so the reservation is
        // released rather than leaving the account stuck in entry_pending.
        this.markExposureReady('entry_unfilled_no_exposure');
        return;
      }
      const currentAccount = await this.broker.account(signal.symbol);
      // The account is authoritative for size. Trade history can lag and return
      // only part of an order's fills; a position LARGER than the fills we saw is
      // the same order with missing rows, not a different position. Adopt the
      // account size and manage the whole thing instead of halting.
      const kharakiPosition = this.risk.preset === 'Kharaki' && verifiedKharakiPosition(currentAccount, entryState);
      if ((kharakiPosition || (this.risk.preset !== 'Kharaki' && filled > 0)) && currentAccount?.flat === false && currentAccount.positionSide === signal.side &&
          positive(currentAccount.positionQuantity) &&
          currentAccount.positionQuantity > filled * (1 + 1e-9)) {
        await this.journal({ event: 'entry_quantity_adopted', signalId: signal.id, symbol: signal.symbol,
          reconciledQuantity: filled, accountQuantity: currentAccount.positionQuantity,
          reason: 'account_exceeds_reconciled_fills', at: this.now() });
        filled = currentAccount.positionQuantity;
        entryState.quantity = filled;
        if (kharakiPosition) {
          this.exposureState = 'open';
          this.localPosition = { side: signal.side, quantity: filled, orderId: entry.orderId };
        }
      }
      if (currentAccount?.openOrderCount !== 0 ||
          (filled === 0 && currentAccount.flat !== true) ||
          (filled > 0 && (currentAccount.flat !== false || currentAccount.positionSide !== signal.side ||
            Math.abs(currentAccount.positionQuantity - filled) > Math.max(1e-9, filled * 1e-9) ||
            !positive(currentAccount.positionQuantity)))) throw Error('position_does_not_match_reconciled_fills');
      if (filled === 0) {
        this.markExposureReady('entry_unfilled_verified_flat');
        return;
      }
      const exitSide = signal.side === 'buy' ? 'sell' : 'buy';
      const entryQty = entry.fills.reduce((sum, fill) => sum + fill.quantity, 0);
      const entryPrice = kharakiPosition && filled > entryQty && positive(currentAccount.positionOpenPrice)
        ? currentAccount.positionOpenPrice : entryQty > 0
          ? entry.fills.reduce((sum, fill) => sum + fill.price * fill.quantity, 0) / entryQty : null;
      const entryFees = entry.fills.reduce((sum, fill) =>
        sum + (Number.isFinite(fill.fee) && fill.fee > 0 ? fill.fee : 0), 0);
      const feeRate = Number.isFinite(this.risk.feeRate) ? this.risk.feeRate : 0.0006;
      // The holding clock starts at the first confirmed fill and is never restarted
      // by recovery, reconnection or additional partial fills.
      const clockStart = this.risk.preset === 'Kharaki' ? this.kharakiAnchor(entry) : entry.observed.wallMs;
      const holdPolicy = entryState.holdPolicy ??= this.drawPositionPolicy();
      const { maxHoldMs, gapMode, gapGateMs, gapSteps } = holdPolicy;
      const deadlineAt = clockStart + maxHoldMs;
      const stopPolicy = this.risk.preset==='Kharaki'?{}:this.risk.stopPolicyFor?.(signal.symbol, clockStart) ?? { stopBps: EXIT_STOP_BPS };
      entryState.exitPlan = { clockStart, deadlineAt, maxHoldMs, entryPrice, entryFees, feeRate,
        quantity: kharakiPosition ? filled : entryQty, side: signal.side, gapMode, gapGateMs, gapSteps, ...stopPolicy };
      await this.journal({ event: 'exit_plan', signalId: signal.id, symbol: signal.symbol,
        entryFillAt: clockStart, maxHoldMs, deadlineAt, quantity: kharakiPosition ? filled : entryQty, entryPrice,
        entryFees: +entryFees.toFixed(8), feeRate, ...stopPolicy,
        minHoldMs: gapGateMs, gapEarlyBps: EXIT_GAP_EARLY_BPS, gapLateBps: EXIT_GAP_LATE_BPS,
        gapMode, gapGateMs, gapSteps: holdPolicy.gapSteps,
        at: this.now() });
      const outcome = await this.exitWithPolicy(entryState, rules);
      const decision = { reason: outcome.reason };
      const slippageBps = decision.reason === 'opposite_gap'
        ? this.risk.slippageBps : (this.risk.emergencySlippageBps ?? 30);
      entryState.exitReason = decision.reason;
      if (outcome.closed !== true) throw Error('residual_or_unknown_exposure');
      this.recordPositionClose(signal.symbol);
      await this.journal({ event: 'flat_verified', signalId: signal.id, exitReason: decision.reason,
        exitSlippageBps: slippageBps, attempts: outcome.attempts, at: this.now() });
      this.markExposureReady('flat_verified');
    } catch (error) {
      if(error?.entryNotSent===true){
        await this.journal({event:'skipped_before_submit',signalId:signal.id,symbol:signal.symbol,reason:error.message,at:this.now()});
        if (this.exposureState === 'entry_pending') {
          if (this.risk.cachedOnlyPreflight === true) {
            this.exposureState = 'ready';
            this.exposureReason = 'jump_gap_skipped';
          } else {
            this.markExposureReady('jump_gap_skipped');
          }
        }
        return;
      }
      this.halted = true;
      this.entriesBlocked = true;
      this.blockReason = 'managing_exposure';
      this.markExposureUnknown('trade_failed');
      // Digits are part of real reasons such as non_json_response_503 or venue_throttled_429.
      const raw = String(error?.message ?? error);
      if (process.env.STRATEGY_DEBUG) console.error('strategy_error: ' + raw + '\n' + String(error?.stack ?? '').split('\n').slice(0, 4).join('\n'));
      const safe = /^[a-z0-9_]+$/.test(raw) ? raw : 'adapter_or_journal_error';
      // Keep the raw cause for diagnosis while the reason stays machine-readable.
      await this.journal({ event: 'halted', signalId: signal.id, reason: safe, cause: raw.slice(0, 300),
        stack: typeof error?.stack === 'string' ? error.stack.split('\n').slice(0, 3).join(' | ') : null,
        at: this.now() });
      // An acknowledged entry must remain under management even when a status
      // read fails. Never clear busy until exposure is flat or an incident is open.
      if (entryState) {
        if (!entryState.orderId) entryState.orderId = this.currentOrderId ?? null;
        if (!entryState.entry && this.kharakiEntryAck?.signalId===signal.id)
          entryState.entry={...this.kharakiEntryAck,fills:[]};
        await this.manageExposure(entryState, safe);
      }
    } finally {
      this.busy = false;
    }
  }

  async accountAfterFailure(symbol) {
    const delays = [500, 1000, 2000, 4000];
    for (const delay of delays) {
      try { return await this.broker.account(symbol); }
      catch { await this.sleep(delay); }
    }
    return null;
  }

  async manageExposure(entryState, reason) {
    this.managing = true;
    try {
      await this.manageExposureInner(entryState, reason);
    } finally {
      this.managing = false;
    }
  }

  async manageExposureInner(entryState, reason) {
    const { signal, side, rules, exitSide } = entryState;
    let { quantity } = entryState;
    await this.journal({ event: 'management_required', signalId: signal.id, reason,
      quantity, at: this.now() });
    let hadExposure = false;
    let account = await this.accountAfterFailure(signal.symbol);
    if (!account) {
      this.incident = { reason: 'account_unavailable_after_entry', signalId: signal.id,
        quantity, at: this.now() };
      await this.journal({ event: 'exposure_unknown', signalId: signal.id,
        reason: 'account_unavailable_after_entry', quantity, at: this.now() });
      return;
    }
    if (account.flat !== true || account.openOrderCount !== 0 || positive(account.positionQuantity)) {
      hadExposure = true;
    }
    if (account.flat === true && account.openOrderCount === 0 && !hadExposure) {
      // The entry was canceled or never filled. There is no exposure, so this is
      // not a completed trade and the strategy can resume looking for a signal.
      await this.journal({ event: 'flat_after_unfilled_entry', signalId: signal.id,
        reason, at: this.now() });
      this.markExposureReady('unfilled_entry_flat');
      this.halted = false;
      this.entriesBlocked = false;
      this.blockReason = null;
      this.incident = null;
      return;
    }
    if (account.flat === true && account.openOrderCount === 0 && hadExposure) {
      this.recordPositionClose(signal.symbol);
      this.halted = false;
      this.entriesBlocked = false;
      this.blockReason = null;
      this.incident = null;
      await this.journal({ event: 'flat_verified_recovery', signalId: signal.id,
        hadExposure: true, at: this.now() });
      this.markExposureReady('flat_verified_recovery');
      return;
    }
    if (account.openOrderCount !== 0) {
      // The account was flat before entry, so an open order on this symbol is
      // ours. Cancel exact IDs, then re-read before deciding exposure.
      let canceled = 0;
      try {
        const open = await this.broker.openOrders();
        // Only the exact entry order may be canceled. A missing order ID stays
        // an operator incident; it never authorizes attribute-based cancellation.
        const ours = entryState.orderId
          ? open.filter(order => order.orderId === entryState.orderId) : [];
        for (const order of ours) {
          try {
            await this.broker.cancelOrder(order.orderId, { reason: 'recovery_open_order' });
            canceled++;
          } catch { /* finality checked below */ }
        }
        await this.journal({ event: 'recovery_cancel_open_orders', signalId: signal.id,
          canceled, candidates: ours.length, at: this.now() });
        await this.sleep(500);
        account = await this.accountAfterFailure(signal.symbol);
      } catch { /* incident below */ }
      if (!account || account.openOrderCount !== 0) {
        this.incident = { reason: 'open_orders_require_operator', signalId: signal.id,
          openOrderCount: account?.openOrderCount ?? null, at: this.now() };
        await this.journal({ event: 'exposure_unknown', signalId: signal.id,
          reason: 'open_orders_require_operator', openOrderCount: account?.openOrderCount ?? null, at: this.now() });
        return;
      }
    }
    // The canceled remainder left a flat account with no open order. Whatever the
    // earlier status read said, there is no exposure now, so this is not a trade
    // and not an incident. Re-checking here is required: the flat test above ran
    // while our own order was still counted as open.
    if (account.flat === true && account.openOrderCount === 0 &&
        !positive(account.positionQuantity)) {
      await this.journal({ event: 'flat_after_unfilled_entry', signalId: signal.id,
        reason: reason + '_canceled_remainder', at: this.now() });
      this.markExposureReady('canceled_remainder_flat');
      this.halted = false;
      this.entriesBlocked = false;
      this.blockReason = null;
      this.incident = null;
      return;
    }
    // A position larger than the reconciled entry quantity means the fills we saw
    // were partial. Manage the whole position rather than declaring a mismatch.
    const kharakiPosition = this.risk.preset === 'Kharaki' && verifiedKharakiPosition(account, entryState);
    if ((this.risk.preset !== 'Kharaki' || kharakiPosition) && account.positionSide === side && positive(account.positionQuantity) &&
        account.positionQuantity > quantity * (1 + 1e-9)) {
      const reconciledQuantity = quantity;
      quantity = account.positionQuantity;
      entryState.quantity = quantity;
      await this.journal({ event: 'position_quantity_adopted', signalId: signal.id, symbol: signal.symbol,
        reconciledQuantity, accountQuantity: account.positionQuantity, at: this.now() });
    }
    if (account.positionSide !== side || !positive(account.positionQuantity) ||
        account.positionQuantity > quantity * (1 + 1e-9)) {
      this.incident = { reason: 'position_does_not_match_entry', signalId: signal.id,
        positionSide: account.positionSide, positionQuantity: account.positionQuantity,
        entrySide: side, entryQuantity: quantity, at: this.now() };
      await this.journal({ event: 'exposure_unknown', signalId: signal.id,
        reason: 'position_does_not_match_entry', positionSide: account.positionSide,
        positionQuantity: account.positionQuantity, at: this.now() });
      return;
    }
    // Reuse the existing exit plan, or build it using the hold selected before
    // submission when recovery is the first confirmation of a position.
    if (!entryState.exitPlan) {
      const history = entryState.orderId && typeof this.broker.fillsForOrder === 'function'
        ? await this.broker.fillsForOrder(entryState.orderId, { symbol: signal.symbol }) : null;
      const fills = history?.fills ?? [];
      // Entry price order of authority: venue fills, then the venue's own position
      // open price, then nothing. A missing price disables the stop rather than
      // inventing one - but it never falls back to a fixed-time close.
      const reportedFillQty = fills.reduce((sum, fill) => sum + fill.quantity, 0);
      const qty = kharakiPosition || !reportedFillQty ? account.positionQuantity : reportedFillQty;
      const fillPrice = reportedFillQty > 0 && (!kharakiPosition || qty <= reportedFillQty)
        ? fills.reduce((sum, fill) => sum + fill.price * fill.quantity, 0) / reportedFillQty : null;
      const entryPrice = positive(fillPrice) ? fillPrice
        : positive(account.positionOpenPrice) ? account.positionOpenPrice : null;
      const priceSource = positive(fillPrice) ? 'venue_trade_history'
        : positive(account.positionOpenPrice) ? 'venue_position_open_price' : 'unavailable_stop_disabled';
      const entryFees = fills.reduce((sum, fill) =>
        sum + (Number.isFinite(fill.fee) && fill.fee > 0 ? fill.fee : 0), 0);
      const holdPolicy = entryState.holdPolicy ??= this.drawPositionPolicy();
      const maxHoldMs = holdPolicy.maxHoldMs;
      const feeRate = Number.isFinite(this.risk.feeRate) ? this.risk.feeRate : 0.0006;
      if (positive(qty)) {
      const clockStart = this.risk.preset === 'Kharaki' ? this.kharakiAnchor(entryState.entry) : entryState.entry?.observed?.wallMs ?? this.now().wallMs;
      const gapMode = signal.random === true && holdPolicy.gapMode !== 'timed_market' ? 'none' : holdPolicy.gapMode;
      const gapGateMs = holdPolicy.gapGateMs ?? EXIT_MIN_HOLD_MS;
      const stopPolicy = this.risk.stopPolicyFor?.(signal.symbol, clockStart) ?? { stopBps: EXIT_STOP_BPS };
      entryState.exitPlan = { clockStart, deadlineAt: clockStart + maxHoldMs, maxHoldMs,
        entryPrice, entryFees, feeRate, quantity: qty, side, gapMode, gapGateMs, gapSteps: holdPolicy.gapSteps, ...stopPolicy };
      await this.journal({ event: 'exit_plan', signalId: signal.id, symbol: signal.symbol,
        entryFillAt: clockStart,
        clockStartSource: entryState.entry?.observed ? 'entry_observation' : 'recovery_confirmation',
        maxHoldMs, deadlineAt: entryState.exitPlan.deadlineAt, quantity: qty, entryPrice,
        entryFees: +entryFees.toFixed(8), feeRate, ...stopPolicy, minHoldMs: gapGateMs,
        gapEarlyBps: EXIT_GAP_EARLY_BPS, gapLateBps: EXIT_GAP_LATE_BPS,
        gapMode, gapGateMs, gapSteps: holdPolicy.gapSteps,
        random: signal.random === true, priceSource, at: this.now() });
      }
    }
    const useIocFallback = positive(this.risk.closeIocFallbackMs);
    if (entryState.exitPlan || useIocFallback) {
      const recoveryReason = entryState.exitReason ?? (!entryState.exitPlan ? 'recovery_close' : null);
      const decision = useIocFallback ? await this.exitWithPolicy(entryState, rules,
        recoveryReason ? { reason: recoveryReason } : undefined) : await this.runExitPolicy(entryState);
      entryState.exitReason = entryState.exitReason ?? decision.reason;
      account = decision.flatAccount ?? await this.accountAfterFailure(signal.symbol);
      if (!account) {
        this.incident = { reason: 'account_unavailable_after_exit_policy', signalId: signal.id,
          exitReason: decision.reason, at: this.now() };
        await this.journal({ event: 'exposure_unknown', signalId: signal.id,
          reason: 'account_unavailable_after_exit_policy', exitReason: decision.reason, at: this.now() });
        return;
      }
      if (account.flat === true && account.openOrderCount === 0) {
        this.recordPositionClose(signal.symbol);
        this.markExposureReady('recovery_policy_flat');
        this.halted = false;
        this.entriesBlocked = false;
        this.blockReason = null;
        this.incident = null;
        await this.journal({ event: 'flat_verified_recovery', signalId: signal.id,
          hadExposure: true, exitReason: decision.reason, at: this.now() });
        return;
      }
    }
    // No exit plan could be built. Never wait on a fixed timer: release if the
    // account is already flat, otherwise close immediately as an emergency.
    account = await this.accountAfterFailure(signal.symbol);
    if (account && account.flat === true && account.openOrderCount === 0) {
      this.recordPositionClose(signal.symbol);
      this.markExposureReady('recovery_flat_without_plan');
      this.halted = false;
      this.entriesBlocked = false;
      this.blockReason = null;
      this.incident = null;
      await this.journal({ event: 'flat_verified_recovery', signalId: signal.id,
        hadExposure: true, reason: 'no_plan_flat', at: this.now() });
      return;
    }
    // The IOC policy already managed its market fallback. Continue to the shared
    // account recheck if it exhausted its attempts during a venue outage.
    for (let attempt = 1; !useIocFallback && attempt <= 4; attempt++) {
      const quote = this.market.snapshot(signal.symbol, exitSide, this.now().wallMs);
      const usable = quote?.lbankUsable && positive(quote.lbank?.executablePrice);
      const plan = entryState.exitPlan;
      if (this.risk.marketStopExit === true && usable && plan && !isStopLoss(entryState.exitReason)) {
        const exitPrice = this.blendedExitPrice(quote, exitSide, account?.positionQuantity) ?? quote.lbank.executablePrice;
        const pnl = estimateNetBps({ side, entryPrice: plan.entryPrice, quantity: account?.positionQuantity,
          entryFees: plan.entryFees, exitPrice, feeRate: plan.feeRate });
        const stopBps = plan.stopBps ?? EXIT_STOP_BPS;
        if (pnl && pnl.netBps <= -stopBps) {
          entryState.exitReason = 'stop_loss_' + stopBps + 'bps';
          await this.journal({ event: 'exit_decision', signalId: signal.id, symbol: signal.symbol,
            reason: entryState.exitReason, netBps: +pnl.netBps.toFixed(2), at: this.now() });
        }
      }
      const marketStop = this.risk.marketStopExit === true && isStopLoss(entryState.exitReason);
      if ((!marketStop && !usable) ||
          (marketStop && (!positive(account?.positionQuantity) || account.positionSide !== side))) {
        await this.sleep(250);
        continue;
      }
      const slip = Math.max(this.risk.slippageBps, 50);
      const sign = exitSide === 'buy' ? 1 : -1;
      const reference = usable ? quote.lbank.executablePrice : plan?.entryPrice;
      const cap = reference * (1 + sign * slip / 10000);
      const tick = rules.priceTick;
      const price = marketStop ? reference
        : Number(((sign === 1 ? Math.floor(cap / tick) : Math.ceil(cap / tick)) * tick).toPrecision(15));
      if (!positive(price) || (!marketStop && (sign * (price - cap) > 0 || sign * (price - reference) < 0))) {
        await this.sleep(250);
        continue;
      }
      try {
        entryState.botCloseAttempted = true;
        await this.order(signal, attempt === 1 ? 'close_recovery' : 'close_recovery_retry',
          { quantity: account.positionQuantity, price, side: exitSide, reduceOnly: true,
            contractMultiplier: rules.contractMultiplier, guardBps: slip,
            ...(marketStop ? { orderKind: 'market', stopLoss: true } : {}) });
      } catch (error) {
        const safe = /^[a-z_]+$/.test(error?.message ?? '') ? error.message : 'recovery_close_failed';
        await this.journal({ event: 'recovery_close_failed', signalId: signal.id,
          attempt, reason: safe, at: this.now() });
      }
      account = await this.accountAfterFailure(signal.symbol);
      if (account && (account.flat !== true || account.openOrderCount !== 0 || positive(account.positionQuantity))) {
        hadExposure = true;
      }
      if (account?.flat === true && account.openOrderCount === 0) {
        this.recordPositionClose(signal.symbol);
        this.halted = false;
        this.entriesBlocked = false;
        this.blockReason = null;
        this.incident = null;
        await this.journal({ event: 'flat_verified_recovery', signalId: signal.id,
          hadExposure: true, exitReason: entryState.exitReason, at: this.now() });
        return;
      }
      if (!account) break;
    }
    // A venue rate-limit window can black out status reads for minutes while
    // every submitted order was already accepted. Re-verify on a slow cadence
    // instead of parking entries blocked until an operator intervenes; only a
    // persistent unresolvable state still becomes an exposure_unknown incident.
    for (let recheck = 0; recheck < 48; recheck++) {
      await this.sleep(recheck < 4 ? 4000 : 12000);
      const late = await this.accountAfterFailure(signal.symbol);
      if (late?.flat === true && late.openOrderCount === 0) {
        this.recordPositionClose(signal.symbol);
        this.halted = false;
        this.entriesBlocked = false;
        this.blockReason = null;
        this.incident = null;
        await this.journal({ event: 'flat_verified_recovery', signalId: signal.id,
          hadExposure: true, exitReason: entryState.exitReason,
          note: 'recovered_after_rate_limit_blind_window', at: this.now() });
        return;
      }
      if (!late) continue;
    }
    this.incident = { reason: 'recovery_close_unverified', signalId: signal.id,
      positionSide: account?.positionSide ?? null,
      positionQuantity: account?.positionQuantity ?? null,
      openOrderCount: account?.openOrderCount ?? null, at: this.now() };
    await this.journal({ event: 'exposure_unknown', signalId: signal.id,
      reason: 'recovery_close_unverified', positionSide: account?.positionSide ?? null,
      positionQuantity: account?.positionQuantity ?? null,
      openOrderCount: account?.openOrderCount ?? null, at: this.now() });
  }

  async order(signal, phase, order) {
    const entryPolicyRevision=phase==='open'?this.risk.entryPolicyRevision?.():undefined;
    this.currentOrderId = null;
    const clientOrderId = randomUUID();
    await this.journal({ event: 'order_intent', phase, signalId: signal.id, clientOrderId,
      symbol: signal.symbol, timeInForce: order.orderKind ?? this.broker?.timeInForce ?? 'IOC', ...order });
    let dispatch = this.now();
    let quote = this.market.snapshot(signal.symbol, order.side, dispatch.wallMs);
    const signalEntry = phase === 'open' && order.random !== true;
    const marketStop = order.orderKind === 'market' && order.reduceOnly === true &&
      (order.stopLoss === true || (phase.startsWith('close') && (order.iocFallback === true || (this.risk.preset === 'Kharaki' && order.timedMarketExit === true))));
    const binanceJumpEntry = signalEntry && this.entryPricing === 'binance_jump';
    const confirmedJumpEntry = binanceJumpEntry && signal.triggerMode === 'confirmed_binance_jump';
    const singleJumpEntry = confirmedJumpEntry ||
      (binanceJumpEntry && this.risk.cycleEntry === true && this.risk.cycleRetries !== true);
    const quoteUsable = signalEntry ? quote?.usable : quote?.lbankUsable;
    const proportional = this.entryPricing === 'jump_proportional';
    const dispatchLimitBps = proportional && phase === 'open'
      ? entryLimitThroughBps(signal.moveBps) : this.risk.slippageBps;
    const dispatchSpreadBps = proportional && phase === 'open'
      ? entryMaxSpreadBps(signal.moveBps) : MAX_LBANK_SPREAD_BPS;
    const dispatchMinGapBps = proportional && phase === 'open'
      ? Math.max(MIN_EXECUTABLE_GAP_BPS, dispatchLimitBps + 5)
      : MIN_EXECUTABLE_GAP_BPS + this.risk.slippageBps;
    if ((!marketStop && !binanceJumpEntry && !quoteUsable) || (signalEntry && ((!binanceJumpEntry && !acceptable(quote, dispatchMinGapBps, dispatchSpreadBps)) ||
        duration(signal.at, dispatch) > 500))) {
      await this.journal({ event: 'order_abandoned', clientOrderId, phase, signalId: signal.id,
        reason: 'quote_changed_before_dispatch',
        gate: { usable: quote?.usable ?? null, lbankUsable: quote?.lbankUsable ?? null,
          gapBps: quote?.directionalGapBps ?? null, spreadBps: quote?.spreadBps ?? null,
          minGapBps: dispatchMinGapBps, maxSpreadBps: dispatchSpreadBps,
          signalAgeMs: duration(signal.at, dispatch) } });
      throw Error('quote_changed_before_dispatch');
    }
    if (order.orderKind === 'ioc' && order.random === true &&
        !(depthBase(quote, order.side, order.price) >= order.quantity * order.contractMultiplier)) {
      await this.journal({ event: 'order_abandoned', clientOrderId, phase, signalId: signal.id,
        reason: 'ioc_insufficient_executable_depth' });
      throw Error('ioc_insufficient_executable_depth');
    }
    if (!marketStop && this.risk.requireDepth === true && positive(order.contractMultiplier)) {
      // Depth at dispatch is recorded, never a veto: a thin book can only cost
      // a partial fill, and that is reconciled like any other outcome.
      const availableBase = depthBase(quote, order.side, order.price);
      const requiredBase = order.quantity * order.contractMultiplier;
      if (availableBase === null || availableBase + 1e-12 < requiredBase) {
        await this.journal({ event: 'depth_below_size', clientOrderId, phase, signalId: signal.id,
          symbol: signal.symbol, requiredBase, availableBase, note: 'sending anyway', at: dispatch });
      }
    }
    const sign = order.side === 'buy' ? 1 : -1;
    const best = quote?.lbank?.executablePrice;
    const guardBps = Number.isFinite(order.guardBps) && order.guardBps >= 0
      ? order.guardBps : this.risk.slippageBps;
    // A close must not be abandoned because the book moved between decision and
    // dispatch: an exit that stays open is worse than one priced a little wide.
    const closePhase = typeof phase === 'string' && phase.startsWith('close');
    // Random entries have no signal to defend: they are priced through the touch
    // and must not be abandoned just because the book moved before dispatch.
    const loosePhase = closePhase || order.random === true;
    const bandBps = loosePhase ? guardBps * 3 : guardBps;
    const cap = best * (1 + sign * bandBps / 10000);
    const outside = loosePhase
      ? sign * (order.price - cap) > 0
      : (sign * (order.price - cap) > 0 || sign * (order.price - best) < 0);
    if (!marketStop && !binanceJumpEntry && outside) {
      await this.journal({ event: 'order_abandoned', clientOrderId, phase, signalId: signal.id,
        reason: 'price_changed_before_dispatch' });
      throw Error('price_changed_before_dispatch');
    }
    const minEdgeBps = phase === 'open' && this.entryPricing === 'jump_proportional'
      ? entryMinEdgeBps(signal.moveBps) : MIN_EXECUTABLE_GAP_BPS;
    if (phase === 'open' && order.random !== true && !binanceJumpEntry &&
        sign * 10000 * (quote.binance.lastTrade / order.price - 1) < minEdgeBps) {
      await this.journal({ event: 'order_abandoned', clientOrderId, phase, signalId: signal.id,
        reason: 'limit_gap_below_minimum', minEdgeBps,
        edgeBps: +((sign * 10000 * (quote.binance.lastTrade / order.price - 1))).toFixed(2) });
      throw Error('limit_gap_below_minimum');
    }
    let experimentDecision;
    let entryRevalidation=null;
    let cycleTiming=null;
    try {
    if(binanceJumpEntry){
      if (this.risk.cycleEntry === true) {
        cycleTiming = await awaitEntryCycle({ cycleClock: this.cycleClock, signal, market: this.market,
          now: this.now, sleep: this.sleep, rules: order.jumpGapRules,
          requireSignalCycle: signal.triggerMode === 'lbank_cycle' && this.risk.cycleRetries !== true });
      }
      // Reprice one final time using the freshest cached books after the wait.
      dispatch=this.now();quote=this.market.snapshot(signal.symbol,order.side,dispatch.wallMs);
      if(order.retryGuard&&order.retryGuard()!==true){const e=new Error('retry_background_fill_or_unknown');e.entryNotSent=true;throw e;}
      const plan=jumpGapEntry(signal,quote,order.jumpGapRules,this.risk.entryReferenceShare);
      const refuse=reason=>{const error=new Error(reason);error.entryNotSent=true;throw error;};
      if (this.risk.cachedOnlyPreflight === true &&
          this.broker.cachedRules(signal.symbol) !== order.jumpGapRules) refuse('instrument_rules_not_cached');
      if(duration(signal.at,dispatch)>(this.risk.preset==='Kharaki'?300:500))refuse('jump_gap_signal_stale');
      if(!plan.ok)refuse(plan.reason);
      if (this.risk.preset !== 'Kharaki' && confirmedJumpEntry && !this.signals.canDispatch(signal, dispatch)) refuse('binance_confirmation_expired');
      if (singleJumpEntry && dispatch.monoMs < this.dispatchCooldownUntil) {
        refuse('attempt_gap');
      }
      const rules=order.jumpGapRules;
      const cap=Math.min(order.notionalCap,rules.riskLimit>0?rules.riskLimit:Infinity);
      if (this.risk.preset==='Kharaki') {
        const buy=order.side==='buy';
        const retained=(buy?plan.reference/order.price-1:order.price/plan.reference-1)*10000;
        if (!(retained>=ENTRY_GAP_BPS-1e-8) || (buy?order.price<plan.touch:order.price>plan.touch)) refuse('kharaki_entry_quote_changed');
        plan.price=order.price;plan.retainedGapBps=retained;
      }
      const verified=this.risk.preset==='Kharaki' ? this.risk.kharakiSize(signal.symbol,order.side,plan.price) : null;
      if (this.risk.preset==='Kharaki' && (!verified || verified.leverage!==order.entryLeverage)) refuse('kharaki_settings_changed');
      if(verified && verified.quantity<order.quantity)refuse('kharaki_verified_capacity_changed');
      const quantity=verified ? order.quantity : Number((Math.floor(Math.min(order.quantity,cap/(plan.price*order.contractMultiplier))/rules.volumeTick)*rules.volumeTick).toPrecision(15));
      if(!(quantity>=rules.minVolume)||(!verified && quantity*plan.price*order.contractMultiplier>cap)||
        (rules.minNotional>0&&quantity*plan.price*order.contractMultiplier<rules.minNotional))refuse('jump_gap_size_outside_rules');
      entryRevalidation={...plan,originalPrice:order.price,originalQuantity:order.quantity};
      order={...order,price:plan.price,quantity};
    }
    const entryAllowed = () => order.majorEntrySource === 'kharaki_fee'
      ? this.risk.feeEntryAllowed?.(signal.symbol) === true : this.risk.entriesActive?.(this.now().wallMs) !== false;
    if (phase === 'open' && !entryAllowed()) {
      const error = new Error('schedule_idle');
      error.entryNotSent = true;
      throw error;
    }
    if (phase === 'open' && this.risk.cachedOnlyPreflight === true &&
        (this.exposureState !== 'entry_pending' || this.stateVerifiedAt === null ||
          dispatch.wallMs - this.stateVerifiedAt > this.readyMaxAgeMs)) {
      const error = new Error('account_verification_pending');
      error.entryNotSent = true;
      throw error;
    }
    if (phase === 'open' && this.risk.entryExperiment) {
      const decision = await this.risk.entryExperiment({ signal, order, quote, at: this.now().wallMs });
      experimentDecision = decision.audit;
      const refuse = reason => { const error = new Error(reason); error.entryNotSent = true; throw error; };
      if (!decision.allowed) refuse(decision.reason);
      dispatch = this.now();
      if (duration(signal.at, dispatch) > 500) refuse('experiment_signal_stale');
      if (confirmedJumpEntry && !this.signals.canDispatch(signal, dispatch)) refuse('binance_confirmation_expired');
    }
    if (phase === 'open' && order.majorEntrySource === 'fee_hourly' && !this.risk.hourlyMajorAllowed?.()) {
      throw Object.assign(new Error('fee_hourly_no_longer_due'), { entryNotSent: true });
    }
    if(phase==='open'){
      const refuse=reason=>{const error=new Error(reason);error.entryNotSent=true;throw error};
      if(!entryAllowed())refuse('schedule_idle');
      if(this.risk.entryPolicyRevision&&this.risk.entryPolicyRevision()!==entryPolicyRevision)refuse('entry_policy_changed');
    }
    } catch(error){
      if(error?.entryNotSent===true)await this.journal({event:'order_abandoned',clientOrderId,phase,signalId:signal.id,symbol:signal.symbol,reason:error.message,cycleTiming:error.cycleTiming??cycleTiming,experimentDecision});
      throw error;
    }
    if(cycleTiming)this.cycleClock.track(signal.symbol,signal.id,cycleTiming,dispatch.wallMs);
    const {jumpGapRules,notionalCap,retryGuard,...submittedOrder}=order;
    let ack, ackAt;
    try {
      if (singleJumpEntry || (phase === 'open' && order.random === true && this.cooldownJitter > 0)) {
        this.dispatchCooldownUntil = dispatch.monoMs + this.drawCooldown(this.minAttemptGapMs);
      }
      ack = await this.broker.submitIoc({ clientOrderId, symbol: signal.symbol, ...submittedOrder, dispatch, phase });
      ackAt = this.now();
    } catch (error) {
      if (error?.definitive === true) {
        // A local gate refusal cannot have reached the venue: no reconciliation,
        // no attribute matching and no resubmission.
        await this.journal({ event: 'order_abandoned', clientOrderId, phase, signalId: signal.id,
          reason: typeof error.code === 'string' ? error.code : 'local_gate_rejected', experimentDecision });
        throw error;
      }
      // A local timeout can follow acceptance. Reconcile once, never resubmit.
      ackAt = null;
    }
    const timing = {
      signalToDispatchMs: duration(signal.at, dispatch),
      signalToSubmitMs: duration(signal.at, dispatch),
      dispatchToAckMs: duration(dispatch, ackAt),
      submitToAckMs: duration(dispatch, ackAt),
      signalToAckMs: duration(signal.at, ackAt),
    };
    const wireKeys = ['dispatchToSendMs', 'dispatchToTransportMs', 'preSendJournalMs', 'browserRequestToSendMs',
      'transportToFetchMs', 'fetchToBrowserRequestMs', 'browserPreflightMs',
      'sendToHeadersMs', 'signToFetchMs', 'fetchToHeadersMs',
      'bodyReadMs', 'nodeTotalMs', 'sessionSetupMs'];
    const wire = Object.fromEntries(wireKeys.map(key => [
      key, Number.isFinite(ack?.wire?.[key]) && ack.wire[key] >= 0 ? ack.wire[key] : null,
    ]));
    if(binanceJumpEntry&&this.risk.cycleEntry===true)this.cycleClock.transportSample(ack?.wire?.sendToHeadersMs??ack?.wire?.fetchToHeadersMs);
    const orderId = typeof ack?.orderId === 'string' && /^[\w-]{1,120}$/.test(ack.orderId) ? ack.orderId : null;
    this.currentOrderId = orderId;
    if(phase==='open' && this.risk.preset==='Kharaki')
      this.kharakiEntryAck={signalId:signal.id,dispatch,ackAt,submittedQuantity:order.quantity};
    await this.journal({ event: 'order_dispatch', phase, signalId: signal.id,
      clientOrderId, dispatch, quote, timing, submittedPrice:order.price,submittedQuantity:order.quantity,entryRevalidation,cycleTiming,attemptNumber:order.attemptNumber??1,experimentDecision });
    await this.journal({ event: 'order_ack', phase, signalId: signal.id, clientOrderId,
      orderId, ackAt, random: order.random === true,
      status: ack?.accepted === true ? 'accepted' : ackAt ? 'unconfirmed' : 'unknown',
      quote: ackAt ? this.market.snapshot(signal.symbol, order.side, ackAt.wallMs) : null, timing, wire,
      timeInForce: ack?.timeInForce ?? order.orderKind ?? this.broker?.timeInForce ?? 'IOC' });
    const pendingReconciliation = this.broker.reconcile({ clientOrderId, orderId, symbol: signal.symbol,
      side: order.side, quantity: order.quantity, reduceOnly: order.reduceOnly === true, phase,
      orderKind: order.orderKind,
      ...(binanceJumpEntry&&this.risk.cycleRetries===true&&cycleTiming ? {cycleCancel:{ackOnly:this.risk.retryOnCancelAck===true,due:()=>order.retryGuard?.()===false||this.cycleClock.pairs.get(signal.symbol)?.exchangeMs>cycleTiming.anchorExchangeMs||this.now().wallMs>=cycleTiming.predictedUpdateAt+50}} : {}),
      ...(order.orderKind !== 'ioc' && binanceJumpEntry && (cycleTiming || confirmedJumpEntry) && positive(this.risk.cycleEntryCancelDelayMs)
        ? { cancelAtMonoMs: dispatch.monoMs + this.risk.cycleEntryCancelDelayMs } : {}) });
    const context={signal,phase,order,clientOrderId,orderId,dispatch,ackAt,cycleTiming};
    if (phase === 'close' && order.reduceOnly === true && order.orderKind === 'ioc' && positive(this.risk.closeIocFallbackMs)) {
      const audit = pendingReconciliation.then(result => this.completeOrderReconciliation(result, context))
        .catch(error => this.journal({ event: 'close_ioc_audit_failed', signalId: signal.id, symbol: signal.symbol,
          clientOrderId, orderId, reason: error.message, at: this.now() }));
      audit.catch(() => {});
      return { dispatch, audit };
    }
    const reconciliation = await pendingReconciliation;
    if(reconciliation?.cancelAccepted===true&&reconciliation.audit&&this.risk.retryOnCancelAck===true){
      const audit=reconciliation.audit.then(result=>this.completeOrderReconciliation(result,context));
      audit.catch(()=>{});
      // The controller attaches handlers immediately and owns this audit until settled.
      await this.journal({event:'entry_cancel_ack_pending',signalId:signal.id,clientOrderId,orderId,symbol:signal.symbol,attemptNumber:order.attemptNumber??1,phase,at:this.now()});
      return {fills:[],dispatch,observed:this.now(),ackAt,orderId,cycleTiming,noExposure:false,cancelAckOnly:true,audit};
    }
    return this.completeOrderReconciliation(reconciliation,context);
  }

  async completeOrderReconciliation(reconciliation,{signal,phase,order,clientOrderId,orderId,dispatch,ackAt,cycleTiming}) {
    const sign=order.side==='buy'?1:-1;
    if (reconciliation?.clientOrderId !== clientOrderId || reconciliation.terminal !== true ||
        reconciliation.remainingOpen !== false || !Array.isArray(reconciliation.fills)) throw Error('order_outcome_unknown');
    const fills = reconciliation.fills;
    const observed = this.now();
    if (new Set(fills.map(f => f.id)).size !== fills.length ||
        fills.some(f => typeof f.id !== 'string' || !/^[\w-]{1,120}$/.test(f.id) ||
          !positive(f.price) || !positive(f.quantity)) ||
        fills.reduce((sum, fill) => sum + fill.quantity, 0) > order.quantity * (1 + 1e-12)) throw Error('invalid_reconciled_fills');
    for (const fill of fills) {
      const at = fill.executionHostMs;
      // Only use a venue timestamp mapped to the host clock by the authorized adapter.
      const mapped = positive(at) && at >= dispatch.wallMs && at <= observed.wallMs &&
        Number.isFinite(fill.clockUncertaintyMs) && fill.clockUncertaintyMs >= 0 && fill.clockUncertaintyMs <= 10;
      const executionQuote = mapped ? this.market.snapshot(signal.symbol, order.side, at) : null;
      const observedQuote = this.market.snapshot(signal.symbol, order.side, observed.wallMs);
      const binancePrice = executionQuote?.usable ? executionQuote.binance.lastTrade : null;
      const observedBinancePrice = observedQuote?.usable ? observedQuote.binance.lastTrade : null;
      await this.journal({ event: 'order_fill', phase, signalId: signal.id, clientOrderId, orderId,
        symbol: signal.symbol, side: order.side, reduceOnly: order.reduceOnly === true,
        fillId: fill.id, price: fill.price, quantity: fill.quantity,
        fee: Number.isFinite(fill.fee) && fill.fee >= 0 ? fill.fee : null,
        feeAsset: typeof fill.feeAsset === 'string' ? fill.feeAsset : null,
        fillSource: typeof fill.source === 'string' ? fill.source : 'venue_reconcile',
        aggregateFill: fill.aggregate === true,
        exchangeExecutionMs: positive(fill.exchangeExecutionMs) ? fill.exchangeExecutionMs : null,
        executionHostMs: mapped ? at : null, clockUncertaintyMs: mapped ? fill.clockUncertaintyMs : null,
        observed, executionQuote, observedQuote,
        gapToFillBps: binancePrice ? sign * 10000 * (binancePrice / fill.price - 1) : null,
        gapAtObservationBps: observedBinancePrice ? sign * 10000 * (observedBinancePrice / fill.price - 1) : null,
        fillTimestampSource: mapped ? 'venue_mapped' : 'local_observation_only',
        executionTimestampAvailable: mapped,
        executionGapUnavailableReason: mapped ? null : 'no_authoritative_fill_timestamp',
        ackToObservationMs: ackAt ? duration(ackAt, observed) : null,
        signalToExecutionMs: mapped ? at - signal.at.wallMs : null,
        dispatchToExecutionMs: mapped ? at - dispatch.wallMs : null,
        ackToExecutionMs: mapped && ackAt ? at - ackAt.wallMs : null,
        dispatchToObservationMs: duration(dispatch, observed),
        submitToObservationMs: duration(dispatch, observed),
        signalToObservationMs: duration(signal.at, observed) });
    }
    await this.journal({ event: 'order_reconciled', phase, signalId: signal.id, clientOrderId,
      orderId, observed, fillCount: fills.length, filledQuantity: fills.reduce((sum, fill) => sum + fill.quantity, 0),
      terminalReason: typeof reconciliation.terminalReason === 'string' ? reconciliation.terminalReason : null,
      fillPriceSource: typeof reconciliation.fillPriceSource === 'string' ? reconciliation.fillPriceSource : null,
      aggregate: reconciliation.aggregate === true });
    // noExposure means the adapter already proved a flat account with no open
    // order while resolving this submission, so no further read is needed.
    return { fills, dispatch, observed, ackAt, orderId, submittedQuantity:order.quantity, terminalMs:reconciliation.terminalMs, entryClientOrderId:clientOrderId,attemptNumber:order.attemptNumber??1, cycleTiming, noExposure: reconciliation.noExposure === true };
  }
}

export { clock };
