// Builds a per-symbol live-readiness plan from the frozen universe and the
// verified LBank public instrument catalog. No account access and no orders.
import { rename, writeFile } from 'node:fs/promises';
import { discover } from '../universe.mjs';

const positive = value => Number.isFinite(Number(value)) && Number(value) > 0;

export async function binancePrices() {
  const response = await fetch('https://fapi.binance.com/fapi/v1/ticker/price', { signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw new Error('binance_tickers_unavailable');
  const rows = await response.json();
  return new Map(rows.map(row => [row.symbol, Number(row.price)]));
}

export async function buildWatchlist({ notionalUsdt = 10, prices = null, universe = null } = {}) {
  if (!(Number.isFinite(notionalUsdt) && notionalUsdt > 0)) throw new Error('notional_invalid');
  const catalog = universe ?? await discover();
  const priceBy = prices ?? await binancePrices();
  const rows = [];
  for (const row of catalog.frozen) {
    const priceTick = Number(row.lbank?.priceTick);
    const volumeTick = Number(row.lbank?.quantityStep);
    const minVolume = Number(row.lbank?.minQuantity);
    const multiple = Number(row.lbank?.volumeMultiple);
    const catalogMinNotional = Number(row.lbank?.minNotional);
    const price = Number(priceBy.get(row.binance?.symbol));
    const base = { symbol: row.symbol, slot: row.slot,
      binance: row.binance?.symbol ?? null, lbank: row.lbank?.symbol ?? null,
      volumeMultiple: multiple, catalogMinNotional,
      rulesSource: 'lbank_public_catalog', leveragePolicy: 'accept_current' };
    if (!row.compatible) {
      rows.push({ ...base, ready: false, reasons: ['instrument_incompatible', ...(row.reasons ?? [])] });
      continue;
    }
    const reasons = [];
    if (![priceTick, volumeTick, minVolume, multiple].every(positive)) reasons.push('catalog_rules_incomplete');
    if (!positive(price)) reasons.push('binance_price_unavailable');
    let quantity = null, baseQuantity = null, notional = null;
    if (reasons.length === 0) {
      quantity = Math.floor(notionalUsdt / (price * multiple * volumeTick) + 1e-12) * volumeTick;
      quantity = Number(quantity.toPrecision(15));
      baseQuantity = Number((quantity * multiple).toPrecision(15));
      notional = Number((baseQuantity * price).toPrecision(12));
      if (!(quantity > 0)) reasons.push('notional_below_one_step');
      else if (quantity < minVolume) reasons.push('quantity_below_min_volume');
      else if (Number.isFinite(catalogMinNotional) && notional < catalogMinNotional) {
        reasons.push('notional_below_catalog_minimum');
      }
    }
    rows.push({ ...base, ready: reasons.length === 0, reasons,
      price, priceTick: positive(priceTick) ? priceTick : null,
      volumeTick: positive(volumeTick) ? volumeTick : null,
      minVolume: positive(minVolume) ? minVolume : null,
      quantity, baseQuantity,
      notional: Number.isFinite(notional) ? Number(notional.toFixed(6)) : null,
      maxQuantityAtTotalCap: positive(price) && positive(multiple) && positive(volumeTick)
        ? Number((Math.floor(1000 / (price * multiple * volumeTick) + 1e-12) * volumeTick).toPrecision(15)) : null });
  }
  return { schema: 'lbank-watchlist/v1', generatedAt: new Date().toISOString(),
    universeRevision: catalog.revision, notionalUsdt, rows,
    ready: rows.filter(row => row.ready).map(row => row.symbol),
    blocked: rows.filter(row => !row.ready).map(row => ({ symbol: row.symbol, reasons: row.reasons })) };
}

export async function writeWatchlist(path, watchlist) {
  const temp = path + '.' + process.pid + '.tmp';
  await writeFile(temp, JSON.stringify(watchlist, null, 2) + '\n');
  await rename(temp, path);
}

if (process.argv[1] && import.meta.url === (await import('node:url')).pathToFileURL(process.argv[1]).href) {
  const watchlist = await buildWatchlist({ notionalUsdt: Number(process.argv[3] ?? 10) });
  await writeWatchlist(process.argv[2] ?? 'live-watchlist.json', watchlist);
  console.log(JSON.stringify({ ready: watchlist.ready.length, blocked: watchlist.blocked,
    notionalUsdt: watchlist.notionalUsdt, written: process.argv[2] ?? 'live-watchlist.json' }));
}
