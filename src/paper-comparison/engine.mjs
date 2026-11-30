// Public-data simulation only. There is deliberately no authenticated broker,
// browser session, account balance, signing key or private endpoint in this module.
import { createHash, randomUUID } from 'node:crypto';
import { Market, decideExit } from '../strategy.mjs';
import { ConfirmedJumpSignals } from '../live/confirmed-jump-signals.mjs';
import { jumpGapEntry } from '../live/jump-gap-entry.mjs';
import { MinuteVolatility } from '../live/minute-volatility.mjs';

const EPS = 1e-10;
const MAJORS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'];
const positive = value => Number.isFinite(value) && value > 0;
const round = value => Number(value.toFixed(10));
const opposite = side => side === 'buy' ? 'sell' : 'buy';
const clockAt = wallMs => ({ wallMs, monoMs: wallMs });

function draw(seed, key, label) {
  return createHash('sha256').update(seed + '|' + key + '|' + label).digest().readUInt32BE(0) / 0x1_0000_0000;
}

export function visibleFill(levels, quantity, side, limit = null) {
  let filled = 0, value = 0;
  for (const [price, available] of levels ?? []) {
    if (!positive(price) || !positive(available)) continue;
    if (limit !== null && (side === 'buy' ? price > limit + EPS : price < limit - EPS)) break;
    const take = Math.min(available, quantity - filled);
    if (!(take > EPS)) break;
    filled += take; value += take * price;
    if (filled >= quantity - EPS) break;
  }
  return { quantity: round(filled), value, price: filled > EPS ? value / filled : null };
}

function normalizedRules(pair) {
  const lb = pair?.lbank;
  const priceTick = Number(lb?.priceTick), volumeTick = Number(lb?.quantityStep ?? lb?.volumeTick);
  const minVolume = Number(lb?.minQuantity ?? lb?.minOrderVolume), contractMultiplier = Number(lb?.volumeMultiple);
  if (![priceTick, volumeTick, minVolume, contractMultiplier].every(positive)) return null;
  // This matches the current cycle runner's explicitly selected unit-compatible universe.
  if (contractMultiplier !== 1) return null;
  return { priceTick, volumeTick, minVolume, contractMultiplier,
    minNotional: positive(Number(lb?.minNotional)) ? Number(lb.minNotional) : null };
}

function makeArm(id, scheduled) {
  return { id, scheduled, position: null, trades: [], events: [], rejects: {},
    acceptedGapOrders: 0, gapCount: 0, majorIndex: 0, pendingMajors: [],
    globalCooldownUntil: -Infinity, pairCooldownUntil: new Map(), attemptUntil: -Infinity,
    totalFeesUsdt: 0, grossRealizedUsdt: 0, entries: 0, partialEntries: 0,
    unresolved: false };
}

export class PaperComparison {
  constructor({ pairs, durationMs = 3 * 60 * 60_000, notionalUsdt = 100,
    feeRate = 0.0006, jumpThresholdBps = 100, ordersPerMajor = 10,
    seed = randomUUID(), startedAt = Date.now(), now = Date.now, onEvent = () => {},
    entriesActive = () => true } = {}) {
    if (!Array.isArray(pairs) || !pairs.length) throw new Error('paper_pairs_required');
    if (!(Number.isSafeInteger(durationMs) && durationMs >= 1000 && durationMs <= 24 * 60 * 60_000)) throw new Error('invalid_paper_duration');
    if (!(positive(notionalUsdt) && notionalUsdt <= 1e6)) throw new Error('invalid_paper_notional');
    if (!(Number.isFinite(feeRate) && feeRate >= 0 && feeRate <= 0.01)) throw new Error('invalid_paper_fee_rate');
    if (!(positive(jumpThresholdBps) && Number.isSafeInteger(ordersPerMajor) && ordersPerMajor >= 1 && ordersPerMajor <= 10000)) throw new Error('invalid_paper_strategy_settings');
    this.pairs = new Map(); this.rules = new Map();
    for (const pair of pairs) {
      const rules = normalizedRules(pair);
      if (typeof pair?.symbol === 'string' && rules) { this.pairs.set(pair.symbol, pair); this.rules.set(pair.symbol, rules); }
    }
    if (!this.pairs.size) throw new Error('paper_no_compatible_pairs');
    Object.assign(this, { durationMs, notionalUsdt, feeRate, jumpThresholdBps, ordersPerMajor,
      seed: String(seed), startedAt, now, onEvent, entriesActive });
    this.runId = randomUUID(); this.entryDeadlineAt = startedAt + durationMs;
    this.market = new Market({ historyMs: 12_000 });
    this.signals = new ConfirmedJumpSignals({ confirmations: 1 });
    this.signals.setThreshold(jumpThresholdBps);
    this.volatility = new MinuteVolatility();
    this.arms = { withScheduled: makeArm('withScheduled', true), gapOnly: makeArm('gapOnly', false) };
    this.state = 'collecting'; this.reason = null; this.finishedAt = null;
    this.observations = { binanceTrade: 0, binanceBook: 0, lbankBook: 0, invalid: 0, disconnects: 0 };
    this.lastObservedAt = null; this.firstUsableAt = null; this.sharedSignals = 0;
    this.usableSymbols = new Set();
    this.lossExperiment = null;
    this.consumedExitDepth = new WeakMap();
    this.nextMajorPollAt = startedAt;
  }

  emit(event) {
    this.onEvent({ ...event, runId: this.runId, paperOnly: true });
  }

  reject(arm, reason, signal = null) {
    arm.rejects[reason] = (arm.rejects[reason] ?? 0) + 1;
    // Aggregate rejections in status rather than writing every public tick.
    if (signal) arm.events.push({ event: 'paper_skipped', reason, symbol: signal.symbol, at: signal.at.wallMs });
    if (arm.events.length > 50) arm.events.shift();
  }

  ingest(event) {
    if (this.finishedAt !== null || !event || !this.pairs.has(event.symbol)) return;
    const at = Number(event.at), exchangeMs = Number(event.exchangeMs);
    if (!Number.isFinite(at) || at < this.startedAt - 1000) { this.observations.invalid++; return; }
    const { type, symbol } = event;
    if (type === 'disconnect') {
      this.observations.disconnects++;
      for (const venue of event.venue ? [event.venue] : ['binance', 'binanceBook', 'lbank']) this.market.invalidate(symbol, venue, clockAt(at));
      if (!event.venue || event.venue === 'binance') this.signals.invalidate(symbol);
      return;
    }
    if (!Number.isFinite(exchangeMs)) { this.observations.invalid++; return; }
    if (type === 'binanceTrade') {
      if (!positive(event.price) || !Number.isSafeInteger(event.id)) { this.observations.invalid++; return; }
      const trade = { at: clockAt(at), price: event.price, exchangeMs, eventMs: event.eventMs ?? exchangeMs, id: event.id };
      this.market.push(symbol, 'binance', trade);
      this.signals.observe(symbol, trade);
      if (Math.abs(at - exchangeMs) <= 500) this.volatility.observe(symbol, event.price, exchangeMs);
    } else if (type === 'binanceBook') {
      if (!(positive(event.bid) && positive(event.ask) && event.bid < event.ask)) { this.observations.invalid++; return; }
      this.market.push(symbol, 'binanceBook', { at: clockAt(at), exchangeMs, bid: event.bid, ask: event.ask,
        bidQty: event.bidQty ?? null, askQty: event.askQty ?? null });
    } else if (type === 'lbankBook') {
      const valid = rows => Array.isArray(rows) && rows.length > 0 && rows.every(row =>
        Array.isArray(row) && row.length === 2 && row.every(positive));
      if (!valid(event.bids) || !valid(event.asks)) { this.observations.invalid++; return; }
      const bids = [...event.bids].sort((a, b) => b[0] - a[0]), asks = [...event.asks].sort((a, b) => a[0] - b[0]);
      if (!(bids[0][0] < asks[0][0])) { this.observations.invalid++; return; }
      this.market.push(symbol, 'lbank', { at: clockAt(at), exchangeMs, bid: bids[0][0], ask: asks[0][0], levels: { bids, asks } });
    } else return;
    this.observations[type]++;
    this.lastObservedAt = Math.max(this.lastObservedAt ?? at, at);
    const coverageQuote = this.market.snapshot(symbol, 'buy', at);
    if (coverageQuote.usable) this.firstUsableAt ??= at;
    if (coverageQuote.usable && coverageQuote.binanceBook?.usable) this.usableSymbols.add(symbol);
    this.tick(at);
    if (this.state !== 'collecting' || !this.entriesActive(at)) return;
    const signal = this.signals.take(symbol, clockAt(at), side =>
      jumpGapEntry({ side }, this.market.snapshot(symbol, side, at)).ok);
    if (!signal) return;
    // One shared candidate and deterministic draw keys keep matching gap trades
    // identical across arms. Busy/cooldown differences can still change which
    // later signals each arm takes; that is part of the comparison.
    signal.id = `${symbol}:${signal.baselineExchangeMs}:${signal.firstConfirmationExchangeMs}`;
    this.sharedSignals++;
    for (const arm of Object.values(this.arms)) this.openGap(arm, signal, at);
  }

  eligible(arm, symbol, at) {
    return this.state === 'collecting' && at < this.entryDeadlineAt && this.entriesActive(at) &&
      !arm.position && !arm.unresolved && at >= arm.globalCooldownUntil &&
      at >= (arm.pairCooldownUntil.get(symbol) ?? -Infinity) && at >= arm.attemptUntil;
  }

  cooldown(key, label, base = 60_000) {
    return Math.round(base * (0.7 + 0.6 * draw(this.seed, key, label)));
  }

  openGap(arm, signal, at) {
    if (!this.eligible(arm, signal.symbol, at)) { this.reject(arm, arm.position ? 'position_busy' : 'entry_gate', signal); return false; }
    if (arm.scheduled && arm.pendingMajors[0]?.at <= at) { this.reject(arm, 'scheduled_entry_due', signal); return false; }
    const rules = this.rules.get(signal.symbol), quote = this.market.snapshot(signal.symbol, signal.side, at);
    const plan = jumpGapEntry(signal, quote, rules, 0.40);
    if (!plan.ok) { this.reject(arm, plan.reason, signal); return false; }
    const late = draw(this.seed, signal.id, 'exit-mode') < 0.5;
    const policy = { gapMode: late ? 'late' : 'standard', gapGateMs: 10_000,
      maxHoldMs: late ? 60_000 : Math.round(300_000 + 900_000 * Math.sqrt(draw(this.seed, signal.id, 'hold'))) };
    arm.attemptUntil = at + this.cooldown(signal.id, 'attempt', 20_000);
    const accepted = this.open(arm, { id: signal.id, symbol: signal.symbol, side: signal.side,
      strategy: 'gap', limit: plan.price, at, policy });
    if (accepted && arm.scheduled) {
      arm.acceptedGapOrders++; arm.gapCount++;
      if (arm.gapCount >= this.ordersPerMajor) {
        arm.gapCount = 0;
        const key = `major:${++arm.majorIndex}:${signal.id}`;
        arm.pendingMajors.push({ key, at: at + Math.round(120_000 + 120_000 * draw(this.seed, key, 'delay')) });
      }
    } else if (accepted) arm.acceptedGapOrders++;
    return accepted;
  }

  open(arm, { id, symbol, side, strategy, limit, at, policy, lossTargetUsdt = null, sizeAtPrice = null }) {
    const rules = this.rules.get(symbol), quote = this.market.snapshot(symbol, side, at);
    if (!rules || !quote.lbankUsable) { this.reject(arm, 'entry_quote_unavailable'); return false; }
    const touch = quote.lbank.executablePrice;
    const sizePrice = sizeAtPrice ?? limit ?? touch;
    const quantity = Number((Math.floor(this.notionalUsdt / (sizePrice * rules.volumeTick * rules.contractMultiplier)) * rules.volumeTick).toPrecision(15));
    if (!(quantity >= rules.minVolume - EPS) || quantity <= 0 ||
        (rules.minNotional && quantity * sizePrice * rules.contractMultiplier < rules.minNotional)) {
      this.reject(arm, 'below_contract_minimum'); return false;
    }
    const levels = side === 'buy' ? quote.lbank.levels?.asks : quote.lbank.levels?.bids;
    const filled = visibleFill(levels, quantity * rules.contractMultiplier, side, limit);
    if (!(filled.quantity > EPS)) { this.reject(arm, 'unfilled_ioc'); return true; }
    const fee = filled.value * this.feeRate;
    const stop = this.volatility.plan(symbol, at);
    arm.entries++; arm.totalFeesUsdt += fee;
    if (filled.quantity < quantity * rules.contractMultiplier - EPS) arm.partialEntries++;
    arm.position = { id, symbol, side, strategy, entryAt: at, entryPrice: filled.price,
      quantity: filled.quantity, remaining: filled.quantity, entryValueUsdt: filled.value,
      requestedNotionalUsdt: this.notionalUsdt, entryFeeUsdt: fee, exitFeeUsdt: 0,
      grossUsdt: 0, exitValueUsdt: 0, exitQuantity: 0, ...policy, stopBps: stop.stopBps,
      volatilityMinutes: stop.volatilityMinutes, closingReason: null, lossTargetUsdt };
    this.consumedExitDepth.set(arm.position, { exchangeMs: null, snapshots: new Set() });
    this.emit({ event: 'paper_entry', arm: arm.id, at, trade: { ...arm.position },
      fillModel: 'immediate_visible_depth', remainderCanceled: Math.max(0, quantity - filled.quantity) });
    return true;
  }

  manage(arm, at) {
    const pos = arm.position;
    if (!pos) return;
    const exitSide = opposite(pos.side), quote = this.market.snapshot(pos.symbol, exitSide, at);
    if (!quote.lbankUsable) return;
    const lb = quote.lbank, bb = quote.binanceBook;
    const levels = exitSide === 'sell' ? lb.levels?.bids : lb.levels?.asks;
    const fill = visibleFill(levels, pos.remaining, exitSide);
    const estimatedPrice = fill.quantity >= pos.remaining - EPS ? fill.price : lb.executablePrice;
    const elapsedMs = at - pos.entryAt;
    if (!pos.closingReason) {
      if (elapsedMs >= pos.maxHoldMs) pos.closingReason = 'maximum_hold';
      else if (pos.lossTargetUsdt !== null) {
        const unrealized = (pos.side === 'buy' ? 1 : -1) * (estimatedPrice - pos.entryPrice) * pos.remaining;
        const estimatedNet = pos.grossUsdt + unrealized - pos.entryFeeUsdt - pos.exitFeeUsdt - estimatedPrice * pos.remaining * this.feeRate;
        if (estimatedNet <= -pos.lossTargetUsdt) pos.closingReason = 'paper_loss_threshold';
      } else {
        const useGap = pos.gapMode !== 'none' && bb?.usable;
        const decision = decideExit({ side: pos.side, entryPrice: pos.entryPrice, quantity: pos.quantity,
          entryFees: pos.entryFeeUsdt, feeRate: this.feeRate, exitPrice: estimatedPrice,
          lbankBid: lb.bid, lbankAsk: lb.ask,
          binanceBid: useGap ? bb.bid : null, binanceAsk: useGap ? bb.ask : null,
          elapsedMs, maxHoldMs: pos.maxHoldMs, stopBps: pos.stopBps,
          gapGateMs: pos.gapGateMs, gapBpsOverride: pos.gapMode === 'late' ? 15 : null,
          gapBeforeWatch: pos.gapMode === 'late' });
        if (decision && decision.watchBps == null) pos.closingReason = decision.reason;
      }
    }
    if (!pos.closingReason || !(fill.quantity > EPS)) return;
    // A repeated transport delivery does not replenish the visible book. Each
    // arm is its own counterfactual, but one position may consume an identical
    // source snapshot only once. Keep identities only for the latest source
    // timestamp; Market rejects older venue timestamps.
    const consumed = this.consumedExitDepth.get(pos);
    if (consumed.exchangeMs !== null && lb.exchangeMs < consumed.exchangeMs) return;
    if (consumed.exchangeMs !== lb.exchangeMs) {
      consumed.exchangeMs = lb.exchangeMs;
      consumed.snapshots.clear();
    }
    const depthIdentity = JSON.stringify(levels);
    if (consumed.snapshots.has(depthIdentity)) return;
    consumed.snapshots.add(depthIdentity);
    const gross = (pos.side === 'buy' ? 1 : -1) * (fill.value - fill.quantity * pos.entryPrice);
    const fee = fill.value * this.feeRate;
    pos.grossUsdt += gross; pos.exitFeeUsdt += fee; pos.exitValueUsdt += fill.value;
    pos.exitQuantity += fill.quantity; pos.remaining = Math.max(0, round(pos.remaining - fill.quantity));
    arm.grossRealizedUsdt += gross; arm.totalFeesUsdt += fee;
    if (pos.remaining > EPS) return;
    const trade = { id: pos.id, arm: arm.id, strategy: pos.strategy, symbol: pos.symbol, side: pos.side,
      entryAt: pos.entryAt, exitAt: at, entryPrice: pos.entryPrice,
      exitPrice: pos.exitValueUsdt / pos.exitQuantity, quantity: pos.quantity,
      requestedNotionalUsdt: pos.requestedNotionalUsdt, entryNotionalUsdt: round(pos.entryValueUsdt),
      grossUsdt: round(pos.grossUsdt), feesUsdt: round(pos.entryFeeUsdt + pos.exitFeeUsdt),
      netAfterFeesUsdt: round(pos.grossUsdt - pos.entryFeeUsdt - pos.exitFeeUsdt),
      fundingUsdt: null, reason: pos.closingReason, stopBps: pos.stopBps, holdMs: at - pos.entryAt,
      ...(pos.lossTargetUsdt !== null ? { lossTargetUsdt: pos.lossTargetUsdt } : {}) };
    arm.trades.push(trade); arm.position = null;
    arm.globalCooldownUntil = at + this.cooldown(pos.id, 'global');
    arm.pairCooldownUntil.set(pos.symbol, at + this.cooldown(pos.id, 'pair'));
    this.emit({ event: 'paper_trade_closed', arm: arm.id, at, trade });
  }

  tryMajor(at) {
    const arm = this.arms.withScheduled, slot = arm.pendingMajors[0];
    if (at < this.nextMajorPollAt) return;
    this.nextMajorPollAt = at + 1000;
    if (!slot || at < slot.at || at < (slot.retryAt ?? -Infinity) || this.state !== 'collecting' || arm.position) return;
    const candidates = MAJORS.filter(symbol => this.pairs.has(symbol) && this.eligible(arm, symbol, at));
    if (!candidates.length) return;
    const symbol = candidates[Math.floor(draw(this.seed, slot.key, 'symbol') * candidates.length)];
    if (!this.eligible(arm, symbol, at)) return;
    const side = draw(this.seed, slot.key, 'side') < 0.5 ? 'buy' : 'sell';
    const quote = this.market.snapshot(symbol, side, at);
    if (!quote.lbankUsable) { slot.retryAt = at + 5000; return; }
    const ioc = draw(this.seed, slot.key, 'order-kind') < 0.5;
    const rules = this.rules.get(symbol), touch = quote.lbank.executablePrice;
    const cap = touch * (side === 'buy' ? 1.005 : 0.995);
    const limit = ioc ? (side === 'buy' ? Math.floor(cap / rules.priceTick) : Math.ceil(cap / rules.priceTick)) * rules.priceTick : null;
    if (ioc) {
      const quantity = Math.floor(this.notionalUsdt / (touch * rules.volumeTick)) * rules.volumeTick;
      const depth = visibleFill(side === 'buy' ? quote.lbank.levels.asks : quote.lbank.levels.bids, quantity, side, limit);
      if (depth.quantity < quantity - EPS) { this.reject(arm, 'scheduled_ioc_insufficient_depth'); slot.retryAt = at + 5000; return; }
    }
    const accepted = this.open(arm, { id: slot.key, symbol, side, strategy: 'scheduled', limit, at, sizeAtPrice: touch,
      policy: { gapMode: 'none', gapGateMs: 10_000,
        maxHoldMs: Math.round(300_000 + 600_000 * draw(this.seed, slot.key, 'hold')) } });
    arm.attemptUntil = at + this.cooldown(slot.key, 'attempt', 20_000);
    if (accepted) arm.pendingMajors.shift(); else slot.retryAt = at + 5000;
  }

  tick(at = this.now()) {
    if (this.finishedAt !== null) return;
    if (this.state === 'collecting' && at >= this.entryDeadlineAt) this.stopEntries('duration_elapsed', at);
    for (const arm of Object.values(this.arms)) this.manage(arm, at);
    if (this.lossExperiment) this.manage(this.lossExperiment, at);
    this.tryMajor(at);
    if (this.state === 'draining' && !Object.values(this.arms).some(arm => arm.position) && !this.lossExperiment?.position) this.finish(at);
  }

  stopEntries(reason = 'operator_stop', at = this.now()) {
    if (this.finishedAt !== null) return;
    this.state = 'draining'; this.reason = reason;
    this.entryDeadlineAt = Math.min(this.entryDeadlineAt, at);
  }

  finish(at = this.now(), reason = this.reason) {
    if (this.finishedAt !== null) return;
    const unresolved = Object.values(this.arms).some(arm => arm.position) || Boolean(this.lossExperiment?.position);
    const partialCoverage = this.usableSymbols.size < this.pairs.size || this.observations.disconnects > 0 || this.observations.invalid > 0;
    this.state = unresolved ? 'incomplete' : this.firstUsableAt === null ? 'no_data' : partialCoverage ? 'incomplete' : 'completed';
    this.reason = !unresolved && this.firstUsableAt !== null && partialCoverage ? 'partial_public_data' :
      reason ?? (this.state === 'no_data' ? 'no_usable_public_quotes' : null);
    this.finishedAt = at;
    for (const arm of [...Object.values(this.arms), ...(this.lossExperiment ? [this.lossExperiment] : [])]) arm.unresolved = Boolean(arm.position);
  }

  startLossExperiment({ balanceUsdt = 40, symbol = 'BTCUSDT', side = null } = {}, at = this.now()) {
    if (this.finishedAt !== null || this.state !== 'collecting') throw new Error('paper_comparison_not_collecting');
    if (this.lossExperiment?.position) throw new Error('paper_experiment_already_running');
    if (!(positive(balanceUsdt) && balanceUsdt <= 1e6) || !this.pairs.has(symbol)) throw new Error('invalid_paper_experiment');
    if (side !== null && !['buy', 'sell'].includes(side)) throw new Error('invalid_paper_side');
    const arm = makeArm('lossExperiment', false), key = `loss-experiment:${at}`;
    const chosenSide = side ?? (draw(this.seed, key, 'side') < 0.5 ? 'buy' : 'sell');
    this.open(arm, { id: key, symbol, side: chosenSide, strategy: 'loss_threshold_experiment', limit: null, at,
      policy: { gapMode: 'none', gapGateMs: 0, maxHoldMs: 600_000 }, lossTargetUsdt: balanceUsdt * 0.05 });
    if (!arm.position) throw new Error('paper_experiment_quote_or_size_unavailable');
    arm.hypotheticalBalanceUsdt = balanceUsdt;
    this.lossExperiment = arm;
    return this.armSnapshot(arm);
  }

  armSnapshot(arm) {
    const grossUsdt = arm.trades.reduce((sum, trade) => sum + trade.grossUsdt, 0);
    const feesUsdt = arm.trades.reduce((sum, trade) => sum + trade.feesUsdt, 0);
    const byStrategy = Object.fromEntries(['gap', 'scheduled', 'loss_threshold_experiment'].map(strategy => {
      const trades = arm.trades.filter(trade => trade.strategy === strategy);
      return [strategy, { tradeCount: trades.length,
        netAfterFeesUsdt: round(trades.reduce((sum, trade) => sum + trade.netAfterFeesUsdt, 0)) }];
    }));
    return { tradeCount: arm.trades.length, tradesClosed: arm.trades.length, entries: arm.entries,
      acceptedGapOrders: arm.acceptedGapOrders, partialEntries: arm.partialEntries,
      grossUsdt: round(grossUsdt), feesUsdt: round(feesUsdt), netAfterFeesUsdt: round(grossUsdt - feesUsdt),
      fundingStatus: 'not_modeled', netPnlUsdt: null,
      realizedCashFlowAfterFeesUsdt: round(arm.grossRealizedUsdt - arm.totalFeesUsdt),
      totalFeesPaidUsdt: round(arm.totalFeesUsdt), accountingScope: 'closed_trades_only',
      openPosition: arm.position ? { symbol: arm.position.symbol, side: arm.position.side,
        strategy: arm.position.strategy, entryAt: arm.position.entryAt, entryPrice: arm.position.entryPrice,
        remainingQuantity: arm.position.remaining, deadlineAt: arm.position.entryAt + arm.position.maxHoldMs,
        lossTargetUsdt: arm.position.lossTargetUsdt } : null,
      pendingScheduled: arm.pendingMajors.length, rejects: { ...arm.rejects }, unresolved: arm.unresolved,
      byStrategy, recentTrades: arm.trades.slice(-10),
      ...(arm.hypotheticalBalanceUsdt ? { hypotheticalBalanceUsdt: arm.hypotheticalBalanceUsdt } : {}) };
  }

  snapshot(at = this.now()) {
    const arms = Object.fromEntries(Object.entries(this.arms).map(([key, arm]) => [key, this.armSnapshot(arm)]));
    const difference = round(arms.withScheduled.netAfterFeesUsdt - arms.gapOnly.netAfterFeesUsdt);
    const bothFlat = !arms.withScheduled.openPosition && !arms.gapOnly.openPosition;
    const scheduledCount = arms.withScheduled.byStrategy.scheduled.tradeCount;
    const complete = this.state === 'completed' && bothFlat;
    return { schema: 'paper-comparison/v1', runId: this.runId, state: this.state, reason: this.reason,
      startedAt: this.startedAt, entryDeadlineAt: this.entryDeadlineAt, finishedAt: this.finishedAt,
      updatedAt: at, elapsedMs: at - this.startedAt, paperOnly: true,
      config: { durationMs: this.durationMs, notionalUsdt: this.notionalUsdt, feeRate: this.feeRate,
        jumpThresholdBps: this.jumpThresholdBps, ordersPerMajor: this.ordersPerMajor,
        seed: this.seed, pairCount: this.pairs.size, symbols: [...this.pairs.keys()] },
      feed: { ...this.observations, firstUsableAt: this.firstUsableAt, lastObservedAt: this.lastObservedAt,
        sharedSignals: this.sharedSignals,
        coverage: { usablePairCount: this.usableSymbols.size, expectedPairCount: this.pairs.size,
          missingSymbols: [...this.pairs.keys()].filter(symbol => !this.usableSymbols.has(symbol)),
          detectedInterruptions: this.observations.disconnects, invalidObservations: this.observations.invalid,
          status: this.firstUsableAt === null ? 'none' : this.usableSymbols.size < this.pairs.size || this.observations.disconnects > 0 || this.observations.invalid > 0 ? 'partial' : 'no_detected_gaps' } }, arms,
      comparison: { differenceAfterFeesUsdt: difference, complete,
        accountingComplete: false, fundingStatus: 'not_modeled',
        winner: complete && scheduledCount > 0 ? (Math.abs(difference) < EPS ? 'tie' : difference > 0 ? 'withScheduled' : 'gapOnly') : null,
        interpretation: !complete ? 'pending_or_incomplete' : scheduledCount === 0 ? 'no_scheduled_trade_observed' : 'sample_result_only',
        scheduledTradesObserved: scheduledCount },
      lossExperiment: this.lossExperiment ? this.armSnapshot(this.lossExperiment) : null,
      assumptions: [
        'Paper simulation; no real orders, balance, transfers or account access.',
        'Both arms receive the same observed public stream; positions and cooldowns are independent.',
        'Never-usable symbols or detected feed interruptions make the comparison incomplete; absence of detected gaps cannot prove full exchange data coverage.',
        'Fixed entry notional is a budget; contract rounding and visible partial fills may produce smaller positions.',
        `Assumed fee on each side: ${(this.feeRate * 100).toFixed(4)}%; not a verified account fee tier.`,
        'Visible-depth immediate fills include spread/depth cost but omit real order latency, queue priority and market impact.',
        'Funding, liquidation and exchange refusal effects are not simulated; netAfterFeesUsdt excludes funding.',
        'Signal, gap-price and exit-decision helpers are shared with the live code; this is a paper execution model, not live execution.',
        'Scheduled count starts at zero for this comparison; random draws are reproducible and shared for matching gap trades.',
        'Both paper arms allow entries throughout the acquisition window; the live bot schedule and controls are untouched.',
        'Adaptive stops use observed completed minutes; before ten complete minutes the existing 100 bps fallback applies.',
        'A missing exit quote leaves an unresolved position; it never creates a fictional closing fill.',
        'Paper experiment results are separate from both comparison arms and cannot force a particular loss.',
      ] };
  }

  report(at = this.now()) {
    return { ...this.snapshot(at), trades: Object.fromEntries(Object.entries(this.arms).map(([key, arm]) => [key, arm.trades])),
      experimentTrades: this.lossExperiment?.trades ?? [] };
  }
}
