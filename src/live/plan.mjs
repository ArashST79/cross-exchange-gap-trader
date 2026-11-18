// Frozen planning envelope for the first supervised LBank live micro-test.
// These are planning parameters, not permission to trade. Execution requires a
// separate authorization file that the single gate validates.

export const PLAN = Object.freeze({
  schema: 'lbank-live-plan/v1',
  symbol: 'BTCUSDT',
  baseAsset: 'BTC',
  maxTotalNotionalUsdt: 1000,
  maxOrderNotionalUsdt: 10,
  maxBaseQuantity: 0.0001,
  leveragePolicy: 'accept_current',
  leverage: null,
  marginMode: null,
  slippageBps: 10,
  holdMsMin: 3000,
  holdMsMax: 5000,
  maxSpreadBps: 15,
  minGapBps: 30,
  moveThresholdBps: 150,
  moveWindowMs: 100,
  quoteMaxReceiptAgeMs: 500,
  quoteMaxExchangeAgeMs: 750,
  stopBehavior: 'block_new_entries_manage_known_exposure',
  unattended: false,
});

const positive = value => Number.isFinite(value) && value > 0;

export function validatePlan(plan = PLAN) {
  const reasons = [];
  if (plan.schema !== 'lbank-live-plan/v1') reasons.push('plan_schema_invalid');
  if (plan.symbol !== 'BTCUSDT') reasons.push('plan_symbol_must_be_btcusdt');
  if (plan.baseAsset !== 'BTC') reasons.push('plan_base_asset_must_be_btc');
  if (!(plan.maxTotalNotionalUsdt > 0 && plan.maxTotalNotionalUsdt <= 1000)) reasons.push('plan_total_notional_above_1000');
  if (!(plan.maxOrderNotionalUsdt > 0 && plan.maxOrderNotionalUsdt <= 10)) reasons.push('plan_order_notional_above_10');
  if (!(plan.maxBaseQuantity > 0 && plan.maxBaseQuantity <= 0.0001)) reasons.push('plan_base_quantity_above_0_0001');
  if (plan.leveragePolicy === 'accept_current') {
    // Per-instrument leverage/margin is accepted as-is; no target equality check.
  } else {
    if (plan.leverage !== 1) reasons.push('plan_leverage_must_be_1');
    if (plan.marginMode !== 'isolated') reasons.push('plan_margin_mode_must_be_isolated');
  }
  if (!(Number.isFinite(plan.slippageBps) && plan.slippageBps >= 0 && plan.slippageBps < 30)) reasons.push('plan_slippage_invalid');
  if (!(Number.isInteger(plan.holdMsMin) && Number.isInteger(plan.holdMsMax) &&
      plan.holdMsMin > 0 && plan.holdMsMax >= plan.holdMsMin && plan.holdMsMax <= 120000)) {
    reasons.push('plan_hold_invalid');
  }
  if (plan.maxSpreadBps !== 15) reasons.push('plan_spread_gate_changed');
  if (plan.minGapBps !== 30) reasons.push('plan_gap_gate_changed');
  if (plan.moveThresholdBps !== 150 || plan.moveWindowMs !== 100) reasons.push('plan_move_gate_changed');
  if (!(positive(plan.maxBaseQuantity) && positive(plan.maxOrderNotionalUsdt))) reasons.push('plan_size_invalid');
  if (plan.unattended !== false) reasons.push('plan_must_be_supervised');
  return { ok: reasons.length === 0, reasons };
}

// Approximate notional for the micro plan at a reference price.
export function microNotionalUsdt(price, plan = PLAN) {
  return Number.isFinite(price) && price > 0 ? plan.maxBaseQuantity * price : null;
}
