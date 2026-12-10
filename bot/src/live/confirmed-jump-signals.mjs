import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

export const jumpThresholdFile = 'jump-threshold.json';
export const validJumpThreshold = value => Number.isFinite(value) && value > 0;

export async function readJumpThreshold(path) {
  try {
    const value = JSON.parse(await readFile(path, 'utf8'));
    if (validJumpThreshold(value)) return value;
    throw Error('Invalid jump threshold');
  } catch (error) {
    if (error.code === 'ENOENT') return 100;
    throw error;
  }
}

export const confirmedJumpPolicy = Object.freeze({
  windowMs: 300,
  thresholdBps: 80,
  confirmations: 2,
});

export class ConfirmedJumpSignals {
  constructor({ confirmations = confirmedJumpPolicy.confirmations } = {}) {
    if (!Number.isSafeInteger(confirmations) || confirmations < 1) throw Error('Invalid confirmation count');
    this.confirmations = confirmations;
    this.thresholdBps = confirmedJumpPolicy.thresholdBps;
    this.bySymbol = new Map();
    this.stats = { trades: 0, confirmed: 0, signals: 0, retraced: 0, expired: 0 };
  }

  invalidate(symbol) { this.bySymbol.delete(symbol); }

  setThreshold(value) {
    if (!validJumpThreshold(value)) throw Error('Invalid jump threshold');
    if (value === this.thresholdBps) return;
    this.thresholdBps = value;
    this.bySymbol.clear();
  }

  observe(symbol, trade) {
    const policy = confirmedJumpPolicy;
    const age = trade.at?.wallMs - trade.exchangeMs;
    if (!Number.isSafeInteger(trade.id) || !(trade.price > 0) ||
        !Number.isFinite(age) || age < -500 || age > 500) {
      this.invalidate(symbol);
      return;
    }
    this.stats.trades++;
    let state = this.bySymbol.get(symbol);
    if (state && trade.id <= state.last.id) return;
    if (!state || trade.id !== state.last.id + 1 || trade.exchangeMs < state.last.exchangeMs) {
      state = { rows: [], candidate: null };
      this.bySymbol.set(symbol, state);
    }
    state.last = trade;
    while (state.rows.length && state.rows[0].exchangeMs < trade.exchangeMs - policy.windowMs) {
      state.rows.shift();
    }
    const candidate = state.candidate;
    if (candidate) {
      const move = this.move(trade, candidate.baseline);
      if (trade.exchangeMs - candidate.baseline.exchangeMs > policy.windowMs) {
        state.candidate = null;
        this.stats.expired++;
      } else if (move * candidate.direction + 1e-9 < this.thresholdBps) {
        state.candidate = null;
        this.stats.retraced++;
      }
    }
    if (!state.candidate && state.rows.length) {
      const baseline = state.rows[0];
      const move = this.move(trade, baseline);
      if (Math.abs(move) + 1e-9 >= this.thresholdBps) {
        const confirmed = this.confirmations === 1;
        state.candidate = { baseline, direction: Math.sign(move), firstAt: trade.exchangeMs,
          lastAt: trade.exchangeMs, count: 1, confirmed, sent: false };
        if (confirmed) this.stats.confirmed++;
      }
    } else if (state.candidate && trade.exchangeMs > state.candidate.lastAt) {
      state.candidate.lastAt = trade.exchangeMs;
      state.candidate.count++;
      if (!state.candidate.confirmed && state.candidate.count >= this.confirmations) {
        state.candidate.confirmed = true;
        this.stats.confirmed++;
      }
    }
    state.rows.push(trade);
  }

  move(trade, baseline) { return (trade.price / baseline.price - 1) * 10_000; }

  canDispatch(signal, at) {
    const candidate = this.bySymbol.get(signal.symbol)?.candidate;
    return signal.thresholdBps === this.thresholdBps && candidate?.confirmed === true &&
      candidate.firstAt === signal.firstConfirmationExchangeMs &&
      candidate.baseline.exchangeMs === signal.baselineExchangeMs &&
      at.wallMs - candidate.baseline.at.wallMs <= confirmedJumpPolicy.windowMs;
  }

  hasPendingConfirmation(symbol, at) {
    const candidate = this.bySymbol.get(symbol)?.candidate;
    return candidate?.confirmed === true && !candidate.sent &&
      at.wallMs - candidate.baseline.at.wallMs <= confirmedJumpPolicy.windowMs;
  }

  take(symbol, at, qualifies) {
    const state = this.bySymbol.get(symbol);
    const candidate = state?.candidate;
    const policy = confirmedJumpPolicy;
    if (!candidate?.confirmed || candidate.sent ||
        at.wallMs - candidate.baseline.at.wallMs > policy.windowMs) return null;
    const side = candidate.direction > 0 ? 'buy' : 'sell';
    if (!qualifies(side)) return null;
    candidate.sent = true;
    this.stats.signals++;
    return { id: randomUUID(), symbol, side, at,
      moveBps: this.move(state.last, candidate.baseline), baseline: candidate.baseline.price,
      signalPrice: state.last.price, windowMs: policy.windowMs, thresholdBps: this.thresholdBps,
      baselineExchangeMs: candidate.baseline.exchangeMs, exchangeMs: state.last.exchangeMs,
      measurementStartAt: candidate.baseline.at.wallMs, measurementEndAt: state.last.at.wallMs,
      confirmationCount: candidate.count, confirmationSpanMs: candidate.lastAt - candidate.firstAt,
      firstConfirmationExchangeMs: candidate.firstAt,
      source: 'binance_jump', triggerMode: 'confirmed_binance_jump' };
  }
}
