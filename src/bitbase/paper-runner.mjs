import { MinuteVolatility } from '../live/minute-volatility.mjs';
import { ConfirmedJumpSignals } from '../live/confirmed-jump-signals.mjs';
import { jumpGapEntry } from '../live/jump-gap-entry.mjs';
import { sizeEntry } from './adapter.mjs';

const BITBASE_MAX_AGE_MS = 2000;
const BINANCE_MAX_AGE_MS = 500;
const GROUP_SIZE = 45;
const FALLBACK_SIZING_LEVERAGE = 20;
const BRACKET_MAX_AGE_MS = 90_000;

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
  return markets.filter(row => row.tradeSwitch === true && row.state === 0)
    .map(row => ({ ...row, binanceSymbol: row.symbol.replace('_', '').toUpperCase() }))
    .filter(row => supported.has(row.binanceSymbol));
}

export function startBitbasePaper(adapter, { onCandidate = () => {}, priceWindows } = {}) {
  const volatility = new MinuteVolatility();
  const detector = new ConfirmedJumpSignals({ confirmations: 1 });
  detector.setThreshold(100);
  const state = { mode: 'paper', requiredObservations: detector.confirmations, thresholdBps: detector.thresholdBps,
    pairs: 0, bitbaseBookPairs: 0, binanceBookPairs: 0,
    trades: 0, evaluated: 0, candidates: 0, lastCandidate: null, confirmed: 0 };
  const venueBooks = new Map(), referenceBooks = new Map(), referenceTrades = new Map(), rules = new Map();
  const sockets = new Set(), timers = new Set();
  let entryReferenceShare = 0.40;
  let account, leverage = null, brackets = new Map(), bracketsAt = 0, stopped = false, loading = false;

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
    const effectiveLeverage = leverage?.get(market.symbol + '/' + position) ?? FALLBACK_SIZING_LEVERAGE;
    const currentMargin = Date.now() - (account?.at ?? 0) <= 15_000 ? account.availableMargin : null;
    const tiers = Date.now() - bracketsAt <= BRACKET_MAX_AGE_MS ? brackets.get(market.symbol) ?? [] : [];
    let leverageMaxNotional = 0;
    for (const tier of tiers) {
      if (effectiveLeverage >= tier.minLeverage && effectiveLeverage <= tier.maxLeverage &&
          Number.isFinite(tier.maxNotional)) leverageMaxNotional = Math.max(leverageMaxNotional, tier.maxNotional);
    }
    return { leverage: effectiveLeverage, leverageMaxNotional, size: sizeEntry({ ...market, availableMargin: currentMargin,
      leverage: effectiveLeverage, leverageMaxNotional, price, marginDraw: Math.random() }) };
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
    const plan = jumpGapEntry(signal, view, market, entryReferenceShare);
    if (!plan.ok) return;
    const sizing = candidateSize(market, signal.side, plan.price);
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
      priceWindows?.push({ symbol: market.symbol, venue: 'bitbase', kind: 'book',
        receiptMs: at.wallMs, exchangeMs, bid, ask,
        bidSize: Number(row.b.find(level => Number(level[0]) === bid)?.[1]),
        askSize: Number(row.a.find(level => Number(level[0]) === ask)?.[1]) });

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
        priceWindows?.push({ symbol: market.symbol, venue: 'binance', kind: 'trade',
          receiptMs: at.wallMs, exchangeMs: row.T, price });
      }
      if (Math.abs(at.wallMs - row.T) <= 500) volatility.observe(market.symbol, price, row.T);
      detector.observe(market.binanceSymbol, { id: row.a, price, exchangeMs: row.T, at });
      state.confirmed = detector.stats.confirmed;
      evaluate(market, at);
    }, () => { for (const market of group) detector.invalidate(market.binanceSymbol); });
  }

  async function refreshLeverage() {
    try {
      const rows = await adapter.backgroundRead('leverage_settings', () => adapter.leverageSettings());
      leverage = new Map(rows.filter(row => row.leverage > 0).map(row => [row.symbol + '/' + row.side, row.leverage]));
    } catch { leverage = null; }
  }

  async function refreshBrackets() {
    try {
      const rows = await adapter.backgroundRead('leverage_brackets', () => adapter.leverageBrackets());
      const updated = new Map(rows);
      brackets = updated;
      bracketsAt = Date.now();
    } catch { /* keep the last verified brackets until they expire */ }
  }

  async function begin() {
    if (loading || stopped || rules.size) return;
    loading = true;
    try {
      const markets = await loadUniverse({ markets: () => adapter.backgroundRead('market_catalog', () => adapter.markets()) });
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
  void refreshBrackets();
  const statsTimer = setInterval(() => {
    const time = Date.now();
    state.bitbaseBookPairs = [...venueBooks.values()].filter(book => fresh(book, time, BITBASE_MAX_AGE_MS)).length;
    state.binanceBookPairs = [...referenceBooks.values()].filter(book => fresh(book, time, BINANCE_MAX_AGE_MS)).length;
  }, 1000);
  const leverageTimer = setInterval(() => {
    void refreshLeverage();
    void refreshBrackets();
  }, 30_000);
  return {
    state,
    quote,
    stopPolicy: (symbol, at) => volatility.plan(symbol, at),
    setThreshold(value) { detector.setThreshold(value); state.thresholdBps = detector.thresholdBps; },
    setEntryPriceWeight(value) { entryReferenceShare = value / 100; },
    symbols: () => [...rules.values()].map(market => market.binanceSymbol),
    tradingSymbols: () => [...rules.values()].map(market => market.binanceSymbol),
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
