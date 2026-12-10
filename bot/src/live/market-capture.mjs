import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { createGzip, constants } from 'node:zlib';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

export async function createMarketCapture(directory, onError) {
  await mkdir(directory, { recursive: true });
  const pending = new Map();
  const totals = { samples: 0, dropped: 0 };
  let active;
  let closing = Promise.resolve();

  function flush() {
    if (!pending.size) return;
    const time = new Date().toISOString();
    const hour = time.slice(0, 13);
    if (active?.hour !== hour || active.gzip.destroyed) {
      active?.gzip.end();
      const gzip = createGzip({ level: constants.Z_BEST_SPEED });
      const path = join(directory, hour + '-' + randomUUID() + '.jsonl.gz');
      const done = pipeline(gzip, createWriteStream(path, { flags: 'wx' })).catch(onError);
      closing = Promise.all([closing, done]);
      active = { gzip, hour };
    }
    const samples = [...pending.values()].flatMap(feeds => Object.values(feeds));
    pending.clear();
    if (active.gzip.writableLength > 1024 * 1024) {
      totals.dropped += samples.length;
      return;
    }
    active.gzip.write(JSON.stringify({ at: time, samples }) + '\n');
    totals.samples += samples.length;
  }

  const timer = setInterval(flush, 1000).unref();
  return {
    totals,
    record(symbol, source, receiptMs, exchangeMs, values) {
      let feeds = pending.get(symbol);
      if (!feeds) {
        feeds = {};
        pending.set(symbol, feeds);
      }
      feeds[source] = [symbol, source, Math.trunc(receiptMs), exchangeMs, ...values];
    },
    async close() {
      clearInterval(timer);
      flush();
      active?.gzip.end();
      await closing;
    },
  };
}
