// Durable append-only client-order journal.
// Order actions are fsynced. Entry dispatch can overlap the flush with the network request.
import { open, readFile, truncate } from 'node:fs/promises';

export const STATES = Object.freeze({
  INTENT: 'intent',
  SENT: 'sent',
  ACKNOWLEDGED: 'acknowledged',
  PARTIALLY_FILLED: 'partially_filled',
  CANCEL_REQUESTED: 'cancel_requested',
  CANCELED: 'canceled',
  FILLED: 'filled',
  REJECTED: 'rejected',
  UNKNOWN: 'unknown',
});

export const TERMINAL = new Set([STATES.CANCELED, STATES.FILLED, STATES.REJECTED]);
const EPS = 1e-12;

export class DurableJournal {
  constructor(path) {
    this.path = path;
    this.handle = null;
    this.seq = 0;
    this.chain = Promise.resolve();
    this.closed = false;
  }

  async open() {
    const existing = await readFile(this.path, 'utf8').catch(() => '');
    // Drop an incomplete final record left by a crash before appending.
    if (existing && !existing.endsWith('\n')) {
      await truncate(this.path, existing.lastIndexOf('\n') + 1);
    }
    this.handle = await open(this.path, 'a');
    const lines = existing.split('\n').filter(Boolean);
    for (let index = lines.length - 1; index >= 0; index--) {
      try { this.seq = Number(JSON.parse(lines[index]).seq ?? index + 1); break; }
      catch { /* a torn final line is ignored; the next append starts a new line */ }
    }
    return this;
  }

  append(row, { sync = true } = {}) {
    if (!this.handle) return Promise.reject(new Error('journal_not_open'));
    const write = async () => {
      if (this.closed) throw new Error('journal_closed');
      const record = { seq: ++this.seq, at: Date.now(), ...row };
      await this.handle.writeFile(JSON.stringify(record) + '\n');
      if (sync) await this.handle.sync();
      return record;
    };
    // Serialize appends so sequence order matches disk order.
    this.chain = this.chain.then(write, write);
    return this.chain;
  }

  appendBeforeSend(row) {
    // The caller must observe both promises. A failed write prevents sending.
    // Queue the flush immediately so later records and close() wait for it.
    const written = this.append(row, { sync: false });
    const flushed = written.then(() => this.handle.sync());
    this.chain = flushed;
    return { written, flushed };
  }

  async close() {
    this.closed = true;
    await this.chain.catch(() => {});
    await this.handle?.close().catch(() => {});
    this.handle = null;
  }
}

export async function readJournal(path) {
  let text;
  try { text = await readFile(path, 'utf8'); }
  catch (error) { if (error?.code === 'ENOENT') return { events: [], truncatedTail: false, missing: true }; throw error; }
  const lines = text.split('\n');
  const truncatedTail = lines.at(-1) !== '';
  const events = [];
  let invalidLines = 0;
  for (const line of lines) {
    if (!line) continue;
    try { events.push(JSON.parse(line)); }
    catch { invalidLines++; }
  }
  return { events, truncatedTail: truncatedTail || invalidLines > 0, invalidLines, missing: false };
}

export function deriveOrders(events) {
  const orders = new Map();
  const get = id => {
    if (!orders.has(id)) orders.set(id, emptyOrder(id));
    return orders.get(id);
  };
  for (const event of events) {
    if (!event?.clientOrderId || typeof event.event !== 'string') continue;
    if (!event.event.startsWith('order_') && !event.event.startsWith('exit_')) continue;
    const order = get(event.clientOrderId);
    if (event.orderId) order.orderId = event.orderId;
    switch (event.event) {
      case 'order_intent':
        order.phase = event.phase ?? null;
        order.symbol = event.symbol ?? order.symbol;
        order.side = event.side ?? order.side;
        order.reduceOnly = event.reduceOnly === true;
        order.price = Number(event.price ?? order.price);
        order.requestedQuantity = Number(event.quantity ?? order.requestedQuantity);
        // A power loss can preserve this intent but lose its buffered send record.
        order.state = event.sendMayPrecedeFlush === true ? STATES.UNKNOWN : STATES.INTENT;
        order.createdAt = event.at ?? order.createdAt;
        break;
      case 'order_send_attempt':
        order.state = STATES.SENT;
        order.sentAt = event.at ?? order.sentAt;
        break;
      case 'order_send_returned':
        order.sendReturned = event.ok === true;
        if (event.ok !== true && order.state === STATES.SENT) order.state = STATES.UNKNOWN;
        break;
      case 'order_ack':
        if (event.status === 'accepted') order.state = STATES.ACKNOWLEDGED;
        else if (event.status === 'rejected') order.state = STATES.REJECTED;
        else if (!TERMINAL.has(order.state)) order.state = STATES.UNKNOWN;
        order.ackedAt = event.at ?? order.ackedAt;
        break;
      case 'order_fill':
        if (!event.fillId || order.fillIds.has(event.fillId)) break;
        order.fillIds.add(event.fillId);
        order.fills.push({ fillId: event.fillId, price: Number(event.price), quantity: Number(event.quantity) });
        order.filledQuantity = Number((order.filledQuantity + Number(event.quantity ?? 0)).toPrecision(15));
        if (!TERMINAL.has(order.state)) {
          order.state = order.filledQuantity >= order.requestedQuantity - EPS
            ? STATES.FILLED : STATES.PARTIALLY_FILLED;
        }
        break;
      case 'order_partial':
        if (Number.isFinite(event.filledQuantity)) order.filledQuantity = Number(event.filledQuantity);
        if (!TERMINAL.has(order.state)) order.state = STATES.PARTIALLY_FILLED;
        break;
      case 'order_cancel_request':
        if (!TERMINAL.has(order.state)) order.state = STATES.CANCEL_REQUESTED;
        order.cancelRequestedAt = event.at ?? order.cancelRequestedAt;
        break;
      case 'order_cancel_ack':
        if (event.accepted === false && !TERMINAL.has(order.state)) order.state = STATES.UNKNOWN;
        break;
      case 'order_cancel_result':
        order.cancelResult = event.state ?? null;
        if (event.state === 'canceled') order.state = STATES.CANCELED;
        else if (event.state === 'filled') order.state = STATES.FILLED;
        else if (event.state === 'partially_filled') order.state = STATES.PARTIALLY_FILLED;
        else if (event.state === 'unknown' && !TERMINAL.has(order.state)) order.state = STATES.UNKNOWN;
        break;
      case 'order_unknown':
        if (!TERMINAL.has(order.state)) {
          // A partial fill is known exposure even though the terminal outcome is not.
          order.state = order.filledQuantity > EPS ? STATES.PARTIALLY_FILLED : STATES.UNKNOWN;
        }
        break;
      case 'order_reconciled':
        if (event.terminalReason === 'rejected') order.state = STATES.REJECTED;
        else if (event.filledQuantity > 0) {
          order.filledQuantity = Number(event.filledQuantity);
          order.state = order.filledQuantity >= order.requestedQuantity - EPS ? STATES.FILLED : STATES.PARTIALLY_FILLED;
        } else if (event.terminal === true && event.remainingOpen === false) order.state = STATES.CANCELED;
        break;
      case 'order_recovery':
        if (!TERMINAL.has(event.state) && Object.values(STATES).includes(event.state)) order.state = event.state;
        break;
      case 'order_abandoned':
        order.state = STATES.CANCELED;
        order.abandoned = true;
        break;
      default:
        break;
    }
    order.updatedAt = event.at ?? order.updatedAt;
  }
  return orders;
}

function emptyOrder(clientOrderId) {
  return { clientOrderId, orderId: null, phase: null, symbol: null, side: null,
    reduceOnly: false, price: null, requestedQuantity: null, filledQuantity: 0,
    fills: [], fillIds: new Set(), state: STATES.INTENT, createdAt: null, updatedAt: null };
}

export function unresolvedOrders(orders) {
  return [...orders.values()].filter(order => !TERMINAL.has(order.state));
}

export function unsentOrders(orders) {
  return [...orders.values()].filter(order => order.state === STATES.INTENT);
}
