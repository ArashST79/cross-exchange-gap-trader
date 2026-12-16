import { sizeEntry, entryMarginPlan } from '../bitbase/entry-sizing.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { kharaki } from '../bitbase/kharaki.mjs';

export const sizingLeverage = 20;

export function sizeOrder(rule, price, available, venueLeverage, tierLimit) {
  if (venueLeverage !== sizingLeverage) return null;
  const size = sizeEntry({
    availableMargin: available, leverage: sizingLeverage, price,
    contractSize: rule.step, minQty: Math.max(1, Math.ceil(rule.min / rule.step - 1e-10)),
    minNotional: rule.minNotional || rule.step * price,
    maxNotional: rule.maxNotional || tierLimit, leverageMaxNotional: tierLimit,
    maxQty: rule.max > 0 && Number.isFinite(rule.max) ? rule.max / rule.step : undefined,
  });
  return size ? Number((size.quantity * rule.step).toPrecision(15)) : null;
}

function flat(state) {
  return state.positions.length === 0 && state.openOrders.length === 0;
}

export async function executeSignal({ venue, signal, rule, plan, refresh, prepared, emit, pause = delay }) {
  const { symbol, id: signalId } = signal;
  const side = signal.side === 'buy' ? 1 : 2;
  const deadline = signal.at.wallMs + 300;
  const record = (event, fields = {}) => emit({ event, symbol, signalId, side: signal.side, ...fields });
  const skip = reason => record('signal_skipped', { reason, moveBps: signal.moveBps, gapBps: plan.gapBps });
  const read = action => venue.call(action, { symbol });
  if (!prepared) return skip('account_not_ready');
  if (prepared.leverage !== sizingLeverage) return skip('leverage_20x_unverified');
  if (prepared.defaultLeverage !== sizingLeverage) return skip('saved_leverage_not_20x');
  if (prepared.step !== rule.step) return skip('contract_size_changed');
  const current = refresh();
  if (!current?.ok || Date.now() > deadline) return skip('entry_expired_or_gap_changed');
  const price = current.price;
  const quantity = sizeOrder(rule, price, prepared.available, prepared.leverage, prepared.tierLimit);
  if (!quantity) return skip('contract_outside_budget');
  const order = { symbol, side, quantity, price, deadline, budget: entryMarginPlan(prepared.available).maxUsdt * sizingLeverage, leverage: sizingLeverage };
  record('entry_candidate', { price, gapBps: current.gapBps, moveBps: signal.moveBps, referencePrice: current.reference });
  record('order_intent', { phase: 'open', price, quantity, leverage: order.leverage,
    defaultLeverage: prepared.defaultLeverage, orderKind: 'Client-side immediate cancel' });
  const sent = Date.now();
  record('order_dispatch', { phase: 'open', dispatch: sent, submittedPrice: price, submittedQuantity: quantity,
    timing: { signalToSubmitMs: sent - signal.at.wallMs }, entryRevalidation: current,
    quote: { binance: { lastTrade: current.reference }, lbank: { executablePrice: current.touch } } });
  let ack;
  try {
    ack = await venue.call('enter', order);
  } catch {
    record('ack_unknown');
  }
  if (ack?.skipped) {
    record('order_abandoned', { phase: 'open', reason: ack.skipped });
    return;
  }
  if (ack?.rejected) {
    record('order_ack', { phase: 'open', status: 'rejected', rejection: ack.rejection,
      timing: { submitToAckMs: Date.now() - sent } });
    if (!flat(await read('account'))) throw Error('Unexpected exposure after rejection');
    return;
  }
  const elapsed = Date.now() - sent;
  let cancelSentAt, lastCancelAt;
  async function cancel(orderId) {
    const at = Date.now();
    cancelSentAt ??= at;
    lastCancelAt = at;
    try {
      const request = venue.call('cancel', { symbol, orderId });
      record('cancel_dispatch', { orderId, timing: { submitToCancelMs: at - sent } });
      await request;
    } catch {
      record('cancel_unconfirmed', { orderId });
    }
  }
  let orderId = ack?.id;
  if (orderId) await cancel(orderId);
  let fill;
  for (let attempt = 0; !fill; attempt++) {
    if (attempt) await pause(attempt < 20 ? 150 : 1000);
    let rows = [];
    try {
      rows = await read('history');
    } catch {
      if (attempt % 30 === 0) record('reconciliation_read_failed', { orderId });
    }
    const matchesEntry = o => (orderId ? o.id === orderId : Number.isFinite(o.createdAt) && o.createdAt >= sent && o.createdAt <= deadline + 6000) && o.direction === 1 && o.side === side &&
      o.quantity === quantity && o.price === price;
    const matches = rows.filter(matchesEntry);
    // A successful cancel response may precede order registration and leave it open.
    const retryDue = lastCancelAt === undefined || Date.now() - lastCancelAt >= 300;
    if (!matches.length && retryDue) {
      let open = [];
      try {
        open = (await read('openDetails')).filter(matchesEntry);
      } catch {
        if (attempt % 30 === 0) record('open_order_read_failed', { orderId });
      }
      if (open.length > 1) throw Error('Ambiguous open entries');
      if (open.length === 1 && Number.isSafeInteger(open[0].id)) {
        orderId = open[0].id;
        await cancel(orderId);
      }
    }
    if (new Set(matches.map(row => row.id)).size > 1) throw Error('Ambiguous entry history');
    if (!matches.length) continue;
    const row = matches[0];
    if (!Number.isSafeInteger(row.id) ||
        !Number.isFinite(row.filled) || row.filled < 0 || row.filled > quantity) throw Error('Unexpected entry details');
    if (row.canceled || row.status === 4 || row.status === 3) {
      fill = row;
      break;
    }
    orderId = row.id;
    if (retryDue) await cancel(orderId);
  }
  record('entry_terminal_observed', { orderId: fill.id, filled: fill.filled,
    timing: { submitToTerminalObservedMs: Date.now() - sent,
      cancelToTerminalObservedMs: cancelSentAt === undefined ? undefined : Date.now() - cancelSentAt } });
  record('order_ack', { phase: 'open', orderId: fill.id, status: 'accepted',
    timing: ack ? { submitToAckMs: elapsed } : undefined });
  if (!fill.filled) {
    if (!flat(await read('account'))) throw Error('Unfilled entry has unresolved exposure');
    record('order_unfilled_confirmed');
    return;
  }
  record('order_fill', { phase: 'open', orderId: fill.id, quantity: fill.filled, price: fill.average });
  const { minMs, maxMs } = kharaki.exitPolicy;
  const unexpectedSettings = fill.margin !== 1 || fill.leverage !== sizingLeverage;
  const hold = unexpectedSettings ? 0 : Math.round(minMs + Math.random() * (maxMs - minMs));
  record('exit_plan', { maxHoldMs: hold, plannedHoldMs: hold });
  await pause(hold);
  const state = await read('account');
  if (flat(state)) {
    record('flat_verified', { reason: 'already_flat' });
    if (unexpectedSettings) throw Error('Unexpected entry settings; already flat');
    return;
  }
  const position = state.positions[0];
  if (state.openOrders.length || state.positions.length !== 1 || position.symbol !== symbol ||
      position.quantity !== fill.filled || position.side !== side || position.leverage !== fill.leverage || position.margin !== fill.margin) {
    throw Error('Position differs from verified entry fill');
  }
  record('exit_dispatch', { phase: 'close', reason: 'timed_market_close' });
  let close;
  const closeStart = performance.now();
  try {
    close = await venue.call('close', { symbol, side, quantity: fill.filled, leverage: position.leverage, margin: position.margin });
    record('close_response', { orderId: close?.id, rejected: Boolean(close?.rejected),
      rejection: close?.rejection, durationMs: performance.now() - closeStart });
  } catch {
    record('close_ack_unknown');
  }
  for (let attempt = 0; attempt < 12; attempt++) {
    await pause(200);
    if (!flat(await read('account'))) continue;
    const exit = (await read('history')).find(o => o.direction === 2 && o.side === 3 - side &&
      Number.isFinite(o.createdAt) && o.createdAt >= sent && o.filled === fill.filled && (!close?.id || o.id === close.id));
    if (exit) record('order_fill', { phase: 'close', price: exit.average, quantity: exit.filled, orderId: exit.id });
    record('flat_verified', { reason: unexpectedSettings ? 'unexpected_entry_settings' : 'timed_market_close' });
    if (unexpectedSettings) throw Error('Unexpected entry settings; position closed and flat verified');
    return;
  }
  throw Error('Market close did not verify flat');
}
