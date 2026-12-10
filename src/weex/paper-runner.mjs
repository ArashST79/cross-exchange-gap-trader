// Weex paper/signal side: same jump detector and gap rule as Bitbase, but the
// venue book comes from the in-page feed and the reference book from Binance.
import { MinuteVolatility } from '../live/minute-volatility.mjs';
import { ConfirmedJumpSignals } from '../live/confirmed-jump-signals.mjs';
import { jumpGapEntry } from '../live/jump-gap-entry.mjs';

const VENUE_MAX_AGE_MS = 2000;
const BINANCE_MAX_AGE_MS = 500;
const GROUP_SIZE = 45;

const fresh = (book, time, limit) => book &&
  time - book.exchangeMs >= -500 && time - book.exchangeMs <= limit &&
  time - book.receivedAt <= limit;

export async function loadWeexUniverse(adapter, loadBinance = async () => {
  const response = await fetch('https://fapi.binance.com/fapi/v1/exchangeInfo', { signal: AbortSignal.timeout(7000) });
  if (!response.ok) throw Error('Binance contract catalog unavailable');
  return (await response.json()).symbols;
}) {
  const [markets, binance] = await Promise.all([adapter.markets(), loadBinance()]);
  const supported = new Set(binance
    .filter(row => row.status === 'TRADING' && row.contractType === 'PERPETUAL' && row.quoteAsset === 'USDT')
    .map(row => row.symbol));
  return markets
    .filter(row => supported.has(String(row.symbol).toUpperCase()))
    .map(row => ({ symbol: String(row.symbol).toUpperCase(), contractId: row.contractId,
      tick: row.tick, binanceSymbol: String(row.symbol).toUpperCase() }));
}

export function startWeexPaper(adapter, feed, { onCandidate = () => {}, loadBinance, gateOnGap = false, priceWindows } = {}) {
  const volatility = new MinuteVolatility();
  const detector = new ConfirmedJumpSignals({ confirmations: 1 });
  detector.setThreshold(100);
  const entryReferenceShare = 0.40;
  const state = { mode: 'paper', gaps: [], stats: {}, pairs: 0, evaluated: 0, candidates: 0, confirmed: 0,
    thresholdBps: detector.thresholdBps, lastCandidate: null, binanceBookPairs: 0, weexBookPairs: 0 };
  const venueBooks = new Map(), referenceBooks = new Map(), referenceTrades = new Map(), rules = new Map();
  void referenceTrades;
  const sockets = new Set(), timers = new Set();
  let stopped = false;

  const schedule = (fn, ms) => { const timer = setTimeout(fn, ms); timers.add(timer); timer.unref?.(); return timer; };
  const quote = symbol => {
    const time = Date.now();
    const venue = venueBooks.get(symbol), reference = referenceBooks.get(symbol), trade = referenceTrades.get(symbol);
    return { venue: fresh(venue, time, VENUE_MAX_AGE_MS) ? venue : null,
      reference: fresh(reference, time, BINANCE_MAX_AGE_MS) ? reference : null,
      trade: fresh(trade, time, BINANCE_MAX_AGE_MS) ? trade : null };
  };

  // The feed reports contract ids; resolve them back to symbols once.
  const byContract = new Map();

  function evaluate(market, at) {
    const { symbol, binanceSymbol } = market;
    if (!detector.hasPendingConfirmation(binanceSymbol, at)) return;
    const { venue, reference } = quote(symbol);
    if (!venue || !reference) return;
    state.evaluated++;
    const view = { lbankUsable: true, lbank: venue, binanceBook: reference };
    // Record the gap the rule would see, even when it is too small to trade.
    for (const side of ['buy', 'sell']) {
      const probe = jumpGapEntry({ side }, view);
      if (state.gaps.length < 400) state.gaps.push({ symbol, side,
        gapBps: probe.gapBps ?? null, reason: probe.reason ?? 'passed' });
    }
    // With gating off the jump alone decides; the predicate would re-impose it.
    const signal = detector.take(binanceSymbol, at, gateOnGap ? (side => jumpGapEntry({ side }, view).ok) : () => true);
    if (!signal) return;
    const plan = jumpGapEntry(signal, view, market, entryReferenceShare);
    // By default the Binance jump alone is the trigger: never wait for the venue
    // to confirm it, or the move is already gone by the time we agree.
    if (gateOnGap && !plan.ok) return;
    const price = plan.price ?? (signal.side === 'buy' ? venue.ask : venue.bid) ?? plan.reference;
    state.lastCandidate = { symbol: symbol.toLowerCase().replace('usdt', '_usdt'), contractId: market.contractId,
      id: signal.id, at: at.wallMs, side: signal.side, price, gapBps: plan.gapBps ?? null,
      moveBps: signal.moveBps, thresholdBps: signal.thresholdBps, referencePrice: plan.reference,
      touch: plan.touch, size: 1 };
    state.candidates++;
    state.debugPending = (state.debugPending ?? 0) + 1;
    onCandidate(state.lastCandidate);
  }

  async function start() {
    const universe = await loadWeexUniverse(adapter, loadBinance);
    for (const market of universe) {
      byContract.set(String(market.contractId), market);
      rules.set(market.symbol, { minQty: 0.0001, maxLeverage: 50 });
    }
    state.pairs = universe.length;
    state.symbols = universe.map(row => row.symbol);

    // Binance groups start first so the reference side is warm while the venue
    // subscriptions stream in (each one is a CDP round trip).
    for (let index = 0; index < universe.length; index += GROUP_SIZE)
      schedule(() => connect(universe.slice(index, index + GROUP_SIZE)), index / GROUP_SIZE * 150);

    for (let index = 0; index < universe.length; index += 20) {
      await Promise.all(universe.slice(index, index + 20).map(row => feed.subscribe(row.contractId, String(row.tick ?? '0.1'))));
    }

    feed.onDepth = book => {
      const market = byContract.get(String(book.contractId));
      if (!market) return;
      venueBooks.set(market.symbol, { bid: book.bid, ask: book.ask,
        exchangeMs: book.exchangeMs, receivedAt: book.receivedAt });
      state.weexBookPairs = venueBooks.size;
      state.lastWeexBookAt = book.receivedAt;
      priceWindows?.push({symbol:market.symbol,venue:'weex',kind:'book',bid:book.bid,ask:book.ask,
        receiptMs:book.receivedAt,exchangeMs:book.exchangeMs});
    };
  }

  function connect(group) {
    if (stopped) return;
    const byBinance = new Map(group.map(row => [row.binanceSymbol, row]));
    const streams = group.map(row => row.binanceSymbol.toLowerCase() + '@trade/' + row.binanceSymbol.toLowerCase() + '@depth5').join('/');
    const socket = new WebSocket('wss://fstream.binance.com/stream?streams=' + streams);
    sockets.add(socket);
    socket.addEventListener('message', event => {
      let message = null;
      try { message = JSON.parse(event.data); } catch { return; }
      const row = message.data;
      const market = byBinance.get(String(row?.s ?? '').toUpperCase());
      if (!market) return;
      const at = { wallMs: Date.now(), monoMs: performance.now() };
      // Trade prints drive the detector; depth only refreshes the reference book.
      if (row.e === 'trade') {
        state.lastTradeAt = at.wallMs;
        const price = Number(row.p);
        if (!(price > 0)) return;
        referenceTrades.set(market.symbol,{price,exchangeMs:Number(row.T),receivedAt:at.wallMs});
        priceWindows?.push({symbol:market.symbol,venue:'binance',kind:'trade',price,
          receiptMs:at.wallMs,exchangeMs:Number(row.T)});
        if (Math.abs(at.wallMs - row.T) <= 500) volatility.observe(market.symbol, price, row.T);
        state.observed = (state.observed ?? 0) + 1;
        state.stats = { ...detector.stats };
        state.skew = at.wallMs - Number(row.T);
        detector.observe(market.binanceSymbol, { id: Number(row.t), price, exchangeMs: Number(row.T), at });
        state.confirmed = detector.stats.confirmed;
        try { evaluate(market, at); } catch (error) { state.lastError = error.message; }
        return;
      }
      // Depth updates carry level arrays, not scalars.
      const bid = Math.max(...(row.b ?? []).map(level => Number(level[0])));
      const ask = Math.min(...(row.a ?? []).map(level => Number(level[0])));
      if (!(bid > 0) || !(ask > 0)) return;
      referenceBooks.set(market.binanceSymbol, { bid, ask, usable: true, exchangeMs: Number(row.E),
        receivedAt: Date.now() });
      state.binanceBookPairs = referenceBooks.size;
    });
    socket.addEventListener('close', () => {
      sockets.delete(socket);
      for (const market of group) detector.invalidate(market.binanceSymbol);
      if (!stopped) schedule(() => connect(group), 2000);
    });
    socket.addEventListener('error', e => { if (process.env.WEEX_DEBUG) console.log('binance-error', e?.message ?? ''); try { socket.close(); } catch {} });
  }

  return {
    state,
    async start() { stopped = false; await start(); return state; },
    setThreshold(value) { detector.setThreshold(value); state.thresholdBps = detector.thresholdBps; },
    stop() {
      stopped = true;
      for (const socket of sockets) { try { socket.close(); } catch {} }
      sockets.clear();
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    },
  };
}

















