// Startup reconciliation. No submission is ever replayed.
import { deriveOrders, readJournal, TERMINAL, unresolvedOrders, unsentOrders } from './journal.mjs';

export async function recoverLiveState({ journalPath, journal, broker, symbol, now = Date.now() }) {
  const { events, truncatedTail, missing } = await readJournal(journalPath);
  const orders = deriveOrders(events);
  const unsent = unsentOrders(orders);
  for (const order of unsent) {
    // The intent was durable but no send attempt was recorded, so it was never sent.
    await journal.append({ event: 'order_abandoned', clientOrderId: order.clientOrderId,
      reason: 'intent_without_send_attempt', at: now() });
  }
  const recovered = [];
  const unknown = [];
  for (const order of unresolvedOrders(orders)) {
    if (unsent.includes(order)) continue;
    let result;
    try {
      result = await broker.resolveExisting({ orderId: order.orderId, clientOrderId: order.clientOrderId,
        symbol: order.symbol, side: order.side, quantity: order.requestedQuantity,
        reduceOnly: order.reduceOnly });
    } catch (error) {
      result = { state: 'unknown', reason: 'recovery_adapter_error' };
    }
    await journal.append({ event: 'order_recovery', clientOrderId: order.clientOrderId,
      orderId: order.orderId, state: result.state, reason: result.reason ?? null,
      remainingOpen: result.remainingOpen ?? null, fills: result.fills?.length ?? 0,
      positionKnown: result.positionKnown ?? null, flat: result.flat ?? null,
      positionSide: result.positionSide ?? null, positionQuantity: result.positionQuantity ?? null, at: now() });
    if (TERMINAL.has(result.state)) recovered.push({ clientOrderId: order.clientOrderId, state: result.state });
    else unknown.push({ clientOrderId: order.clientOrderId, orderId: order.orderId,
      state: result.state, reason: result.reason ?? 'unresolved' });
  }
  // Reconcile the bot's own orders without gating startup on unrelated exposure.
  const blocked = unknown.length > 0;
  try {
    const account = await broker.account(symbol);
    if (!account) throw Error('Missing account');
    return { checked: true, truncatedTail, missing, recovered, unknown,
      account, openOrderCount: account.openOrderCount,
      entriesAllowed: !blocked, blocked, reason: blocked ? 'unknown_order_state' : null };
  } catch {
    return { checked: true, truncatedTail, missing, recovered, unknown,
      account: null, openOrderCount: null, blocked: true, entriesAllowed: false,
      reason: 'account_verification_unavailable' };
  }
}
