import { appendFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { discover } from './universe.mjs';

const journal = 'hot-coin-scans.jsonl';
const intervalMs = 20 * 60_000;
const minQuoteVolume = 5_000_000;
const scanOnce = process.argv.includes('--once');

export async function scanHotCoins({ save = true } = {}) {
  const [universe, response] = await Promise.all([
    discover(),
    fetch('https://fapi.binance.com/fapi/v1/ticker/24hr', { signal: AbortSignal.timeout(15_000) }),
  ]);
  if (!response.ok) throw new Error('Binance ticker HTTP ' + response.status);
  const quotes = new Map((await response.json()).map(row => [row.symbol, row]));
  const saved = new Set(universe.frozen.map(row => row.symbol));
  const candidates = universe.discovery.flatMap(pair => {
    const quote = quotes.get(pair.binance.symbol);
    const changePct = Number(quote?.priceChangePercent);
    const quoteVolume = Number(quote?.quoteVolume);
    if (saved.has(pair.symbol) || Number(pair.lbank.volumeMultiple) !== 1 ||
        !Number.isFinite(changePct) || !Number.isFinite(quoteVolume) || quoteVolume < minQuoteVolume) return [];
    return [{
      symbol: pair.symbol, lbankSymbol: pair.lbank.symbol, changePct, quoteVolumeUsdt: quoteVolume,
      score: Math.abs(changePct) * Math.log10(1 + quoteVolume / minQuoteVolume),
    }];
  }).sort((a, b) => b.score - a.score || a.symbol.localeCompare(b.symbol));
  const result = { at: new Date().toISOString(), eligibleOutsideSavedList: candidates.length,
    gainers: candidates.filter(row => row.changePct > 0).slice(0, 15),
    losers: candidates.filter(row => row.changePct < 0).slice(0, 15) };
  if (save) await appendFile(journal, JSON.stringify(result) + '\n');
  console.log(JSON.stringify({ at: result.at, eligible: candidates.length,
    gainers: result.gainers.map(row => row.symbol), losers: result.losers.map(row => row.symbol) }));
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
do {
  try { await scanHotCoins(); }
  catch (error) {
    console.error('Hot coin scan failed:', error.message);
    if (scanOnce) process.exitCode = 1;
  }
  if (!scanOnce) await wait(intervalMs);
} while (!scanOnce);

}
