// The single live authorization gate.
//
// Nothing in this package may submit, cancel, or change leverage without an
// authorization object produced by authorizeLive(). The broker re-checks the
// same object on every mutation as defense in depth.
import { readFile } from 'node:fs/promises';
import { PLAN, validatePlan } from './plan.mjs';

export const AUTH_SCHEMA = 'lbank-live-authorization/v1';
const MAX_AUTH_WINDOW_MS = 72 * 60 * 60 * 1000;
const iso = value => {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : null;
};

export class GateError extends Error {
  constructor(code, detail = null) {
    super(code);
    this.name = 'GateError';
    this.code = code;
    this.detail = detail;
    // Gate errors are local pre-send refusals unless a caller overrides this.
    this.definitive = true;
  }
}

export async function loadAuthorization(file) {
  if (!file) throw new GateError('authorization_path_required');
  let raw;
  try { raw = await readFile(file, 'utf8'); }
  catch (error) {
    throw new GateError(error?.code === 'ENOENT' ? 'authorization_missing' : 'authorization_unreadable');
  }
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch { throw new GateError('authorization_invalid_json'); }
  return parsed;
}

export function authorizeLive(auth, { plan = PLAN, now = Date.now() } = {}) {
  const reasons = [];
  const fail = reason => reasons.push(reason);
  if (!auth || typeof auth !== 'object') throw new GateError('authorization_invalid');

  const planCheck = validatePlan(plan);
  if (!planCheck.ok) return { approved: false, reasons: planCheck.reasons };

  if (auth.schema !== AUTH_SCHEMA) fail('authorization_schema_invalid');
  if (typeof auth.approvalId !== 'string' || !/^[A-Za-z0-9._-]{6,80}$/.test(auth.approvalId)) fail('authorization_id_invalid');
  if (typeof auth.operator !== 'string' || !auth.operator.trim() || auth.operator.length > 80) fail('authorization_operator_invalid');
  if (auth.liveEnabled !== true) fail('authorization_live_disabled');
  if (auth.unattended !== false) fail('authorization_must_be_supervised');
  if (auth.singleRun !== true) fail('authorization_must_be_single_run');

  const approvedAt = iso(auth.approvedAt);
  const expiresAt = iso(auth.expiresAt);
  if (approvedAt === null) fail('authorization_approved_at_invalid');
  if (expiresAt === null) fail('authorization_expires_at_invalid');
  if (approvedAt !== null && expiresAt !== null) {
    if (expiresAt <= now) fail('authorization_expired');
    if (approvedAt > now + 5 * 60 * 1000) fail('authorization_not_yet_valid');
    if (expiresAt - approvedAt > MAX_AUTH_WINDOW_MS) fail('authorization_window_too_long');
    if (expiresAt <= approvedAt) fail('authorization_window_invalid');
  }

  const scope = auth.scope ?? {};
  if (scope.symbol !== plan.symbol) fail('authorization_symbol_mismatch');
  if (!(Number.isFinite(scope.maxOrderNotionalUsdt) && scope.maxOrderNotionalUsdt > 0 &&
      scope.maxOrderNotionalUsdt <= plan.maxOrderNotionalUsdt)) fail('authorization_order_notional_above_limit');
  if (!(Number.isFinite(scope.maxBaseQuantity) && scope.maxBaseQuantity > 0 &&
      scope.maxBaseQuantity <= plan.maxBaseQuantity)) fail('authorization_base_quantity_above_limit');
  if (!(Number.isFinite(scope.maxTotalNotionalUsdt) && scope.maxTotalNotionalUsdt > 0 &&
      scope.maxTotalNotionalUsdt <= plan.maxTotalNotionalUsdt)) fail('authorization_total_notional_above_limit');
  const leveragePolicy = scope.leveragePolicy ?? plan.leveragePolicy ?? 'fixed';
  if (leveragePolicy === 'accept_current') {
    // Per-instrument leverage and margin are accepted as observed; no target.
  } else if (leveragePolicy === 'fixed') {
    if (scope.leverage !== plan.leverage) fail('authorization_leverage_mismatch');
    if (scope.marginMode !== plan.marginMode) fail('authorization_margin_mode_mismatch');
  } else {
    fail('authorization_leverage_policy_invalid');
  }

  const grants = auth.grants ?? {};
  if (grants.submitOrders !== true) fail('authorization_submit_not_granted');
  if (grants.cancelOrders !== true) fail('authorization_cancel_not_granted');
  if (grants.transferFunds === true) fail('authorization_transfer_must_not_be_granted');
  if (grants.setLeverage === true && auth.allowLeverageChange !== true) fail('authorization_leverage_change_requires_explicit_flag');

  const execution = auth.execution ?? {};
  if (!(Number.isFinite(execution.slippageBps) && execution.slippageBps >= 0 && execution.slippageBps < 30)) {
    fail('authorization_slippage_invalid');
  }
  if (execution.timeInForceVerified !== undefined && typeof execution.timeInForceVerified !== 'boolean') fail('authorization_ioc_flag_invalid');
  // Execution-semantic overrides are not permitted. Capability verification is
  // a probe fact, not an operator switch.
  if (execution.acceptEmulatedIoc === true) fail('authorization_emulated_ioc_override_not_permitted');
  if (execution.acceptUnverifiedCapabilities === true) fail('authorization_unverified_capability_override_not_permitted');

  const strategy = auth.strategy ?? {};
  if (strategy.moveThresholdBps !== 150 || strategy.moveWindowMs !== 100) fail('authorization_move_gate_mismatch');
  if (strategy.minGapBps !== 30) fail('authorization_gap_gate_mismatch');
  if (strategy.maxSpreadBps !== 15) fail('authorization_spread_gate_mismatch');

  const exit = auth.exit ?? {};
  if (exit.mode !== 'timed') fail('authorization_exit_mode_invalid');
  const holdMin = exit.holdMsMin ?? exit.holdMs;
  const holdMax = exit.holdMsMax ?? exit.holdMs;
  if (!(Number.isInteger(holdMin) && Number.isInteger(holdMax) &&
      holdMin > 0 && holdMax >= holdMin && holdMax <= 120000)) {
    fail('authorization_exit_hold_invalid');
  }

  if (reasons.length) return { approved: false, reasons };
  return {
    approved: true,
    approvalId: auth.approvalId,
    operator: auth.operator.trim(),
    approvedAt,
    expiresAt,
    scope: Object.freeze({
      symbol: plan.symbol,
      maxOrderNotionalUsdt: scope.maxOrderNotionalUsdt,
      maxBaseQuantity: scope.maxBaseQuantity,
      maxTotalNotionalUsdt: scope.maxTotalNotionalUsdt,
      leveragePolicy,
      leverage: leveragePolicy === 'accept_current' ? null : scope.leverage,
      marginMode: leveragePolicy === 'accept_current' ? null : scope.marginMode,
    }),
    grants: Object.freeze({ submitOrders: true, cancelOrders: true,
      setLeverage: grants.setLeverage === true, transferFunds: false }),
    execution: Object.freeze({
      slippageBps: execution.slippageBps,
      timeInForceVerified: execution.timeInForceVerified === true,
    }),
    exit: Object.freeze({ mode: 'timed', holdMsMin: holdMin, holdMsMax: holdMax }),
  };
}

export async function gateFromFile({ file, plan = PLAN, now = Date.now() } = {}) {
  const auth = await loadAuthorization(file);
  return authorizeLive(auth, { plan, now });
}
