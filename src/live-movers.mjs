import { readFile } from 'node:fs/promises';

const maxScanAgeMs = 25 * 60_000;
const picksPerDirection = 15;

export async function selectLiveMovers(universe, nowMs = Date.now()) {
  let latest;
  try {
    const journal = await readFile('hot-coin-scans.jsonl', 'utf8');
    latest = JSON.parse(journal.trimEnd().split('\n').at(-1));
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    return [];
  }
  const age = nowMs - Date.parse(latest.at);
  if (!Number.isFinite(age) || age < 0 || age > maxScanAgeMs) return [];

  const saved = new Set(universe.frozen.map(pair => pair.symbol));
  const eligible = new Map(universe.discovery
    .filter(pair => !saved.has(pair.symbol) && pair.lbank.volumeMultiple === 1)
    .map(pair => [pair.symbol, pair]));
  const picks = [];
  for (const ranks of [latest.gainers, latest.losers]) {
    if (!Array.isArray(ranks)) continue;
    let count = 0;
    for (const rank of ranks) {
      const pair = eligible.get(rank.symbol);
      if (pair?.lbank.symbol !== rank.lbankSymbol || !pair) continue;
      picks.push(pair);
      eligible.delete(pair.symbol);
      if (++count === picksPerDirection) break;
    }
  }
  return picks;
}
