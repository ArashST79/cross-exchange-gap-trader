import { randomUUID } from 'node:crypto';

export const BINANCE_JUMP_RULES = [
  { windowMs: 100, thresholdBps: 80 },
  { windowMs: 200, thresholdBps: 120 },
  { windowMs: 300, thresholdBps: 160 },
];

export class MultiWindowSignals {
  constructor() { this.bySymbol = new Map(); }
  invalidate(symbol) { this.bySymbol.delete(symbol); }
  observe(symbol, trade) {
    if (!Number.isSafeInteger(trade.id) || !(trade.price > 0) ||
        !Number.isFinite(trade.exchangeMs) || !Number.isFinite(trade.at?.wallMs)) {
      this.invalidate(symbol);
      return null;
    }
    const state = this.bySymbol.get(symbol) ?? { rows: [], lastSignalMs: -Infinity };
    this.bySymbol.set(symbol, state);
    if (trade.id <= state.id) return null;
    if (state.id !== undefined && trade.id !== state.id + 1) state.rows = [];
    state.id = trade.id;
    const age = trade.at.wallMs - trade.exchangeMs;
    if (age < -500 || age > 1000 || trade.exchangeMs < (state.rows.at(-1)?.exchangeMs ?? 0)) {
      state.rows = [];
      return null;
    }
    while (state.rows.length && state.rows[0].exchangeMs < trade.exchangeMs - 300) state.rows.shift();
    let matched;
    for (const rule of BINANCE_JUMP_RULES) {
      const baseline = state.rows.find(row => row.exchangeMs >= trade.exchangeMs - rule.windowMs);
      if (!baseline) continue;
      const moveBps = (trade.price / baseline.price - 1) * 10000;
      if (Math.abs(moveBps) + 1e-9 >= rule.thresholdBps) {
        matched = { rule, baseline, moveBps };
        break;
      }
    }
    state.rows.push(trade);
    if (!matched || trade.at.wallMs - state.lastSignalMs < 2000) return null;
    state.lastSignalMs = trade.at.wallMs;
    return { id: randomUUID(), symbol, side: matched.moveBps > 0 ? 'buy' : 'sell',
      at: trade.at, moveBps: matched.moveBps, baseline: matched.baseline.price,
      signalPrice: trade.price, windowMs: matched.rule.windowMs,
      thresholdBps: matched.rule.thresholdBps, baselineExchangeMs: matched.baseline.exchangeMs,
      exchangeMs: trade.exchangeMs, source: 'binance_jump' };
  }
}
