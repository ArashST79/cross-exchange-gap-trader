import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export const pinned = Object.freeze([
  'BTCUSDT', 'ETHUSDT', 'SHELLUSDT', 'AIOTUSDT', 'BULLAUSDT', 'BARDUSDT', 'TACUSDT',
  'GUNUSDT', 'MERLUSDT', 'GRIFFAINUSDT', 'STOUSDT', 'HAEDALUSDT', 'ESPORTSUSDT',
  'INITUSDT', 'PROVEUSDT', '龙虾USDT',
]);
export const selected = Object.freeze([
  'AKEUSDT', 'ASTERUSDT', 'BANANAS31USDT', 'BTRUSDT', 'CHIPUSDT', 'EVAAUSDT',
  'GPSUSDT', 'IDOLUSDT', 'LITUSDT', 'MEGAUSDT', 'PARTIUSDT', 'PENGUUSDT',
  'PREDICTUSDT', 'PRLUSDT', 'SIGNUSDT', 'SOLVUSDT', 'SOPHUSDT', 'VVVUSDT', 'ZROUSDT',
]);
const positive = value => Number.isFinite(Number(value)) && Number(value) > 0;
const endpoints = [
  'https://fapi.binance.com/fapi/v1/exchangeInfo',
  'https://lbkperp.lbank.com/cfd/openApi/v1/pub/instrument?productGroup=SwapU',
];

async function getJson(url) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw Error(new URL(url).hostname + ' catalog returned HTTP ' + response.status);
  return response.json();
}

export function validateCatalogs(binance, lbank, validatedAt = new Date().toISOString()) {
  if (!Array.isArray(binance?.symbols) || lbank?.error_code !== 0 || !Array.isArray(lbank.data)) {
    throw Error('Unexpected public instrument catalog schema');
  }
  const bySymbol = rows => {
    const map = new Map();
    for (const row of rows) {
      if (typeof row.symbol !== 'string') continue;
      map.set(row.symbol, map.has(row.symbol) ? null : row);
    }
    return map;
  };
  const b = bySymbol(binance.symbols);
  const l = bySymbol(lbank.data);
  const aliases = new Map();
  for (const row of l.values()) {
    if (typeof row?.symbolAlias !== 'string' || row.priceCurrency !== 'USDT') continue;
    const key = row.symbolAlias + row.priceCurrency;
    aliases.set(key, aliases.has(key) ? null : row);
  }

  function check(symbol) {
    const bn = b.get(symbol);
    const lb = l.has(symbol) ? l.get(symbol) : aliases.get(symbol);
    const reasons = [];
    if (!bn) reasons.push('binance_symbol_missing_or_ambiguous');
    if (!lb) reasons.push('lbank_symbol_missing_or_ambiguous');
    const price = bn?.filters?.find(filter => filter.filterType === 'PRICE_FILTER');
    const lot = bn?.filters?.find(filter => filter.filterType === 'LOT_SIZE');
    const min = bn?.filters?.find(filter => filter.filterType === 'MIN_NOTIONAL');
    if (bn) {
      if (bn.status !== 'TRADING') reasons.push('binance_not_trading');
      if (bn.contractType !== 'PERPETUAL' || bn.quoteAsset !== 'USDT' || bn.marginAsset !== 'USDT') {
        reasons.push('binance_not_usdt_perpetual');
      }
      if (![price?.tickSize, lot?.stepSize, lot?.minQty].every(positive)) reasons.push('binance_rules_incomplete');
    }
    if (lb) {
      if (lb.needSuspend !== 0) reasons.push('lbank_trading_status_unconfirmed_or_suspended');
      if (lb.priceCurrency !== 'USDT' || lb.clearCurrency !== 'USDT') reasons.push('lbank_currency_mismatch');
      if (![lb.priceTick, lb.volumeTick, lb.minOrderVolume, lb.volumeMultiple].every(positive)) {
        reasons.push('lbank_rules_incomplete');
      }
    }
    if (bn && lb && bn.baseAsset !== lb.baseCurrency && bn.baseAsset !== lb.symbolAlias) reasons.push('base_asset_mismatch');
    // A matching ticker alone does not establish its economic denomination for scaled products.
    if (/^\d{2,}\p{L}/u.test(bn?.baseAsset ?? '') || /^\d{2,}\p{L}/u.test(lb?.baseCurrency ?? '')) {
      reasons.push('scaled_base_requires_unit_review');
    }
    return {
      symbol, reasons, compatible: reasons.length === 0,
      mapping: lb && lb.symbol !== symbol ? 'lbank_catalog_alias' : 'exact_symbol',
      binance: bn ? { symbol: bn.symbol, base: bn.baseAsset, status: bn.status, type: bn.contractType,
        priceTick: price?.tickSize, quantityStep: lot?.stepSize, minQuantity: lot?.minQty, minNotional: min?.notional } : null,
      lbank: lb ? { symbol: lb.symbol, base: lb.baseCurrency, alias: lb.symbolAlias,
        needSuspend: lb.needSuspend, priceTick: lb.priceTick, quantityStep: lb.volumeTick,
        minQuantity: lb.minOrderVolume, minNotional: lb.minOrderCost, volumeMultiple: lb.volumeMultiple } : null,
    };
  }
  const requested = [...pinned, ...selected];
  const frozen = requested.map(symbol => ({ ...check(symbol), slot: pinned.includes(symbol) ? 'Pinned' : 'Selected' }));
  const discovery = [...b.keys()].map(check).filter(row => row.compatible);
  const eligibleToMonitor = frozen.filter(row => row.compatible).map(row => row.symbol);
  const revision = createHash('sha256').update(JSON.stringify(frozen)).digest('hex');
  return {
    validatedAt, revision, mode: 'frozen', source: endpoints, pinned, selected,
    discovery, frozen, eligibleToMonitor, activeMonitoring: [], tradingEnabled: { paper: [], live: [] },
    liveMicroTestCandidates: eligibleToMonitor.includes('BTCUSDT') ? ['BTCUSDT'] : [],
  };
}

export async function discover() {
  const [binance, lbank] = await Promise.all(endpoints.map(getJson));
  return validateCatalogs(binance, lbank);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await discover();
  await writeFile(process.argv[2] ?? 'universe-validation.json', JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify({ validatedAt: result.validatedAt, requested: result.frozen.length,
    discovered: result.discovery.length, compatible: result.eligibleToMonitor.length,
    excluded: result.frozen.filter(row => !row.compatible).map(({ symbol, reasons }) => ({ symbol, reasons })) }));
}
