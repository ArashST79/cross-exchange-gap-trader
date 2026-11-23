const maxUpdates = 500;

export function createOrderUpdates() {
  const rows = new Map();
  function receive(event) {
    let message;
    try { message = JSON.parse(event.response.payloadData); } catch { return; }
    if (message.topic !== 'order' || typeof message.event !== 'string' ||
        !(message.event === 'order' || message.event.startsWith('order@'))) return;
    const updates = Array.isArray(message.data) ? message.data : [message.data];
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
      if (rows.size > maxUpdates) rows.delete(rows.keys().next().value);
    }
  }
  return { receive, get: (symbol, orderId) => rows.get(symbol + '/' + orderId) ?? null };
}
