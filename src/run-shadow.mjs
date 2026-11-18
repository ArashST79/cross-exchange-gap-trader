import { createWriteStream } from 'node:fs';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { finished } from 'node:stream/promises';
import { Worker } from 'node:worker_threads';
import { randomBytes } from 'node:crypto';
import { Market, Strategy, clock } from './strategy.mjs';
import { discover } from './universe.mjs';
import { PaperBasket } from './paper.mjs';

const paperMode = process.argv[5] === '--paper';
const seconds = Number(process.argv[2] ?? 30);
const mode = paperMode ? 'paper' : 'monitor';
if (!process.argv[3]) await mkdir('journals', { recursive: true });
const path = process.argv[3] ?? 'journals/lbank-' + mode + '-' + Date.now() + '.jsonl';
const statusPath = process.argv[4] === '-' ? null : process.argv[4] ?? path + '.status.json';
if (!Number.isInteger(seconds) || seconds < 0 || seconds > 3600) throw Error('Duration must be 0–3600 seconds');
const universe = await discover();
const pairs = universe.frozen.filter(row => row.compatible);
if (pairs.length === 0) throw Error('No frozen pairs passed the instrument checks');
const symbols = pairs.map(row => row.symbol);
const binanceSymbols = new Map(pairs.map(row => [row.binance.symbol, row.symbol]));
const stats = Object.fromEntries(symbols.map(s => [s, {
  binance: 0, lbank: 0, invalid: 0, binanceAt: null, lbankAt: null,
  binanceExchangeMs: null, lbankExchangeMs: null,
}]));
const output = createWriteStream(path, { flags: 'wx' });
const completed = finished(output);
completed.catch(() => {});
await once(output, 'open');
const stop = new AbortController();
const sockets = new Set();
const market = new Market();
const paperBooks = new Map();
const timer = seconds === 0 ? null : setTimeout(() => stop.abort(), seconds * 1000);
const onStop = () => stop.abort();
process.on('SIGINT', onStop);
process.on('SIGTERM', onStop);
const rows = new Set();
const checkpoints = new Set();
const errors = [];
let errorCount = 0;
let paused = statusPath !== null;
const signalCounts = { total: 0, eligible: 0, quoteGate: 0, paused: 0 };
const recentSignals = [];
function noteError(message) {
  errorCount++;
  if (errors.length < 50) errors.push(message);
}

function write(row) {
  if (output.destroyed || !output.write(JSON.stringify({ ...row, at: row.at ?? row.signal?.at ?? clock() }) + '\n')) {
    if (output.destroyed || output.writableLength > 1024 * 1024) stop.abort();
  }
}

const seed = process.env.PAPER_SEED === undefined ? randomBytes(4).readUInt32LE() : Number(process.env.PAPER_SEED);
if (paperMode && (!Number.isInteger(seed) || seed < 0 || seed >= 2 ** 32)) throw Error('PAPER_SEED must be an unsigned 32-bit integer');
const baskets = paperMode ? [200, 500].map(delayMs => new PaperBasket({
  delayMs, seed, now: clock, book: symbol => paperBooks.get(symbol),
  quote: (symbol, side, time) => market.snapshot(symbol, side, time), journal: write,
})) : [];

const strategy = new Strategy({ market, journal: row => {
  if (row.event === 'signal') {
    signalCounts.total++;
    if (paused) { row.disposition = 'paused'; row.eligible = false; signalCounts.paused++; }
    else if (row.eligible) signalCounts.eligible++;
    else signalCounts.quoteGate++;
    if (statusPath) {
      recentSignals.push({ id: row.signal.id, symbol: row.signal.symbol, side: row.signal.side,
        at: row.signal.at.wallMs, disposition: row.disposition,
        gapBps: row.quote.directionalGapBps, moveBps: row.signal.moveBps });
      if (recentSignals.length > 20) recentSignals.shift();
    }
  }
  write(row);
  if (row.event !== 'signal') return;
  for (const basket of baskets) basket.signal(row.signal, paused);
  for (const delay of [200, 500]) {
    const targetMs = row.signal.at.wallMs + delay;
    const pending = setTimeout(() => {
      checkpoints.delete(pending);
      const observed = clock();
      write({ event: 'signal_checkpoint', signalId: row.signal.id, delayMs: delay, observed,
        quote: market.snapshot(row.signal.symbol, row.signal.side, targetMs) });
    }, delay);
    checkpoints.add(pending);
  }
}});

const socketTimers = new Set();
function connection(url, label, onFrame, onDown, onOpen, delay = 0) {
  let failures = 0;
  function schedule(ms) {
    const timer = setTimeout(() => { socketTimers.delete(timer); connect(); }, ms);
    socketTimers.add(timer);
  }
  function connect() {
    if (stop.signal.aborted) return;
    const ws = new WebSocket(url);
    sockets.add(ws);
    ws.binaryType = 'arraybuffer';
    const ping = onOpen ? setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.send('ping');
    }, 15000) : null;
    ws.addEventListener('open', () => { if (!stop.signal.aborted) onOpen?.(ws); });
    ws.addEventListener('message', event => {
      if (stop.signal.aborted) return;
      try { if (onFrame(event.data, clock(), ws)) failures = 0; }
      catch { noteError(label + ': malformed frame'); onDown(); }
    });
    ws.addEventListener('close', event => {
      clearInterval(ping);
      sockets.delete(ws);
      if (!stop.signal.aborted) {
        noteError(label + ': close ' + event.code);
        onDown();
        schedule(Math.min(30000, 1000 * 2 ** Math.min(failures++, 5)));
      }
    });
    ws.addEventListener('error', () => {
      if (!stop.signal.aborted) { noteError(label + ': socket error'); onDown(); }
    });
  }
  schedule(delay);
}

const streams = pairs.map(row => encodeURIComponent(row.binance.symbol.toLowerCase()) + '@aggTrade').join('/');
connection('wss://fstream.binance.com/market/stream?streams=' + streams, 'binance', (raw, at) => {
  const d = JSON.parse(raw).data;
  const symbol = binanceSymbols.get(d?.s);
  if (d?.e !== 'aggTrade' || !symbol) return;
  const price = Number(d.p);
  if (!Number.isFinite(price) || price <= 0 || ![d.a, d.E, d.T].every(Number.isSafeInteger)) throw Error('invalid trade');
  stats[symbol].binance++;
  stats[symbol].binanceAt = at.wallMs;
  stats[symbol].binanceExchangeMs = d.T;
  const work = strategy.trade(symbol, { at, price, exchangeMs: d.T, eventMs: d.E, id: d.a });
  rows.add(work);
  work.catch(() => stop.abort()).finally(() => rows.delete(work));
  return true;
}, () => {
  for (const symbol of symbols) {
    stats[symbol].binanceAt = null;
    market.invalidate(symbol, 'binance');
    strategy.signals.invalidate(symbol);
  }
});

function decode(raw) {
  const value = typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8');
  if (value === 'pong' || value === '"pong"') return null;
  try { return JSON.parse(value); }
  catch { return JSON.parse(Buffer.from(value, 'base64').toString('utf8')); }
}

for (const [index, pair] of pairs.entries()) {
  const { symbol, lbank: { symbol: exchangeSymbol } } = pair;
  const context = '{"bvc":"202","isUsd":1}';
  let instrumentKey = null;
  let lastExchangeMs = 0;
  const subscribe = (ws, x, i) => ws.send(JSON.stringify({ x, y: String(x * 1000000000 + 1),
    a: { i }, e: context, z: 1 }));
  const invalidate = at => {
    stats[symbol].lbankAt = null;
    paperBooks.delete(symbol);
    market.invalidate(symbol, 'lbank', at);
  };
  connection('wss://uuws.rerrkvifj.com/ws/v3?ws_schema=3', 'lbank:' + symbol, (raw, at, socket) => {
    const d = decode(raw);
    if (!instrumentKey && d?.x === 23) {
      const instrument = d.d?.find(item => item.a === exchangeSymbol);
      if (instrument && Number(instrument.c) > 0 && Number.isFinite(Number(instrument.c))) {
        const precision = String(instrument.c).replace(/e(-?)0+(\d+)/, 'e$1$2');
        instrumentKey = exchangeSymbol + '_' + precision + '_25';
        subscribe(socket, 3, instrumentKey);
      }
    }
    if (!instrumentKey || d?.x !== 3) return;
    const valid = rows => Array.isArray(rows) && rows.length === 25 && rows.every(row =>
      Array.isArray(row) && row.length === 2 && row.every(x => Number.isFinite(Number(x)) && Number(x) > 0)) &&
      new Set(rows.map(row => Number(row[0]))).size === 25;
    const exchangeMs = Number(d.w);
    if (![3, 4].includes(d.z) || !valid(d.b) || !valid(d.s) ||
        !Number.isSafeInteger(exchangeMs) || exchangeMs <= 0 || exchangeMs < lastExchangeMs ||
        at.wallMs - exchangeMs > 750 || exchangeMs - at.wallMs > 500) {
      stats[symbol].invalid++;
      invalidate(at);
      return;
    }
    const bid = Math.max(...d.b.map(row => Number(row[0])));
    const ask = Math.min(...d.s.map(row => Number(row[0])));
    if (bid >= ask) {
      stats[symbol].invalid++;
      invalidate(at);
      return;
    }
    stats[symbol].lbank++;
    stats[symbol].lbankAt = at.wallMs;
    stats[symbol].lbankExchangeMs = exchangeMs;
    lastExchangeMs = exchangeMs;
    market.push(symbol, 'lbank', { at, bid, ask, exchangeMs });
    if (paperMode) {
      const multiple = pair.lbank.volumeMultiple;
      const levels = (rows, side) => rows.map(([p, q]) => [Number(p), Number(q) * multiple])
        .sort((a, b) => side * (a[0] - b[0]));
      const bids = levels(d.b, -1), asks = levels(d.s, 1), old = paperBooks.get(symbol);
      const same = (a, b) => a.every(([price, size], i) => price === b[i][0] && size === b[i][1]);
      if (old && old.exchangeMs === exchangeMs && same(bids, old.bids) && same(asks, old.asks)) return true;
      const book = { bids, asks, at, exchangeMs };
      paperBooks.set(symbol, book);
      for (const basket of baskets) basket.onBook(symbol, book, paused);
    }
    return true;
  }, invalidate, ws => {
    instrumentKey = null;
    lastExchangeMs = 0;
    subscribe(ws, 23, exchangeSymbol);
  }, index * 120);
}

const publisher = statusPath ? new Worker(new URL('./status-worker.mjs', import.meta.url), {
  workerData: { path: statusPath, metadata: {
    mode: paperMode ? 'paper' : 'paper_shadow', startedAt: clock().wallMs, universeMode: 'frozen',
    revision: universe.revision, discoveryCount: universe.discovery.length, frozen: universe.frozen,
    activeMonitoring: symbols, tradingEnabled: { paper: paperMode ? symbols : [], live: [] },
    liveMicroTestCandidates: universe.liveMicroTestCandidates,
  } },
}) : null;
let snapshotPending = false;
let publisherOnline = Boolean(publisher);
let statusWarning;
let settleSnapshot;
function queueStatus(state = 'running') {
  if (!publisherOnline || snapshotPending) return;
  snapshotPending = true;
  const updatedAt = clock().wallMs;
  // One small message in flight. A slow dashboard or disk drops intermediate updates.
  publisher.postMessage({ state, updatedAt, wallDriftMs: Date.now() - updatedAt,
    stats, errorCount, errors, signalCounts, recentSignals, paperBaskets: baskets.map(basket => basket.snapshot()) });
}
publisher?.on('message', result => {
  snapshotPending = false;
  paused = result.paused;
  if (paused) for (const basket of baskets) basket.cancelEntry('paused');
  statusWarning = result.warning;
  settleSnapshot?.();
});
function publisherStopped() {
  publisherOnline = false;
  snapshotPending = false;
  paused = true;
  statusWarning ??= 'Dashboard status publisher stopped';
  settleSnapshot?.();
}
publisher?.on('error', publisherStopped);
publisher?.on('exit', () => { if (!stop.signal.aborted) publisherStopped(); });

async function finishStatus() {
  if (!publisherOnline) return;
  let timeout;
  const deadline = new Promise(resolve => { timeout = setTimeout(resolve, 2000); });
  const finish = async () => {
    if (snapshotPending) await new Promise(resolve => { settleSnapshot = resolve; });
    if (publisherOnline) {
      queueStatus('finished');
      await new Promise(resolve => { settleSnapshot = resolve; });
    }
  };
  await Promise.race([finish(), deadline]);
  settleSnapshot = undefined;
  clearTimeout(timeout);
  if (snapshotPending) statusWarning ??= 'Final dashboard snapshot timed out';
  await publisher.terminate();
}
write({ event: 'startup', venue: 'LBank', referenceVenue: 'Binance', mode, symbols,
  tradingSymbols: paperMode ? symbols : [], moveThresholdBps: 150, minGapBps: 30 });
write({ event: 'universe', mode: 'frozen', revision: universe.revision, pairs: universe.frozen,
  tradingEnabled: { paper: paperMode ? symbols : [], live: [] } });
if (paperMode) write({ event: 'paper_config', seed, initialCashUsdtPerBasket: 250, feeEachSide: .0006,
  baskets: [200, 500], entry: 'new_book_ioc', entryWindowMs: 500, maxPaperNotionalUsdt: 1000 });
queueStatus();
const snapshots = publisher ? setInterval(queueStatus, 1000) : null;
let lastBookCount = 0;
const pulse = setInterval(() => {
  const books = Object.values(stats).reduce((n, pair) => n + pair.lbank, 0);
  write({ event: 'heartbeat', bookUpdates: books - lastBookCount, ordersSubmitted: 0,
    tradingState: paperMode ? 'simulating' : 'waiting' });
  lastBookCount = books;
}, 15000);
await once(stop.signal, 'abort');
clearTimeout(timer);
clearInterval(snapshots);
clearInterval(pulse);
process.off('SIGINT', onStop);
process.off('SIGTERM', onStop);
for (const pending of socketTimers) clearTimeout(pending);
for (const pending of checkpoints) clearTimeout(pending);
for (const ws of sockets) ws.close();
await Promise.allSettled(rows);
for (const basket of baskets) basket.finish();
await finishStatus();
const summary = { event: 'summary', mode: paperMode ? 'paper' : 'shadow', stats, errors,
  errorCount, missingFinalCheckpoints: checkpoints.size, statusWarning,
  paperBaskets: baskets.map(basket => { const { position, ...rest } = basket.snapshot();
    if (position) delete position.markLevels;
    return { ...rest, position };
  }) };
write(summary);
output.end();
await completed;
console.log(JSON.stringify(summary));
if (errorCount || symbols.some(symbol => !stats[symbol].binance || !stats[symbol].lbank)) process.exitCode = 1;
