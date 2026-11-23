import { randomInt } from 'node:crypto';
import { readFile } from 'node:fs/promises';

export const majorEntryCycleFile = 'major-entry-cycle.json';
export const ordersPerMajor = 10;
const minDelayMs = 2 * 60_000;
const maxDelayMs = 4 * 60_000;
const whole = value => Number.isSafeInteger(value) && value >= 0;
export const validMajorSettings = (threshold, leverage) => whole(threshold) && threshold > 0 &&
  Number.isInteger(leverage) && leverage >= 10 && leverage <= 50;

export async function readMajorEntryCycle(path) {
  let state;
  try { state = JSON.parse(await readFile(path, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const threshold = state?.ordersPerMajor ?? 4;
  if (!validMajorSettings(threshold, state?.majorLeverage ?? 20) ||
      !whole(state?.count) || !whole(state.extraOrders ?? 0) ||
      !Number.isSafeInteger(threshold + (state.extraOrders ?? 0)) ||
      state.count >= threshold + (state.extraOrders ?? 0) ||
      !Array.isArray(state.pending) || state.pending.some(slot =>
        !Number.isSafeInteger(slot?.after) || !Number.isSafeInteger(slot?.at) ||
        !whole(slot.ordersRemaining ?? 0) ||
        slot.at - slot.after < minDelayMs || slot.at - slot.after > maxDelayMs)) {
    throw new Error('invalid major-entry cycle state');
  }
  return state;
}

export function setMajorSettings(state, threshold, leverage, now = Date.now(), draw = randomInt) {
  if (!validMajorSettings(threshold, leverage)) throw Error('Invalid major entry settings');
  const next = { ...state, ordersPerMajor: threshold, majorLeverage: leverage };
  if (next.count < threshold + (next.extraOrders ?? 0)) return next;
  const { extraOrders, ...base } = next;
  return { ...base, count: 0, pending: [...next.pending, { after: now, at: now + draw(minDelayMs, maxDelayMs + 1) }] };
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
      ? { after, at: after + draw(minDelayMs, maxDelayMs + 1) }
      : { ...slot, ordersRemaining: slot.ordersRemaining - 1 };
    return { ...state, pending: [updated, ...rest] };
  }
  const count = state.count + 1;
  if (count < (state.ordersPerMajor ?? ordersPerMajor) + (state.extraOrders ?? 0)) return { ...state, count };
  const at = after + draw(minDelayMs, maxDelayMs + 1);
  const { extraOrders, ...base } = state;
  return { ...base, count: 0, pending: [...state.pending, { after, at }] };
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
