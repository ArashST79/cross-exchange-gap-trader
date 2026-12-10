import { setTimeout as wait } from 'node:timers/promises';

const canceledStates = new Set(['CANCELED', 'CANCELLED', 'EXPIRED', 'REJECTED']);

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
    if (row.state === 'PARTIALLY_CANCELED' || row.state === 'PARTIALLY_CANCELLED')
      return row.filled > 0 && row.filled < quantity;
    return canceledStates.has(row.state);
  }
  const terminal = row => closed(row) && (row.filled === 0 || row.fillPrice > 0);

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
        await adapter.cancel(orderId, symbol);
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
  async function raceWithPrivateUpdate(promises, version) {
    if (!adapter.waitForOrderUpdate) return Promise.race(promises);
    const controller = new AbortController();
    const update = adapter.waitForOrderUpdate(symbol, orderId, version, controller.signal)
      .then(row => row ? { row } : null);
    try { return await Promise.race([...promises, update]); }
    finally { controller.abort(); }
  }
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
      }, () => ({}));
    }
    if (!lookup) {
      const pending = Promise.resolve().then(() => adapter.orderDetail(symbol, orderId))
        .then(row => ({ row }), error => ({ error }));
      lookup = pending;
      pending.then(() => { if (lookup === pending) lookup = null; });
    }
    if (!historyLookup && attempt >= 5 && attempt % 5 === 0 && typeof adapter.orders === 'function') {
      const pending = Promise.resolve().then(() => adapter.orders(symbol, { history: true }))
        .then(history => ({ row: history?.rows?.find(row => row.symbol === symbol && row.orderId === orderId) }),
          error => ({ error }));
      historyLookup = pending;
      pending.then(() => { if (historyLookup === pending) historyLookup = null; });
    }
    const result = await raceWithPrivateUpdate([lookup, ...(positionLookup ? [positionLookup] : []),
      ...(historyLookup ? [historyLookup] : []), sleep(500).then(() => null)], update?.version);
    if (result?.row && terminal(result.row)) return { ...result.row, source: result.row.source ?? 'order_detail' };
    if (nativeIoc && !cancelRequested && clock() >= cancelAt &&
        ['NEW', 'OPEN', 'PARTIALLY_FILLED'].includes(result?.row?.state)) await requestCancel();
    if (positionLookup && result && !result.row && !result.error) positionLookup = null;
    if (result) {
      const next = await raceWithPrivateUpdate([sleep(250).then(() => null)], result.row?.version ?? update?.version);
      if (next?.row && terminal(next.row)) return { ...next.row, source: next.row.source ?? 'private_websocket' };
    }
  }
  throw Error('Bitbase entry outcome unresolved');
}
