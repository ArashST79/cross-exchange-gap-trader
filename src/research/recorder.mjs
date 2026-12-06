import { Worker } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';

export function marketWindow(market, symbol, anchor, now = Date.now()) {
  const start = anchor - 1000, end = anchor + 3000;
  const streams = {};
  for (const venue of ['binance', 'binanceBook', 'lbank']) {
    const source = market.rows.get(symbol)?.[venue] ?? [];
    const rows = source.filter(row => row.at.wallMs >= start && row.at.wallMs <= end);
    const preceding = source.findLast(row => row.at.wallMs < start) ?? null;
    streams[venue] = { rows, preceding, count: rows.length,
      firstReceiptMs: rows[0]?.at.wallMs ?? null, lastReceiptMs: rows.at(-1)?.at.wallMs ?? null,
      empty: rows.length === 0, precedingAvailable: preceding !== null };
  }
  return { symbol, anchor, start, end, capturedAt: now, endedEarly: now < end,
    retentionLimitRowsPerStream: 8192, coverageNotGuaranteed: true, streams };
}

// The existing Market holds recent accepted feeds. No second websocket, no
// compression, network I/O or awaited research operation on the order path.
export function createResearchRecorder({ market, ...options }) {
  if (process.env.RESEARCH_UPLOAD_ENABLED === '0') return { event() {}, journal() {}, window() {}, async close() {} };
  const worker = new Worker(new URL('./worker.mjs', import.meta.url), { workerData: options });
  let alive = true, pending = 0, dropped = 0, diagnostics = [], journalRows = [];
  const captures = new Map();
  const report = error => console.error('Research upload:', error);
  worker.on('error', error => { alive = false; report(error.code || error.name); });
  worker.on('exit', () => { alive = false; });
  worker.on('message', row => {
    if (row.type === 'received') pending = Math.max(0, pending - 1);
    if (row.type === 'error') report(row.error);
  });
  worker.unref();
  function send(kind, data) {
    if (!alive || pending >= 64) { dropped++; return; }
    pending++;
    try { worker.postMessage({ type: 'records', kind, id: randomUUID(), data }); }
    catch (error) { pending--; dropped++; report(error.code || error.name); }
  }
  function flush() {
    if (!diagnostics.length && !dropped) return;
    const rows = diagnostics;
    diagnostics = [];
    const missing = dropped;
    dropped = 0;
    send('diagnostics', { rows, droppedRecordsOrBatches: missing });
  }
  function flushJournal() {
    if (!journalRows.length) return;
    const rows = journalRows;
    journalRows = [];
    send('journal', { rows });
  }
  const timer = setInterval(() => { flushJournal(); flush(); }, 1000).unref();
  function save(id, reason) {
    const capture = captures.get(id);
    if (!capture) return;
    captures.delete(id);
    clearTimeout(capture.timer);
    try {
      send('market-windows', { trigger: capture.trigger, reason,
        ...marketWindow(market, capture.symbol, capture.anchor) });
    } catch (error) { dropped++; report(error.code || error.name); }
  }
  return {
    journal(row) {
      journalRows.push(row);
      if (journalRows.length >= 100) flushJournal();
    },
    window(data) { send('market-windows', data); },
    event(row, { diagnostic = false } = {}) {
      if (!alive) return;
      // Deferral means serialization never runs before order dispatch resumes.
      if (diagnostic) {
        if (diagnostics.length < 2000) diagnostics.push(row); else dropped++;
      }
      if (!['signal', 'random_entry_planned', 'order_send_attempt'].includes(row.event)) return;
      const symbol = row.symbol ?? row.signal?.symbol;
      const time = row.at?.wallMs ?? row.at ?? row.signal?.at?.wallMs ?? Date.now();
      if (!symbol || !Number.isFinite(time)) return;
      if (captures.size >= 128) { dropped++; return; }
      const id = randomUUID();
      const item = { symbol, anchor: time, trigger: row };
      item.timer = setTimeout(() => save(id, 'window_elapsed'), Math.max(0, time + 3050 - Date.now())).unref();
      captures.set(id, item);
    },
    async close() {
      clearInterval(timer);
      for (const id of captures.keys()) save(id, 'runner_shutdown');
      flushJournal();
      flush();
      if (!alive) return;
      await new Promise(resolve => {
        const timeout = setTimeout(() => { void worker.terminate(); resolve(); }, 25_000);
        worker.on('message', row => { if (row.type === 'closed') { clearTimeout(timeout); resolve(); } });
        worker.once('exit', () => { clearTimeout(timeout); resolve(); });
        worker.postMessage({ type: 'close' });
      });
    },
  };
}
