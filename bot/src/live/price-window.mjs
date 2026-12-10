import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const historyMs = 2500;
const trimBatchMs = 500;

function sameLevels(left, right) {
  if (left === right) return true;
  return left?.length === right?.length && left?.every(([price, size], index) =>
    price === right[index][0] && size === right[index][1]);
}

export class PriceWindows {
  constructor(dir = 'price-windows', { maxRows = Infinity, maxCaptures = Infinity, sampleEvery = 1, afterMs = 1500 } = {}) {
    this.dir = dir;
    this.afterMs = afterMs;
    this.maxRows = maxRows;
    this.maxCaptures = maxCaptures;
    if (!Number.isSafeInteger(sampleEvery) || sampleEvery < 1) throw Error('Invalid price-window sample interval');
    this.sampleEvery = sampleEvery;
    this.sampleOffsets = new Map();
    this.saving = 0;
    this.rings = new Map();
    this.active = new Map();
    this.activeBySymbol = new Map();
    this.lastBook = new Map();
    this.directoryReady = null;
    this.writes = new Set();
  }

  push(row) {
    const { symbol, receiptMs } = row;
    if (row.venue === 'lbank') {
      const last = this.lastBook.get(symbol);
      if (last && last.bid === row.bid && last.ask === row.ask &&
          sameLevels(last.bids, row.bids) && sameLevels(last.asks, row.asks)) return;
      this.lastBook.set(symbol, row);
    }
    if (this.sampleEvery > 1) {
      // Keep each stream's cadence independent so a busy feed cannot crowd out another.
      const stream = JSON.stringify([symbol, row.venue, row.kind]);
      const offset = this.sampleOffsets.get(stream) ?? 0;
      this.sampleOffsets.set(stream, (offset + 1) % this.sampleEvery);
      if (offset !== 0) return;
    }
    let ring = this.rings.get(symbol);
    if (!ring) {
      ring = [];
      this.rings.set(symbol, ring);
    }
    const cutoff = receiptMs - historyMs;
    if (ring[0]?.receiptMs < cutoff - trimBatchMs) {
      const keepFrom = ring.findIndex(sample => sample.receiptMs >= cutoff);
      if (keepFrom < 0) ring.length = 0;
      else if (keepFrom > 0) ring.splice(0, keepFrom);
    }
    ring.push(row);
    if (ring.length > this.maxRows) ring.splice(0, Math.ceil(this.maxRows / 4));
    const captures = this.activeBySymbol.get(symbol);
    if (!captures) return;
    for (const capture of captures) {
      if (receiptMs >= capture.start && receiptMs <= capture.end) {
        if (capture.rows.length < this.maxRows) capture.rows.push(row);
        else capture.truncated = true;
      }
    }
  }

  event(row, onSaved) {
    const rootId = row.signal?.id ?? row.signalId;
    const id = row.event === 'entry_retry_ready' ? rootId + '-try-' + row.attemptNumber : rootId;
    const at = row.signal?.at?.wallMs ?? row.at?.wallMs ?? row.at;
    if (['signal', 'random_entry_planned', 'entry_retry_ready'].includes(row.event) && id && !this.active.has(id)) {
      if (this.active.size + this.saving >= this.maxCaptures) return;
      const symbol = row.signal?.symbol ?? row.symbol;
      const start = at - 1000;
      const end = at + this.afterMs;
      const capture = { signalId: id, originalSignalId: rootId, symbol, anchor: at, start, end,
        basis: 'local receipt time; exchange timestamps shown separately',
        ...(this.sampleEvery > 1 && { priceSampling: { every: this.sampleEvery, per: ['symbol', 'venue', 'kind'] } }),
        rows: (this.rings.get(symbol) ?? []).filter(sample => sample.receiptMs >= start && sample.receiptMs <= end),
        events: [] };
      this.active.set(id, capture);
      let captures = this.activeBySymbol.get(symbol);
      if (!captures) {
        captures = new Set();
        this.activeBySymbol.set(symbol, captures);
      }
      captures.add(capture);
      capture.timer = setTimeout(() => this.startSave(capture), this.afterMs + 150);
      capture.onSaved = onSaved;
    }
    for (const capture of this.active.values()) {
      if (capture.originalSignalId === rootId && at >= capture.start && at <= capture.end) {
        capture.events.push({ receiptMs: at, event: row.event, phase: row.phase, price: row.price, quantity: row.quantity });
      }
    }
  }

  startSave(capture) {
    clearTimeout(capture.timer);
    const { timer, onSaved, ...data } = capture;
    const task = this.save(data, capture, onSaved);
    this.writes.add(task);
    void task.finally(() => this.writes.delete(task));
  }

  async flush() {
    for (const capture of this.active.values()) {
      if (Date.now() < capture.end) capture.endedEarly = true;
      this.startSave(capture);
    }
    await Promise.all(this.writes);
  }

  async save(capture, original, onSaved) {
    this.saving++;
    this.active.delete(capture.signalId);
    const captures = this.activeBySymbol.get(capture.symbol);
    captures.delete(original);
    if (!captures.size) this.activeBySymbol.delete(capture.symbol);
    capture.rows.sort((a, b) => a.receiptMs - b.receiptMs);
    try {
      this.directoryReady ??= mkdir(this.dir, { recursive: true }).catch(error => {
        this.directoryReady = null;
        throw error;
      });
      await this.directoryReady;
      await writeFile(join(this.dir, capture.signalId + '.json'), JSON.stringify(capture));
      onSaved?.(capture);
    } catch (error) {
      console.error('price window save failed', error.message);
    } finally {
      this.saving--;
    }
  }
}
