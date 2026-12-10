const maxUpdates = 500;

export function createOrderUpdates() {
  const rows = new Map();
  const listeners = new Map();
  function receive(event) {
    let message;
    try { message = JSON.parse(event.response.payloadData); } catch { return; }
    if (message.topic !== 'order' || typeof message.event !== 'string' ||
        !(message.event === 'order' || message.event.startsWith('order@'))) return;
    const updates = Array.isArray(message.data) ? message.data : [message.data];
    let accepted = 0;
    for (const raw of updates) {
      if (!raw || typeof raw.orderId !== 'string' || !/^\d+$/.test(raw.orderId) ||
          !/^[a-z0-9]+_usdt$/.test(raw.symbol) || typeof raw.state !== 'string') continue;
      const quantity = Number(raw.origQty), filled = Number(raw.executedQty), version = Number(raw.version);
      if (!Number.isSafeInteger(quantity) || !Number.isSafeInteger(filled) || quantity < 1 ||
          filled < 0 || filled > quantity || !Number.isSafeInteger(version)) continue;
      const key = raw.symbol + '/' + raw.orderId;
      const previous = rows.get(key);
      if (previous && (version <= previous.version || filled < previous.filled)) continue;
      const row = {
        orderId: raw.orderId, state: raw.state, quantity, filled, version, fillPrice: Number(raw.avgPrice) || null,
        createdAt: Number(raw.createdTime) || null, updatedAt: Number(raw.updatedTime) || null,
        source: 'private_websocket',
      };
      rows.delete(key);
      rows.set(key, row);
      accepted++;
      if (rows.size > maxUpdates) rows.delete(rows.keys().next().value);
      for (const accept of listeners.get(key) ?? []) accept(row);
    }
    return accepted;
  }
  function waitForNew(symbol, orderId, version, signal) {
    if (signal.aborted) return Promise.resolve(null);
    const key = symbol + '/' + orderId;
    const existing = rows.get(key);
    if (existing && existing.version > (version ?? -Infinity)) return Promise.resolve(existing);
    return new Promise(resolve => {
      const callbacks = listeners.get(key) ?? new Set();
      listeners.set(key, callbacks);
      const finish = row => {
        callbacks.delete(accept);
        if (!callbacks.size) listeners.delete(key);
        signal.removeEventListener('abort', abort);
        resolve(row);
      };
      const accept = row => { if (row.version > (version ?? -Infinity)) finish(row); };
      const abort = () => finish(null);
      callbacks.add(accept);
      signal.addEventListener('abort', abort, { once: true });
    });
  }
  return { receive, waitForNew, get: (symbol, orderId) => rows.get(symbol + '/' + orderId) ?? null };
}
