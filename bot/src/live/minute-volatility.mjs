import { setTimeout as wait } from 'node:timers/promises';

const minuteMs = 60_000;
const lookback = 10;
const minimumBps = 100;
const maximumBps = 400;

export class MinuteVolatility {
  #windows = new Map();

  observe(symbol, price, at) {
    if (!(Number.isFinite(price) && price > 0 && Number.isFinite(at))) return;
    const minute = Math.floor(at / minuteMs);
    let candles = this.#windows.get(symbol);
    if (!candles) this.#windows.set(symbol, candles = new Map());
    const candle = candles.get(minute);
    if (candle) {
      candle.high = Math.max(candle.high, price);
      candle.low = Math.min(candle.low, price);
    } else {
      candles.set(minute, { open: price, high: price, low: price });
      for (const key of candles.keys()) if (key < minute - lookback) candles.delete(key);
    }
  }

  seed(symbol, rows, at) {
    const minute = Math.floor(at / minuteMs);
    let candles = this.#windows.get(symbol);
    if (!candles) this.#windows.set(symbol, candles = new Map());
    for (const row of rows) {
      const key = Number(row[0]) / minuteMs;
      const [open, high, low] = row.slice(1, 4).map(Number);
      if (!Number.isSafeInteger(key) || key < minute - lookback || key >= minute ||
          ![open, high, low].every(price => Number.isFinite(price) && price > 0) ||
          high < open || open < low) continue;
      candles.set(key, { open, high, low });
    }
  }

  plan(symbol, at) {
    const current = Math.floor(at / minuteMs), candles = this.#windows.get(symbol);
    let sum = 0, samples = 0;
    for (let offset = 1; offset <= lookback; offset++) {
      const candle = candles?.get(current - offset);
      if (!candle) continue;
      sum += (candle.high - candle.low) / candle.open * 10_000;
      samples++;
    }
    const averageRangeBps = samples === lookback ? sum / samples : null;
    return { stopBps: averageRangeBps === null ? minimumBps :
      Math.max(minimumBps, Math.min(maximumBps, Math.ceil(averageRangeBps / 10) * 10)),
    averageRangeBps, volatilityMinutes: samples };
  }
}

// Runs in the background. Entry and exit handling never wait for a REST candle.
export async function prefillMinuteVolatility(tracker, pairs, signal) {
  const unique = [...new Map(pairs.map(pair => [pair.symbol, pair])).values()];
  let index = 0;
  async function worker() {
    while (index < unique.length && !signal.aborted) {
      const pair = unique[index++];
      try {
        const time = Date.now(), end = Math.floor(time / minuteMs) * minuteMs - 1;
        const url = 'https://fapi.binance.com/fapi/v1/klines?interval=1m&limit=10&endTime=' + end +
          '&symbol=' + encodeURIComponent(pair.binance.symbol);
        const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
        if (response.status === 429 || response.status === 418) return;
        if (response.ok) {
          const rows = await response.json();
          if (Array.isArray(rows)) tracker.seed(pair.symbol, rows, Date.now());
        }
        await wait(300, undefined, { signal });
      } catch {
        if (signal.aborted) return;
        await wait(300, undefined, { signal }).catch(() => {});
      }
    }
  }
  await Promise.all([worker(), worker()]);
}
