import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const directory = process.argv[2] ?? 'journals/bitbase';
const hours = Number(process.argv[3] ?? 6);
if (!Number.isFinite(hours) || hours <= 0) throw Error('Usage: node scripts/bitbase-ioc-replay.mjs [journal-directory] [hours]');
const cutoff = Date.now() - hours * 3_600_000;
const offsets = [0, 25, 50, 100];
const results = offsets.map(earlierMs => ({ earlierMs, knownQuote: 0, pricedAtLimitOrBetter: 0,
  pairedWithArrival: 0, improvedFromOutsideLimit: 0, knownTopSize: 0, topSizeCoversQuantity: 0 }));
const lines = (await readFile(join(directory, 'live-orders.jsonl'), 'utf8')).split('\n');
lines.pop(); // Only consume complete journal records, including during a live write.
let entry, acknowledged, misses = 0, windowsFound = 0, incompleteWindows = 0;

for (const line of lines) {
  if (!line) continue;
  const event = JSON.parse(line);
  if (event.event === 'entry_intent') { entry = event; acknowledged = null; }
  if (event.event === 'entry_ack') acknowledged = event.orderId;
  if (event.event !== 'entry_terminal' || !acknowledged || acknowledged !== event.orderId || event.filled !== 0 ||
      entry?.timeInForce !== 'IOC' || (entry.signalAt ?? entry.at) < cutoff) continue;
  misses++;
  if (!/^[a-f0-9-]{36}$/i.test(entry.signalId ?? '') || !(Number(event.createdAt) > 0)) continue;
  let window;
  try { window = JSON.parse(await readFile(join(directory, 'price-windows', entry.signalId + '.json'), 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') continue;
    if (error instanceof SyntaxError) { incompleteWindows++; continue; }
    throw error;
  }
  windowsFound++;
  const books = window.rows.filter(row => row.venue === 'bitbase' && Number.isFinite(row.exchangeMs))
    .sort((left, right) => left.exchangeMs - right.exchangeMs || left.receiptMs - right.receiptMs);
  const getQuote = earlierMs => {
    const at = Number(event.createdAt) - earlierMs;
    return books.findLast(row => row.exchangeMs <= at && at - row.exchangeMs <= 100);
  };
  const buy = entry.side === 'buy';
  const atLimit = quote => buy ? quote.ask <= entry.price : quote.bid >= entry.price;
  const actual = getQuote(0);
  for (const stats of results) {
    const quote = getQuote(stats.earlierMs);
    if (!quote) continue;
    const crosses = atLimit(quote);
    const size = buy ? quote.askSize : quote.bidSize;
    stats.knownQuote++;
    if (crosses) stats.pricedAtLimitOrBetter++;
    if (actual) {
      stats.pairedWithArrival++;
      if (crosses && !atLimit(actual)) stats.improvedFromOutsideLimit++;
    }
    if (Number.isFinite(size)) {
      stats.knownTopSize++;
      if (crosses && size >= entry.quantity) stats.topSizeCoversQuantity++;
    }
  }
}

console.log(JSON.stringify({ hours, misses, windowsFound, incompleteWindows, maxQuoteAgeMs: 100,
  basis: 'Bitbase quote exchange time versus order creation time. Public quotes cannot verify queue priority or fills.',
  results }, null, 2));
