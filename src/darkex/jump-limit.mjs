import { ENTRY_GAP_BPS } from '../live/jump-gap-entry.mjs';

// The limit enforces the minimum edge even when the venue book is unavailable.
export function jumpLimit(signal, rule) {
  const reference = signal.signalPrice;
  if (!Number.isFinite(reference) || reference <= 0 ||
      !['buy', 'sell'].includes(signal.side) || !Number.isInteger(rule.decimals) ||
      rule.decimals < 0 || rule.decimals > 12) return null;
  const buy = signal.side === 'buy';
  const factor = 1 + ENTRY_GAP_BPS / 10000;
  const scale = 10 ** rule.decimals;
  const units = (buy ? reference / factor : reference * factor) * scale;
  if (!Number.isSafeInteger(Math.ceil(units))) return null;
  const price = (buy ? Math.floor(units) : Math.ceil(units)) / scale;
  if (price <= 0) return null;
  return { ok: true, price, reference, limitEdgeBps: ((buy ? reference / price : price / reference) - 1) * 10000 };
}
