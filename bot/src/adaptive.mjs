const weights = {
  binanceLiquidity: .10, lbankLiquidity: .10, spreadQuality: .10, depthAtSize: .15,
  activityVolatility: .10, qualifyingMoveRate: .10, actionableDivergence: .15,
  feedReliability: .10, timestampCoverage: .05, netOfCosts: .05,
};
const unitValue = n => Number.isFinite(n) && n >= 0 && n <= 1;

// Each metric is an explicit 0–1 score derived from one completed observation
// window at the stated order size. Missing evidence excludes the candidate.
export function proposeAdaptive({ universe, windows, members, sizeUsdt, nowMs,
  minWindowMs = 15 * 60000, minMembershipMs = 60 * 60000, replaceThreshold = .12 } = {}) {
  if (!Number.isFinite(nowMs) || !Number.isFinite(sizeUsdt) || sizeUsdt <= 0 ||
      !Number.isFinite(minWindowMs) || minWindowMs <= 0 || !Number.isFinite(minMembershipMs) ||
      minMembershipMs < 0 || !unitValue(replaceThreshold)) throw Error('Invalid adaptive configuration');
  const eligible = new Set(universe.discovery.map(row => row.symbol));
  const pinned = new Set(universe.pinned);
  const active = new Map(members.map(row => [row.symbol, row]));
  const ranked = [], exclusions = [];
  for (const [symbol, row] of [...new Map(windows.map(row => [row.symbol, row]))]) {
    const reasons = [];
    if (!eligible.has(symbol)) reasons.push('instrument_ineligible');
    if (!Number.isFinite(row.startMs) || !Number.isFinite(row.endMs) ||
        row.endMs > nowMs || row.endMs - row.startMs < minWindowMs) reasons.push('window_incomplete_or_too_short');
    if (row.sizeUsdt !== sizeUsdt) reasons.push('different_intended_size');
    for (const metric of Object.keys(weights)) {
      if (!unitValue(row.metrics?.[metric])) reasons.push('missing_' + metric);
    }
    if (row.metrics?.feedReliability < .95 || row.metrics?.timestampCoverage < .95) reasons.push('insufficient_feed_reliability');
    if (reasons.length) {
      exclusions.push({ symbol, reasons });
      continue;
    }
    const components = Object.fromEntries(Object.entries(weights).map(([metric, weight]) => [
      metric, { value: row.metrics[metric], weight, contribution: row.metrics[metric] * weight },
    ]));
    const score = Object.values(components).reduce((sum, component) => sum + component.contribution, 0);
    ranked.push({ symbol, score, components, startMs: row.startMs, endMs: row.endMs });
  }
  ranked.sort((a, b) => b.score - a.score || a.symbol.localeCompare(b.symbol));
  const incoming = ranked.filter(row => !active.has(row.symbol) && !pinned.has(row.symbol));
  const outgoing = ranked.filter(row => {
    const member = active.get(row.symbol);
    return member && !pinned.has(row.symbol) && Number.isFinite(member.sinceMs) &&
      nowMs - member.sinceMs >= minMembershipMs;
  }).reverse();
  // Proposals carry explicit safety requirements and do not change feed subscriptions.
  const proposals = incoming.slice(0, outgoing.length).flatMap((row, i) => {
    const old = outgoing[i];
    if (row.score - old.score < replaceThreshold) return [];
    return [{ add: row.symbol, remove: old.symbol, improvement: row.score - old.score,
      promotion: 'requires_validated_warm_feed', removal: 'drain_orders_and_positions' }];
  });
  return { mode: 'adaptive_proposals', nowMs, sizeUsdt, minWindowMs, minMembershipMs, replaceThreshold,
    weights, ranked, exclusions, proposals };
}

// Use this only with authoritative account/ledger state. Unknown state drains
// conservatively and keeps the old subscriptions alive.
export function replacementGate({ incomingWarmed, outgoingExposureKnown, openOrders, positionQuantity }) {
  if (incomingWarmed !== true) return { canReplace: false, reason: 'incoming_feed_not_warm' };
  if (outgoingExposureKnown !== true || !Number.isInteger(openOrders) || openOrders < 0 ||
      !Number.isFinite(positionQuantity)) return { canReplace: false, reason: 'outgoing_exposure_unknown' };
  if (openOrders !== 0 || positionQuantity !== 0) return { canReplace: false, reason: 'outgoing_exposure_open' };
  return { canReplace: true };
}
