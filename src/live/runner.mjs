// Live session state, dispatch wiring, stop semantics, and live-only P&L.
// Dashboard code is never imported here.
import { Strategy } from '../strategy.mjs';
import { deriveOrders, STATES } from './journal.mjs';

const positive = value => Number.isFinite(value) && value > 0;

export function createLiveStrategy({ market, broker, journal, authorization, now, sleep, riskOverrides = {}, entryGuard = null }) {
  if (!authorization?.approved) throw new Error('authorization_not_approved');
  return new Strategy({
    market, broker, journal, now, sleep, entryGuard,
    risk: {
      maxNotionalUsdt: authorization.scope.maxOrderNotionalUsdt,
      maxBaseQuantity: authorization.scope.maxBaseQuantity,
      slippageBps: authorization.execution.slippageBps,
      holdMsMin: authorization.exit.holdMsMin,
      holdMsMax: authorization.exit.holdMsMax,
      leveragePolicy: authorization.scope.leveragePolicy,
      leverage: authorization.scope.leverage,
      requireDepth: true,
      ...riskOverrides,
    },
  });
}

export class LiveSession {
  constructor({ strategy, append, plan, authorization, now = () => Date.now() }) {
    this.strategy = strategy;
    this.append = append;
    this.plan = plan;
    this.authorization = authorization;
    this.now = now;
    this.events = [];
    this.state = 'starting';
    this.stopping = false;
    this.haltReason = null;
    this.lastStopReason = null;
    this.lastError = null;
    this.signalCounts = { total: 0, eligible: 0, quoteGate: 0, skipped: 0, blocked: 0 };
    this.latencies = { last: null, samples: [] };
    this.feeds = {};
    this.account = null;
    this.accountVerifiedAt = null;
  }

  setAccount(account) {
    if (!account || account.unknown === true) return this.setAccountUnknown();
    this.account = account;
    this.accountVerifiedAt = this.now();
    return true;
  }

  setAccountUnknown() {
    // Never keep old flat fields when a refresh fails.
    this.account = { unknown: true, flat: null, openOrderCount: null,
      positionSide: null, positionQuantity: null };
    this.accountVerifiedAt = null;
    return false;
  }

  accountIsVerifiedFlat({ maxAgeMs = 5000 } = {}) {
    const account = this.account;
    return Boolean(account && account.unknown !== true && account.flat === true &&
      account.openOrderCount === 0 && this.accountVerifiedAt !== null &&
      this.now() - this.accountVerifiedAt <= maxAgeMs);
  }

  async record(row) {
    this.events.push(row);
    if (this.events.length > 5000) this.events.splice(0, 1000);
    if (row.event === 'signal') {
      this.signalCounts.total++;
      if (row.eligible) this.signalCounts.eligible++;
      else this.signalCounts.quoteGate++;
      if (row.disposition === 'busy_halted_or_cooldown') this.signalCounts.blocked++;
    }
    if (row.event === 'skipped_before_submit') this.signalCounts.skipped++;
    if (row.event === 'halted') {
      this.haltReason = row.reason ?? 'halted';
      this.state = 'halted';
    }
    if (row.event === 'order_ack' && row.timing) {
      this.latencies.last = { signalToDispatchMs: row.timing.signalToDispatchMs ?? null,
        dispatchToAckMs: row.timing.dispatchToAckMs ?? null,
        signalToAckMs: row.timing.signalToAckMs ?? null,
        wire: row.wire ?? null, at: row.ackAt?.wallMs ?? this.now() };
      this.latencies.samples.push(this.latencies.last);
      if (this.latencies.samples.length > 50) this.latencies.samples.shift();
    }
    await this.append(row);
  }

  async onTrade(symbol, trade) {
    try {
      await this.strategy.trade(symbol, trade);
      if (this.state === 'starting') this.state = 'running';
    } catch (error) {
      this.lastError = error?.message ?? 'dispatch_error';
      this.haltReason = 'dispatch_error';
      this.state = 'halted';
      this.strategy.blockNewEntries('dispatch_error');
      await this.append({ event: 'live_error', reason: 'dispatch_error', at: this.now() });
    }
  }

  async stop(reason = 'operator_stop') {
    if (this.stopping) return;
    this.stopping = true;
    this.lastStopReason = reason;
    this.state = 'stopping';
    this.strategy.blockNewEntries(reason);
    await this.append({ event: 'live_stop', reason, at: this.now(),
      exposure: this.account && this.account.flat === false ? {
        side: this.account.positionSide, quantity: this.account.positionQuantity } : null });
  }

  updateFeed(symbol, venue, at, extra = {}) {
    const row = this.feeds[symbol] ?? { binance: 0, lbank: 0, binanceAt: null, lbankAt: null,
      binanceExchangeMs: null, lbankExchangeMs: null, invalid: 0 };
    row[venue]++;
    row[venue + 'At'] = at.wallMs;
    row[venue + 'ExchangeMs'] = extra.exchangeMs ?? null;
    if (extra.invalid) row.invalid++;
    this.feeds[symbol] = row;
  }

  invalidateFeed(symbol) {
    const row = this.feeds[symbol];
    if (row) { row.binanceAt = null; row.lbankAt = null; }
  }

  pnl() {
    const groups = new Map();
    for (const event of this.events) {
      if (event.event !== 'order_fill') continue;
      const key = event.signalId;
      if (!key) continue;
      const group = groups.get(key) ?? { symbol: event.symbol ?? null, side: null,
        entryValue: 0, entryQty: 0, exitValue: 0, exitQty: 0, fees: 0, feeKnown: true };
      group.symbol = event.symbol ?? group.symbol;
      if (event.fee === null || event.fee === undefined) group.feeKnown = false;
      else group.fees += event.fee;
      if (event.phase === 'open') {
        group.side = event.side ?? group.side;
        group.entryValue += event.price * event.quantity;
        group.entryQty += event.quantity;
      } else if (event.phase === 'close' || event.phase === 'close_retry') {
        group.exitValue += event.price * event.quantity;
        group.exitQty += event.quantity;
      }
      groups.set(key, group);
    }
    const closed = [];
    for (const [signalId, group] of groups) {
      if (!positive(group.entryQty) || group.exitQty + 1e-12 < group.entryQty) continue;
      const direction = group.side === 'sell' ? -1 : 1;
      const gross = direction * (group.exitValue - group.entryValue);
      closed.push({ signalId, symbol: group.symbol, side: group.side,
        entryQuantity: group.entryQty, exitQuantity: group.exitQty,
        entryNotional: group.entryValue, exitNotional: group.exitValue,
        grossPnl: gross, fees: group.feeKnown ? group.fees : null,
        netPnl: group.feeKnown ? gross - group.fees : null });
    }
    const fees = closed.length && closed.every(row => row.fees !== null)
      ? closed.reduce((sum, row) => sum + row.fees, 0) : null;
    return {
      source: 'reconciled_fills',
      includesPaper: false,
      closedCount: closed.length,
      grossPnl: closed.reduce((sum, row) => sum + row.grossPnl, 0),
      fees,
      netPnl: fees === null ? null : closed.reduce((sum, row) => sum + (row.netPnl ?? 0), 0),
      feeSource: fees === null ? null : 'venue_fill_fields',
      note: fees === null ? 'Fee fields unavailable on reconciled fills; net P&L withheld.' : null,
      trades: closed.slice(-20),
    };
  }

  snapshot() {
    const orders = [...deriveOrders(this.events).values()].map(order => ({
      clientOrderId: order.clientOrderId, orderId: order.orderId, phase: order.phase,
      symbol: order.symbol, side: order.side, reduceOnly: order.reduceOnly,
      requestedQuantity: order.requestedQuantity, filledQuantity: order.filledQuantity,
      state: order.state, updatedAt: order.updatedAt,
    }));
    const unresolved = orders.filter(order => !['filled', 'canceled', 'rejected'].includes(order.state));
    return {
      state: this.state,
      updatedAt: this.now(),
      stopping: this.stopping,
      entriesBlocked: this.strategy.entriesBlocked,
      blockReason: this.strategy.blockReason,
      haltReason: this.haltReason,
      lastStopReason: this.lastStopReason,
      lastError: this.lastError,
      incident: this.strategy.incident ?? null,
      signalCounts: this.signalCounts,
      feeds: this.feeds,
      account: this.account,
      accountVerifiedAt: this.accountVerifiedAt,
      accountFresh: this.accountVerifiedAt !== null &&
        this.now() - this.accountVerifiedAt <= 5000,
      exposure: this.account && this.account.flat === false ? {
        side: this.account.positionSide, quantity: this.account.positionQuantity,
        accountPositionCount: this.account.accountPositionCount,
      } : null,
      orders,
      unresolvedOrders: unresolved,
      unknownOrders: orders.filter(order => order.state === STATES.UNKNOWN),
      latency: this.latencies,
      pnl: this.pnl(),
      busy: this.strategy.busy,
    };
  }
}
