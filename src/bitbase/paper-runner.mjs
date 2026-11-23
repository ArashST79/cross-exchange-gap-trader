import { ConfirmedJumpSignals } from '../live/confirmed-jump-signals.mjs';
import { jumpGapEntry } from '../live/jump-gap-entry.mjs';
import { sizeEntry } from './adapter.mjs';
import { PriceWindows } from '../live/price-window.mjs';
import { randomUUID } from 'node:crypto';

const BITBASE_MAX_AGE_MS = 2000;
const BINANCE_MAX_AGE_MS = 500;
const GROUP_SIZE = 45;
const majorSymbols = ['btc_usdt', 'eth_usdt', 'sol_usdt'];

const fresh = (book, time, limit) => book &&
  time - book.exchangeMs >= -500 && time - book.exchangeMs <= limit &&
  time - book.receivedAt <= limit;

export async function loadUniverse(adapter, loadBinance = async () => {
  const response = await fetch('https://fapi.binance.com/fapi/v1/exchangeInfo', { signal: AbortSignal.timeout(7000) });
  if (!response.ok) throw Error('Binance contract catalog unavailable');
  return (await response.json()).symbols;
}) {
  const [markets, binance] = await Promise.all([adapter.markets(), loadBinance()]);
  const supported = new Set(binance.filter(row => row.status === 'TRADING' &&
    row.contractType === 'PERPETUAL' && row.quoteAsset === 'USDT').map(row => row.symbol));
  return markets.filter(row => row.tradeSwitch === true && row.state === 0 &&
    [row.contractSize, row.priceTick, row.minQty, row.minNotional, row.maxNotional, row.defaultLeverage]
      .every(value => Number.isFinite(value) && value > 0))
    .map(row => ({ ...row, binanceSymbol: row.symbol.replace('_', '').toUpperCase() }))
    .filter(row => supported.has(row.binanceSymbol));
}

export function startBitbasePaper(adapter, { onCandidate = () => {} } = {}) {
  const detector = new ConfirmedJumpSignals({ confirmations: 1 });
  detector.setThreshold(100);
  const state = { mode: 'paper', requiredObservations: detector.confirmations, thresholdBps: detector.thresholdBps,
    pairs: 0, bitbaseBookPairs: 0, binanceBookPairs: 0,
    trades: 0, evaluated: 0, candidates: 0, lastCandidate: null, confirmed: 0 };
  const venueBooks = new Map(), referenceBooks = new Map(), referenceTrades = new Map(), rules = new Map();
  const tapes = new PriceWindows('journals/bitbase/price-windows');
  const sockets = new Set(), timers = new Set();
  let account, leverage = null, stopped = false, loading = false;

  const now = () => ({ wallMs: Date.now(), monoMs: performance.now() });

  function quote(symbol) {
    const time = Date.now(), venue = venueBooks.get(symbol), reference = referenceBooks.get(symbol);
    const trade = referenceTrades.get(symbol);
    return { venue: fresh(venue, time, BITBASE_MAX_AGE_MS) ? venue : null,
      reference: fresh(reference, time, BINANCE_MAX_AGE_MS) ? reference : null,
      trade: fresh(trade, time, BINANCE_MAX_AGE_MS) ? trade : null };
  }

  function candidateSize(market, side, price) {
    const position = side === 'buy' ? 'LONG' : 'SHORT';
    const effectiveLeverage = leverage && (leverage.get(market.symbol + '/' + position) ?? market.defaultLeverage);
    const currentMargin = Date.now() - (account?.at ?? 0) <= 15_000 ? account.availableMargin : null;
    return { leverage: effectiveLeverage, size: sizeEntry({ ...market, availableMargin: currentMargin,
      leverage: effectiveLeverage, price, marginDraw: Math.random() }) };
  }

  function majorCandidate() {
    const eligible = majorSymbols.filter(symbol => rules.has(symbol) && quote(symbol).venue);
    if (!eligible.length) return null;
    const symbol = eligible[Math.floor(Math.random() * eligible.length)];
    const market = rules.get(symbol), book = quote(symbol).venue;
    if (!book) return null;
    const buy = Math.random() < 0.5, side = buy ? 'buy' : 'sell', touch = buy ? book.ask : book.bid;
    const scaled = touch * (buy ? 1.005 : 0.995) / market.priceTick;
    const price = Number(((buy ? Math.floor(scaled) : Math.ceil(scaled)) * market.priceTick).toPrecision(15));
    const sizing = candidateSize(market, side, price);
    if (!sizing.size) return null;
    const at = Date.now(), id = randomUUID();
    tapes.event({ event: 'random_entry_planned', signalId: id, symbol, at });
    return { symbol, id, at, side, price, touch, source: 'scheduled', ...sizing };
  }

  function evaluate(market, at) {
    const { symbol, binanceSymbol } = market;
    if (!detector.hasPendingConfirmation(binanceSymbol, at)) return;
    const { venue, reference } = quote(symbol);
    if (!venue || !reference) return;
    const view = { lbankUsable: true, lbank: venue, binanceBook: reference };
    state.evaluated++;
    const signal = detector.take(binanceSymbol, at, side => jumpGapEntry({ side }, view).ok);
    if (!signal) return;
    const plan = jumpGapEntry(signal, view, market, 0.40);
    if (!plan.ok) return;
    const sizing = candidateSize(market, signal.side, plan.price);
    tapes.event({ event: 'signal', signal: { ...signal, symbol } });
    state.lastCandidate = { symbol, id: signal.id, at: at.wallMs, side: signal.side, price: plan.price,
      gapBps: plan.gapBps, ...sizing, moveBps: signal.moveBps,
      baseline: signal.baseline, signalPrice: signal.signalPrice, thresholdBps: signal.thresholdBps,
      windowMs: signal.windowMs, observedDurationMs: signal.measurementEndAt - signal.measurementStartAt,
      touch: plan.touch, referencePrice: plan.reference,
      retainedGapBps: plan.retainedGapBps, offsetBps: plan.offsetBps };
    state.candidates++;
    onCandidate(state.lastCandidate);
  }

  function schedule(work, delay) {
    if (stopped) return;
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (!stopped) work();
    }, delay);
    timers.add(timer);
  }

  function connect(url, subscribed, message, disconnected) {
    if (stopped) return;
    const socket = new WebSocket(url);
    sockets.add(socket);
    socket.addEventListener('open', () => subscribed?.(socket));
    socket.addEventListener('message', event => {
      if (event.data === 'ping') { socket.send('pong'); return; }
      try { message(JSON.parse(event.data), now()); } catch { /* malformed frame */ }
    });
    const heartbeat = subscribed && setInterval(() => {
      if (socket.readyState === WebSocket.OPEN) socket.send('ping');
    }, 20_000);
    socket.addEventListener('close', () => {
      clearInterval(heartbeat);
      sockets.delete(socket);
      disconnected();
      schedule(() => connect(url, subscribed, message, disconnected), 2000);
    });
    socket.addEventListener('error', () => socket.close());
  }

  function subscribeGroup(group) {
    const byVenue = new Map(group.map(row => [row.symbol, row]));
    const byBinance = new Map(group.map(row => [row.binanceSymbol, row]));
    const streams = channel => group.map(row => row.binanceSymbol.toLowerCase() + '@' + channel).join('/');

    connect('wss://fstream.bitbase.com/ws/market?type=SYMBOL', socket => {
      socket.send(JSON.stringify({ method: 'subscribe', params: group.map(row => 'depth@' + row.symbol + ',5') }));
    }, (message, at) => {
      if (message.topic !== 'depth') return;
      const row = message.data, market = byVenue.get(row?.s);
      if (!market) return;
      const bid = Math.max(...(row.b ?? []).map(level => Number(level[0])));
      const ask = Math.min(...(row.a ?? []).map(level => Number(level[0])));
      const exchangeMs = Number(row.t), version = Number(row.id);
      if (!(bid > 0 && Number.isFinite(ask) && ask > bid) || !Number.isSafeInteger(version) ||
          !Number.isFinite(exchangeMs) || version <= (venueBooks.get(market.symbol)?.version ?? 0)) return;
      const book = { bid, ask, exchangeMs, receivedAt: at.wallMs, version };
      if (!fresh(book, at.wallMs, BITBASE_MAX_AGE_MS)) return;
      venueBooks.set(market.symbol, book);
      tapes.push({ symbol: market.symbol, venue: 'bitbase', kind: 'depth', receiptMs: at.wallMs,
        exchangeMs, bid, ask });
      state.lastBitbaseBookAt = at.wallMs;
      evaluate(market, at);
    }, () => { for (const market of group) venueBooks.delete(market.symbol); });

    connect('wss://fstream.binance.com/stream?streams=' + streams('bookTicker'), null, (message, at) => {
      const row = message.data, market = byBinance.get(row?.s);
      if (!market || !(Number(row.b) > 0 && Number(row.a) > Number(row.b))) return;
      referenceBooks.set(market.symbol, { bid: Number(row.b), ask: Number(row.a), exchangeMs: Number(row.E),
        receivedAt: at.wallMs, usable: true });
      evaluate(market, at);
    }, () => { for (const market of group) referenceBooks.delete(market.symbol); });

    connect('wss://fstream.binance.com/market/stream?streams=' + streams('aggTrade'), null, (message, at) => {
      const row = message.data, market = byBinance.get(row?.s);
      if (!market || row.e !== 'aggTrade') return;
      state.trades++;
      state.lastTradeAt = at.wallMs;
      const price = Number(row.p);
      if (price > 0 && Number.isFinite(row.T)) {
        referenceTrades.set(market.symbol, { price, exchangeMs: row.T, receivedAt: at.wallMs });
        tapes.push({ symbol: market.symbol, venue: 'binance', kind: 'trade', receiptMs: at.wallMs,
          exchangeMs: row.T, price });
      }
      detector.observe(market.binanceSymbol, { id: row.a, price, exchangeMs: row.T, at });
      state.confirmed = detector.stats.confirmed;
      evaluate(market, at);
    }, () => { for (const market of group) detector.invalidate(market.binanceSymbol); });
  }

  async function refreshLeverage() {
    try {
      const rows = await adapter.leverageSettings();
      leverage = new Map(rows.filter(row => row.leverage > 0).map(row => [row.symbol + '/' + row.side, row.leverage]));
    } catch { leverage = null; }
  }

  async function begin() {
    if (loading || stopped || rules.size) return;
    loading = true;
    try {
      const markets = await loadUniverse(adapter);
      if (stopped) return;
      if (!markets.length) throw Error('No shared trading pairs');
      for (const market of markets) rules.set(market.symbol, market);
      state.pairs = rules.size;
      state.feedError = null;
      for (let i = 0; i < markets.length; i += GROUP_SIZE) {
        const group = markets.slice(i, i + GROUP_SIZE);
        schedule(() => subscribeGroup(group), i / GROUP_SIZE * 150);
      }
    } catch (error) {
      state.feedError = error.message;
      schedule(begin, 5000);
    } finally { loading = false; }
  }
  void begin();
  void refreshLeverage();
  const statsTimer = setInterval(() => {
    const time = Date.now();
    state.bitbaseBookPairs = [...venueBooks.values()].filter(book => fresh(book, time, BITBASE_MAX_AGE_MS)).length;
    state.binanceBookPairs = [...referenceBooks.values()].filter(book => fresh(book, time, BINANCE_MAX_AGE_MS)).length;
  }, 1000);
  const leverageTimer = setInterval(refreshLeverage, 30_000);
  return {
    state,
    quote,
    majorCandidate,
    symbols: () => [...rules.values()].map(market => market.binanceSymbol),
    setAccount: value => { account = { ...value, at: Date.now() }; },
    stop() {
      stopped = true;
      clearInterval(statsTimer);
      clearInterval(leverageTimer);
      for (const timer of timers) clearTimeout(timer);
      for (const socket of sockets) socket.close();
    },
  };
}
