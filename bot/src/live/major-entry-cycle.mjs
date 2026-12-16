import { randomInt } from 'node:crypto';
import { readFile } from 'node:fs/promises';

export const majorEntryCycleFile = 'major-entry-cycle.json';
export const ordersPerMajor = 10;
const minDelayMs = 2 * 60_000;
const maxDelayMs = 4 * 60_000;
const feeMultiplier = 3;
export const entryCooldownMultiplier = state => state?.feeMode ? feeMultiplier : 1;

function queueSlot(state, after, draw) {
  const scale = entryCooldownMultiplier(state);
  return { after, at: after + draw(minDelayMs * scale, maxDelayMs * scale + 1) };
}

// A queued slot keeps its deadline across mode changes and restarts.
function validSlotDelay(ms) {
  return (ms >= minDelayMs && ms <= maxDelayMs) ||
    (ms >= minDelayMs * feeMultiplier && ms <= maxDelayMs * feeMultiplier);
}

const hourMs = 60 * 60_000;
const whole = value => Number.isSafeInteger(value) && value >= 0;
export const validMajorCount = threshold => whole(threshold) && threshold > 0;

export async function readMajorEntryCycle(path) {
  let state;
  try { state = JSON.parse(await readFile(path, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const threshold = state?.ordersPerMajor ?? 4;
  if (!validMajorCount(threshold) ||
      (state?.feeMode != null && !(validMajorCount(state.feeMode.standardOrders) &&
        Number.isFinite(state.feeMode.target) && state.feeMode.target > 0 &&
        typeof state.feeMode.largeSizing === 'boolean' &&
        (state.feeMode.hour == null || (whole(state.feeMode.hour.start) && whole(state.feeMode.hour.sent))))) ||
      !whole(state?.count) || !whole(state.extraOrders ?? 0) ||
      !Number.isSafeInteger(threshold + (state.extraOrders ?? 0)) ||
      state.count >= threshold + (state.extraOrders ?? 0) ||
      !Array.isArray(state.pending) || state.pending.some(slot =>
        !Number.isSafeInteger(slot?.after) || !Number.isSafeInteger(slot?.at) ||
        !whole(slot.ordersRemaining ?? 0) ||
        !validSlotDelay(slot.at - slot.after))) {
    throw new Error('invalid major-entry cycle state');
  }
  // Previously a saved leverage value marked an operator-configured order count.
  if (state.majorLeverage != null) {
    state.customOrderCount = true;
    delete state.majorLeverage;
  }
  return state;
}

function applyThreshold(state, threshold, now = Date.now(), draw = randomInt) {
  if (!validMajorCount(threshold)) throw Error('Invalid major entry order count');
  const next = { ...state, ordersPerMajor: threshold };
  if (next.count < threshold + (next.extraOrders ?? 0)) return next;
  const { extraOrders, ...base } = next;
  return { ...base, count: 0, pending: [...next.pending, queueSlot(next, now, draw)] };
}

export function setMajorOrderCount(state, threshold, now, draw) {
  if (!validMajorCount(threshold)) throw Error('Invalid major entry order count');
  const next = { ...state, customOrderCount: true };
  if (state.feeMode) return { ...next, feeMode: { ...state.feeMode, standardOrders: threshold } };
  return applyThreshold(next, threshold, now, draw);
}

export function enableFeeMode(state, target, largeSizing = false) {
  if (state.feeMode) return state;
  if (!Number.isFinite(target) || target <= 0) throw Error('A current flat balance is required');
  const feeMode = { target, largeSizing, standardOrders: state.ordersPerMajor ?? ordersPerMajor };
  return applyThreshold({ ...state, feeMode }, 4);
}

export function disableFeeMode(state) {
  if (!state?.feeMode) return state;
  const { feeMode, ...normal } = state;
  return applyThreshold(normal, feeMode.standardOrders);
}

function currentFeeHour(hour, now) {
  if (!hour) return { start: now, sent: 0 };
  const periods = Math.floor((now - hour.start) / hourMs);
  return periods > 0 ? { start: hour.start + periods * hourMs, sent: 0 } : hour;
}

export function hourlyMajorDue(state, balance, now = Date.now()) {
  const fee = state?.feeMode;
  if (!fee?.hour || !(balance > fee.target)) return false;
  const hour = currentFeeHour(fee.hour, now);
  // Leave time for an open position or cooldown to clear before the hour ends.
  return hour.sent < 2 && now >= hour.start + (hour.sent === 0 ? 15 : 45) * 60_000;
}

export function countMajorSend(state, sentAt) {
  const fee = state?.feeMode;
  if (!fee?.hour || !whole(sentAt) || sentAt < fee.hour.start) return state;
  const hour = currentFeeHour(fee.hour, sentAt);
  return { ...state, feeMode: { ...fee, hour: { ...hour, sent: hour.sent + 1 } } };
}

export function updateFeeBalance(state, balance, now = Date.now()) {
  if (!state?.feeMode || !Number.isFinite(balance) || balance <= 0) return state;
  // Compare at the wallet's eight-decimal USDT precision, including either boundary.
  const target = state.feeMode.target;
  const threshold = balance >= Number((target * 1.10).toFixed(8)) ? 2 :
    balance <= Number((target * 0.90).toFixed(8)) ? 8 : 4;
  const next = threshold === state.ordersPerMajor ? state :
    applyThreshold(state, threshold, now);
  const hour = balance > target ? currentFeeHour(next.feeMode.hour, now) : null;
  return hour === (next.feeMode.hour ?? null) ? next :
    { ...next, feeMode: { ...next.feeMode, hour } };
}

export function prepareMajorEntryCycle(previous, threshold = ordersPerMajor) {
  return previous?.ordersPerMajor === threshold ? previous
    : { ordersPerMajor: threshold, count: 0, pending: [] };
}

export function countGapOrder(state, row, draw = randomInt) {
  if (row.event !== 'order_ack' || row.phase !== 'open' || row.random !== false ||
      row.status !== 'accepted' || !row.orderId) return state;
  const after = Math.trunc(row.ackAt.wallMs);
  const [slot, ...rest] = state.pending;
  if (slot?.ordersRemaining > 0) {
    const updated = slot.ordersRemaining === 1
      ? queueSlot(state, after, draw)
      : { ...slot, ordersRemaining: slot.ordersRemaining - 1 };
    return { ...state, pending: [updated, ...rest] };
  }
  const count = state.count + 1;
  if (count < (state.ordersPerMajor ?? ordersPerMajor) + (state.extraOrders ?? 0)) return { ...state, count };
  const { extraOrders, ...base } = state;
  return { ...base, count: 0, pending: [...state.pending, queueSlot(state, after, draw)] };
}

export function deferMajorEntry(state) {
  const [slot, ...rest] = state.pending;
  return slot
    ? { ...state, pending: [{ ...slot, ordersRemaining: (slot.ordersRemaining ?? 0) + 1 }, ...rest] }
    : { ...state, extraOrders: (state.extraOrders ?? 0) + 1 };
}

export async function verifyMajorEntryExposure(strategy, symbol) {
  if (strategy.exposureState === 'ready') return true;
  const account = await strategy.accountAfterFailure(symbol);
  if (account?.flat !== true || account.openOrderCount !== 0) return false;
  strategy.markExposureReady('major_entry_account_verified');
  return true;
}
