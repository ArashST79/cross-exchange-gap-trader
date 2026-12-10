import { setTimeout as delay } from 'node:timers/promises';

const API = 'https://fapi.bitunix.com';
const BINANCE = 'https://fapi.binance.com/fapi/v1';
const positive = value => Number.isFinite(value) && value > 0;
export const BITUNIX_MIN_GAP_BPS = 100;

async function getJson(url) {
  const reply = await fetch(url, { signal: AbortSignal.timeout(8000), redirect: 'error' });
  if (!reply.ok) throw Error(new URL(url).hostname + ' HTTP ' + reply.status);
  return reply.json();
}

export async function validateUniverse(requested, { withMovers = false, withFastMovers = false, dayMovers } = {}) {
  const [bitunix, binance, ticker] = await Promise.all([
    getJson(API + '/api/v1/futures/market/trading_pairs'),
    getJson(BINANCE + '/exchangeInfo'),
    withMovers && !dayMovers ? getJson(BINANCE + '/ticker/24hr') : null,
  ]);
  if (bitunix.code !== 0 || !Array.isArray(bitunix.data) || !Array.isArray(binance.symbols)) {
    throw Error('unexpected futures catalog response');
  }
  const bitunixRows = new Map(bitunix.data.map(row => [row.symbol, row]));
  const binanceSupported = new Set(binance.symbols.filter(row => row.status === 'TRADING' &&
    row.contractType === 'PERPETUAL' && row.quoteAsset === 'USDT').map(row => row.symbol));
  const instruments = new Map();
  const excluded = [];
  const saved = new Set(requested);
  const candidates = withMovers ? new Set([...saved, ...binanceSupported].filter(symbol =>
    saved.has(symbol) || bitunixRows.has(symbol))) : saved;
  for (const symbol of candidates) {
    const row = bitunixRows.get(symbol);
    const reason = !binanceSupported.has(symbol) ? 'binance_perpetual_unavailable'
      : !row || row.quote !== 'USDT' ? 'bitunix_perpetual_unavailable'
      : row.symbolStatus !== 'OPEN' || row.isApiSupported !== true ? 'bitunix_order_api_unavailable'
      : null;
    if (reason) {
      if (saved.has(symbol)) excluded.push({ symbol, reason });
      continue;
    }
    const priceDigits = row.quotePrecision;
    const qtyDigits = row.basePrecision;
    const minQuantity = Number(row.minTradeVolume);
    const maxQuantity = Number(row.maxLimitOrderVolume);
    if (![priceDigits, qtyDigits].every(x => Number.isInteger(x) && x >= 0 && x <= 12) ||
        !positive(minQuantity) || !positive(maxQuantity) || maxQuantity < minQuantity) {
      if (saved.has(symbol)) excluded.push({ symbol, reason: 'instrument_precision_unavailable' });
      continue;
    }
    instruments.set(symbol, { priceDigits, qtyDigits, minQuantity, maxQuantity });
  }
  if (!withMovers) return { instruments, excluded };
  if (!dayMovers && (!Array.isArray(ticker) || !ticker.length)) throw Error('invalid Binance 24-hour ticker response');
  const { gainers, losers } = dayMovers ?? rankMovers(ticker, instruments, saved);
  const movers = { gainers: gainers.filter(row => instruments.has(row.symbol)),
    losers: losers.filter(row => instruments.has(row.symbol)) };
  const selected = new Set([...saved, ...movers.gainers.map(row => row.symbol), ...movers.losers.map(row => row.symbol)]);
  if (withFastMovers) {
    const { fast, asOf } = await findFastMovers(instruments, selected);
    movers.fast = fast;
    movers.fastAsOf = asOf;
    for (const row of fast) selected.add(row.symbol);
  }
  return { instruments: new Map([...instruments].filter(([symbol]) => selected.has(symbol))), excluded, movers };
}

export function moveOverTenMinutes(candles, boundaryMs) {
  if (!Array.isArray(candles) || candles.length !== 11 ||
      candles.some((row, index) => row?.[0] !== boundaryMs - (11 - index) * 60000 ||
        row[6] !== row[0] + 59999)) return null;
  const start = Number(candles[0][4]), end = Number(candles[10][4]);
  return positive(start) && positive(end) ? 100 * (end / start - 1) : null;
}

export function rankFastMovers(rows, reserved) {
  return rows.filter(row => !reserved.has(row.symbol) && Number.isFinite(row.changePct) && row.changePct !== 0)
    .sort((a, b) => Math.abs(b.changePct) - Math.abs(a.changePct) || a.symbol.localeCompare(b.symbol)).slice(0, 10);
}

async function findFastMovers(instruments, reserved) {
  const asOf = Math.floor(Date.now() / 60000) * 60000;
  const symbols = [...instruments.keys()].filter(symbol => !reserved.has(symbol));
  const results = [];
  let failures = 0;
  for (let i = 0; i < symbols.length; i += 15) {
    const batch = symbols.slice(i, i + 15);
    const started = Date.now();
    const responses = await Promise.allSettled(batch.map(async symbol => {
      const query = new URLSearchParams({ symbol, interval: '1m', endTime: String(asOf - 1), limit: '11' });
      const candles = await getJson(BINANCE + '/klines?' + query);
      return { symbol, changePct: moveOverTenMinutes(candles, asOf) };
    }));
    for (const response of responses) {
      if (response.status === 'fulfilled') results.push(response.value);
      else {
        if (/HTTP (429|418)/.test(response.reason?.message)) throw response.reason;
        failures++;
      }
    }
    if (i + batch.length < symbols.length) await delay(Math.max(0, 600 - (Date.now() - started)));
  }
  if (symbols.length && (failures || !results.some(row => Number.isFinite(row.changePct)))) {
    throw Error('incomplete Binance 10-minute market scan');
  }
  return { fast: rankFastMovers(results, reserved), asOf };
}

export function rankMovers(ticker, instruments, pinned, now = Date.now()) {
  const rows = new Map();
  for (const row of ticker) {
    const { symbol, closeTime } = row;
    if (pinned.has(symbol) || !instruments.has(symbol) || rows.has(symbol)) continue;
    const change = Number(row.priceChangePercent);
    const age = now - closeTime;
    if (!Number.isFinite(change) || change === 0 || !(Number(row.count) > 0) ||
        !Number.isSafeInteger(closeTime) || age < -5000 || age > 300000) continue;
    rows.set(symbol, { symbol, changePct: change });
  }
  const sort = (sign) => [...rows.values()].filter(row => sign * row.changePct > 0)
    .sort((a, b) => sign * (b.changePct - a.changePct) || a.symbol.localeCompare(b.symbol)).slice(0, 10);
  return { gainers: sort(1), losers: sort(-1) };
}

export function normalizeBook(message, at) {
  if (message.ch !== 'depth_book5' || !Number.isSafeInteger(message.ts)) return null;
  const { a, b } = message.data ?? {};
  const parse = rows => Array.isArray(rows) && rows.length
    ? rows.map(level => Array.isArray(level) ? [Number(level[0]), Number(level[1])] : []) : [];
  const asks = parse(a);
  const bids = parse(b);
  if (!asks.length || !bids.length || [...asks, ...bids].some(row => row.length !== 2 || !row.every(positive)) ||
      asks.some(([p], i) => i > 0 && p <= asks[i-1][0]) ||
      bids.some(([p], i) => i > 0 && p >= bids[i-1][0])) return null;
  const [ask, askQty] = asks[0], [bid, bidQty] = bids[0];
  if (bid >= ask) return null;
  return { at, exchangeMs: message.ts, ask, bid, askQty, bidQty, levels: { asks, bids } };
}

export function planEntry({ signal, snapshot, rule, notionalUsdt, baseQuantity, sizePrice,
  minGapBps = BITUNIX_MIN_GAP_BPS, limitShare = .5 }) {
  const reject = reason => ({ reason });
  if (!snapshot.usable || !['buy', 'sell'].includes(signal.side)) return reject('quote_not_usable');
  if (snapshot.targetMs - signal.at.wallMs > 500) return reject('signal_stale');
  if (snapshot.directionalGapBps < minGapBps) return reject('gap_below_minimum');
  const buy = signal.side === 'buy';
  const sign = buy ? 1 : -1;
  const touch = snapshot.lbank.executablePrice;
  const reference = snapshot.binance.lastTrade;
  const target = touch + limitShare * (reference - touch);
  const priceScale = 10 ** rule.priceDigits;
  const rounded = buy ? Math.floor(target * priceScale) : Math.ceil(target * priceScale);
  const price = rounded / priceScale;
  if (!positive(price) || sign * (price - touch) < 0) return reject('no_marketable_tick_inside_limit');
  const qtyScale = 10 ** rule.qtyDigits;
  const quantity = baseQuantity ?? Math.floor(Math.min(notionalUsdt / (sizePrice ?? price), rule.maxQuantity) * qtyScale) / qtyScale;
  if (!positive(quantity) || quantity < rule.minQuantity || quantity > rule.maxQuantity ||
      Number(quantity.toFixed(rule.qtyDigits)) !== quantity) return reject('invalid_order_size');
  const levels = buy ? snapshot.lbank.levels.asks : snapshot.lbank.levels.bids;
  let remaining = quantity, amount = 0;
  for (const [levelPrice, available] of levels) {
    if (sign * (levelPrice - price) > 0) break;
    const take = Math.min(remaining, available);
    remaining -= take;
    amount += take * levelPrice;
    if (remaining <= quantity * 1e-12) break;
  }
  const visibleQuantity = quantity - remaining;
  const average = visibleQuantity > 0 ? amount / visibleQuantity : null;
  return { price, quantity, reference, touch, visibleQuantity, average,
    displayedGapBps: average === null ? null : sign * 10000 * (reference / average - 1) };
}
