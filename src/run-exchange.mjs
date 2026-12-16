import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { finished } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { createMarketSession } from './core/session.mjs';

const [modulePath, duration = '60', mode = 'monitor'] = process.argv.slice(2);
const seconds = Number(duration);
if (!modulePath || !Number.isInteger(seconds) || seconds < 1 || !['monitor', 'paper'].includes(mode)) {
  throw Error('usage: node src/run-exchange.mjs ./path-to-adapter.mjs [seconds] [monitor|paper]');
}
const { default: adapter } = await import(pathToFileURL(resolve(modulePath)));
if (!adapter || typeof adapter.discover !== 'function' || typeof adapter.subscribe !== 'function' ||
    !/^[a-z0-9-]+$/.test(adapter.id ?? '') || !adapter.venue || !adapter.referenceVenue) throw Error('invalid adapter');
const symbols = [...new Set(await adapter.discover())];
if (!symbols.length || symbols.some(symbol => typeof symbol !== 'string')) throw Error('adapter returned no compatible symbols');
const journalDir = process.env.EXCHANGE_JOURNAL_DIR ?? 'journals';
await mkdir(journalDir, { recursive: true });
const path = journalDir + '/' + adapter.id + '-' + mode + '-' + Date.now() + '.jsonl';
const out = createWriteStream(path, { flags: 'wx' });
await once(out, 'open');
const stop = new AbortController();
const emit = row => {
  if (!out.write(JSON.stringify(row) + '\n') && out.writableLength > 1024 * 1024) stop.abort();
};
const session = (adapter.createSession ?? createMarketSession)({ ...adapter.strategy, venue: adapter.venue, referenceVenue: adapter.referenceVenue,
  symbols, mode, emit });
const close = await adapter.subscribe({ symbols, trade: session.trade, book: session.book, referenceBook: session.referenceBook, down: session.down,
  signal: stop.signal });
const timer = setTimeout(() => stop.abort(), seconds * 1000);
const pulse = setInterval(() => session.heartbeat(), 15000);
const interrupt = () => stop.abort();
process.once('SIGINT', interrupt);
process.once('SIGTERM', interrupt);
console.log(JSON.stringify({ venue: adapter.venue, mode, symbols, journal: path }));
try {
  if (!stop.signal.aborted) await once(stop.signal, 'abort');
} finally {
  clearTimeout(timer);
  clearInterval(pulse);
  process.off('SIGINT', interrupt);
  process.off('SIGTERM', interrupt);
  await close?.();
  session.finish();
  out.end();
  await finished(out);
}
