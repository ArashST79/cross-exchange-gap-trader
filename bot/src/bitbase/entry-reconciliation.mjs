import { setTimeout as wait } from 'node:timers/promises';

const canceledStates = new Set(['CANCELED', 'CANCELLED', 'EXPIRED', 'REJECTED']);
const partialCancelStates = new Set(['PARTIALLY_CANCELED', 'PARTIALLY_CANCELLED']);

// Call only after receiving an order ID. This function never resubmits an entry.
export async function reconcileLimitEntry(adapter, { symbol, orderId, quantity, side, cancelAfterMs = 1000, nativeIoc = false },
  { sleep = wait, journal = async () => {}, clock = Date.now } = {}) {
  if (!Number.isSafeInteger(quantity) || quantity < 1 ||
      !Number.isFinite(cancelAfterMs) || cancelAfterMs < 0) throw Error('Invalid limit reconciliation');
  function closed(row) {
    if (row.orderId !== orderId || row.quantity !== quantity || !Number.isSafeInteger(row.filled) ||
        row.filled < 0 || row.filled > quantity)
      throw Error('Inconsistent Bitbase fill quantity');
    if (row.state === 'FILLED' && row.filled === quantity) return true;
    // A partial cancellation ends the order, but the executed contracts still need an exit.
    if (partialCancelStates.has(row.state)) return row.filled > 0 && row.filled < quantity;
    return canceledStates.has(row.state);
  }
  const terminal = row => closed(row) && (row.filled === 0 || (Number.isFinite(row.fillPrice) && row.fillPrice > 0));

  const cancelAt = clock() + cancelAfterMs;
  if (!nativeIoc) await sleep(cancelAfterMs);
  const initialUpdate = adapter.orderUpdate?.(symbol, orderId);
  if (initialUpdate && terminal(initialUpdate)) return initialUpdate;
  let cancelRequested = false;
  async function requestCancel() {
    cancelRequested = true;
    await journal({ event: 'entry_cancel_request', symbol, orderId });
    const cancellation = (async () => {
      try {
        await adapter.cancel(orderId);
        await journal({ event: 'entry_cancel_ack', symbol, orderId });
      } catch (error) {
        await journal({ event: 'entry_cancel_unconfirmed', symbol, orderId, reason: error.message });
      }
    })();
    cancellation.catch(() => {});
    // If the browser stalls on the cancel response, keep watching and reconciling.
    await Promise.race([cancellation, sleep(750)]);
  }
  // Native IOC has no timed cancel. The fallback only cancels a verified resting remainder.
  if (!nativeIoc && (!initialUpdate || !closed(initialUpdate))) await requestCancel();

  let lookup, positionLookup, historyLookup, checkedPositionVersion;
  const deadline = clock() + 45_000;
  for (let attempt = 0; attempt < 180 && clock() < deadline; attempt++) {
    const update = adapter.orderUpdate?.(symbol, orderId);
    if (update && terminal(update)) return update;
    if (update && closed(update) && update.filled > 0 && ['buy', 'sell'].includes(side) &&
        typeof adapter.positions === 'function' && checkedPositionVersion !== update.version) {
      checkedPositionVersion = update.version;
      positionLookup = Promise.resolve().then(() => adapter.positions(symbol)).then(positions => {
        const row = positions?.[0];
        if (positions?.length !== 1 || row.symbol !== symbol || row.side !== (side === 'buy' ? 'LONG' : 'SHORT') ||
            row.quantity !== update.filled || !(row.entryPrice > 0)) return {};
        return { row: { ...update, fillPrice: row.entryPrice, source: 'private_websocket_position' } };
      }, () => ({})).then(result => ({ ...result, lookup: 'position' }));
    }
    if (!lookup) {
      lookup = Promise.resolve().then(() => adapter.orderDetail(symbol, orderId))
        .then(row => ({ row, lookup: 'detail' }), error => ({ error, lookup: 'detail' }));
    }
    if (!historyLookup && attempt >= 5 && attempt % 5 === 0 && typeof adapter.orders === 'function') {
      historyLookup = Promise.resolve().then(() => adapter.orders(symbol, { history: true }))
        .then(history => ({ lookup: 'history', row: history?.rows?.find(row => row.symbol === symbol && row.orderId === orderId) }),
          error => ({ error, lookup: 'history' }));
    }
    // Keep late results until consumed, even if another request or the timer won the race.
    const result = await Promise.race([positionLookup, historyLookup, lookup, sleep(500).then(() => null)].filter(Boolean));
    if (result?.lookup === 'position') positionLookup = null;
    if (result?.lookup === 'history') historyLookup = null;
    if (result?.lookup === 'detail') lookup = null;
    if (result?.row && terminal(result.row)) return { ...result.row, source: result.row.source ?? 'order_detail' };
    if (nativeIoc && !cancelRequested && clock() >= cancelAt &&
        ['NEW', 'OPEN', 'PARTIALLY_FILLED'].includes(result?.row?.state)) await requestCancel();
    if (result) await sleep(250);
  }
  throw Error('Bitbase entry outcome unresolved');
}
