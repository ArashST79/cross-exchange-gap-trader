import { open, readFile } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { finished } from 'node:stream/promises';
import { normalizeBook } from './market.mjs';

const [journalName, secondsArg = '600'] = process.argv.slice(2);
const seconds = Number(secondsArg);
if (!/^bitunix-live-[0-9TZ.-]+\.jsonl$/.test(journalName ?? '') ||
    !Number.isInteger(seconds) || seconds < 10) {
  throw Error('usage: node check-entry-latency.mjs bitunix-live-<timestamp>.jsonl [seconds]');
}

const journalUrl = new URL(journalName, import.meta.url);
const raw = await readFile(journalUrl);
const complete = raw.lastIndexOf(10) + 1;
const rows = raw.subarray(0, complete).toString('utf8').trim().split('\n').map(line => JSON.parse(line));
const startup = rows.find(row => row.event === 'startup');
const universe = rows.findLast(row => row.event === 'universe_rotated') ?? startup;
if (!Array.isArray(universe?.symbols) || !universe.symbols.length) throw Error('live journal has no universe');
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const out = createWriteStream(new URL('entry-latency-' + stamp + '.jsonl', import.meta.url), { flags: 'wx' });
const log = row => {
  const line = JSON.stringify(row);
  out.write(line + '\n');
  console.log(line);
};

const books = new Map();
const probes = new Map();
const followups = new Set();
let subscriptions = new Set(universe.symbols);
let offset = complete;
let busy = false;
let stopping = false;
let socket;
let reconnect;
let lastFrame = 0;

function changeSubscriptions(op, symbols) {
  if (socket?.readyState !== WebSocket.OPEN) return;
  for (let i = 0; i < symbols.length; i += 20) {
    const args = symbols.slice(i, i + 20).map(symbol => ({ symbol, ch: 'depth_book5' }));
    socket.send(JSON.stringify({ op, args }));
  }
}

function connect() {
  if (stopping) return;
  const ws = new WebSocket('wss://fapi.bitunix.com/public/');
  socket = ws;
  lastFrame = Date.now();
  ws.addEventListener('open', () => changeSubscriptions('subscribe', [...subscriptions]));
  ws.addEventListener('message', e => {
    if (stopping || socket !== ws) return;
    const rx = Date.now();
    lastFrame = rx;
    let message;
    try { message = JSON.parse(e.data); } catch { return; }
    if (!subscriptions.has(message.symbol)) return;
    const book = normalizeBook(message, { wallMs: rx });
    if (!book) return;
    const ring = books.get(message.symbol) ?? [];
    ring.push({ rx, ts: book.exchangeMs, bids: book.levels.bids, asks: book.levels.asks });
    if (ring.length > 180) ring.splice(0, ring.length - 180);
    books.set(message.symbol, ring);
  });
  ws.addEventListener('close', () => {
    if (stopping || socket !== ws) return;
    reconnect = setTimeout(connect, 1000);
  });
}

const executable = (book, side, limit) => {
  const rows = side === 'buy' ? book.asks : book.bids;
  if (!rows?.length) return null;
  const size = rows.reduce((sum, [price, quantity]) => (
    (side === 'buy' ? price <= limit : price >= limit) ? sum + quantity : sum
  ), 0);
  return { touch: rows[0][0], quantityInsideLimit: size };
};

async function fetchDepth(symbol) {
  const requestedAt = Date.now();
  try {
    const url = new URL('https://fapi.bitunix.com/api/v1/futures/market/depth');
    url.search = new URLSearchParams({ symbol, limit: '15' });
    const response = await fetch(url, { signal: AbortSignal.timeout(3500), redirect: 'error' });
    const payload = await response.json();
    const at = Date.now();
    if (!response.ok || payload.code !== 0 || !Array.isArray(payload.data?.asks) ||
        !Array.isArray(payload.data?.bids)) return { requestedAt, at, error: 'invalid_depth_response' };
    const parse = rows => rows.map(([price, quantity]) => [Number(price), Number(quantity)]);
    return { requestedAt, at, asks: parse(payload.data.asks), bids: parse(payload.data.bids) };
  } catch (error) {
    return { requestedAt, at: Date.now(), error: error.name };
  }
}

async function inspectAttempt(row, probe) {
  const { side, orderId, symbol, ackMs, status, filledAmount } = row;
  const sent = row.sentAt.wallMs;
  const ack = sent + ackMs;
  const { price: limit, quantity, touch: savedTouch } = row.sentQuote;
  if (ack + 800 > Date.now()) await delay(ack + 800 - Date.now());
  const ring = books.get(symbol) ?? [];
  const before = ring.findLast(book => book.ts <= sent);
  const within = ring.filter(book => book.ts > sent && book.ts <= ack);
  const after = ring.find(book => book.ts > ack);
  const describe = book => book && ({ exchangeDeltaMs: Math.round(book.ts - sent),
    receiptDeltaMs: Math.round(book.rx - sent), ...executable(book, side, limit) });
  const rest = probe ? await probe.promise : null;
  log({ event: 'attempt', symbol, side, orderId, status, filledAmount, limit, quantity, savedTouch, ackMs,
    sentAt: new Date(sent).toISOString(), before: describe(before), within: within.map(describe), after: describe(after),
    rest: rest && { requestedDeltaMs: Math.round(rest.requestedAt - sent), observedDeltaMs: Math.round(rest.at - sent),
      roundTripMs: rest.at - rest.requestedAt, error: rest.error, ...executable(rest, side, limit) } });
}

async function scan() {
  if (busy || stopping) return;
  busy = true;
  let file;
  try {
    file = await open(journalUrl);
    const { size } = await file.stat();
    if (size <= offset) return;
    const bytes = Buffer.alloc(Math.min(size - offset, 128 * 1024));
    const { bytesRead } = await file.read(bytes, 0, bytes.length, offset);
    const end = bytes.lastIndexOf(10, bytesRead - 1) + 1;
    if (!end) return;
    offset += end;
    for (const text of bytes.subarray(0, end).toString('utf8').trim().split('\n')) {
      const row = JSON.parse(text);
      if (row.event === 'universe_rotated') {
        const next = new Set(row.symbols);
        changeSubscriptions('unsubscribe', [...subscriptions].filter(symbol => !next.has(symbol)));
        changeSubscriptions('subscribe', [...next].filter(symbol => !subscriptions.has(symbol)));
        for (const symbol of subscriptions) if (!next.has(symbol)) books.delete(symbol);
        subscriptions = next;
      } else if (row.event === 'entry_candidate' && Date.now() - row.at.wallMs < 1000) {
        probes.set(row.symbol, { at: row.at.wallMs, promise: fetchDepth(row.symbol) });
      } else if (['ioc_outcome', 'limit_entry_outcome'].includes(row.event) &&
          row.sentAt && row.sentQuote && Number.isFinite(row.ackMs)) {
        const probe = probes.get(row.symbol);
        const candidate = probe && Math.abs(row.sentAt.wallMs - probe.at) < 1000 ? probe : null;
        const work = inspectAttempt(row, candidate)
          .catch(error => log({ event: 'attempt_check_failed', reason: error.message }));
        followups.add(work);
        work.finally(() => followups.delete(work));
      } else if (row.event === 'summary') stopping = true;
    }
  } catch (error) {
    log({ event: 'journal_read_failed', reason: error.message });
  } finally {
    await file?.close();
    busy = false;
  }
}

connect();
log({ event: 'observer_started', journal: journalName, pairs: subscriptions.size, seconds,
  at: new Date().toISOString() });
const ping = setInterval(() => {
  if (socket?.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ op: 'ping', ping: Math.floor(Date.now() / 1000) }));
    if (Date.now() - lastFrame > 25000) socket.close();
  }
}, 10000);
const endAt = Date.now() + seconds * 1000;
while (!stopping && Date.now() < endAt) {
  await scan();
  await delay(25);
}
stopping = true;
clearInterval(ping);
clearTimeout(reconnect);
socket?.close();
await Promise.all(followups);
log({ event: 'observer_finished', at: new Date().toISOString() });
out.end();
await finished(out);
