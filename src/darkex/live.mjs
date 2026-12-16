import { appendFileSync, existsSync, mkdirSync, openSync, closeSync, unlinkSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { validPort } from '../../scripts/start.mjs';
import { ConfirmedJumpSignals, readJumpThreshold } from '../live/confirmed-jump-signals.mjs';
import { ENTRY_GAP_BPS } from '../live/jump-gap-entry.mjs';
import { jumpLimit } from './jump-limit.mjs';
import { connectVenue } from './venue.mjs';
import { discoverSharedPerpetuals } from './universe.mjs';
import { subscribeMarkets } from './markets.mjs';
import { startReadiness } from './readiness.mjs';
import { executeSignal, sizingLeverage } from './execution.mjs';
import { clock } from '../strategy.mjs';

const [flag, duration] = process.argv.slice(2);
const seconds = Number(duration);
const checking = flag === '--check';
const continuous = flag === '--live' && duration === undefined;
if ((!checking && flag !== '--live') || (!continuous && (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 86400))) {
  throw Error('Usage: node src/darkex/live.mjs --check <seconds> or --live [seconds]');
}
const port = validPort(process.env.DARKEX_CDP_PORT ?? 18802);
mkdirSync('runtime', { recursive: true });
mkdirSync('journals/darkex', { recursive: true });
const lockPath = 'runtime/darkex-micro-' + port + '.lock';
const stopPath = 'runtime/darkex-stop';
if (existsSync(stopPath)) throw Error('Darkex stop file is present');
const lock = openSync(lockPath, 'wx');
const journal = 'journals/darkex/binance-darkex-' + (checking ? 'monitor-' : 'live-') + Date.now() + '.jsonl';
let venue, readiness, busy, fatal, draining = false, submitted = 0, closed = 0;
const controller = new AbortController();
const requestStop = () => { draining = true; };
process.on('message', message => { if (message === 'drain') requestStop(); });
process.once('SIGINT', requestStop);
process.once('SIGTERM', requestStop);
function emit(row) {
  if (row.event === 'order_dispatch') submitted++;
  if (row.event === 'order_abandoned' && row.phase === 'open') submitted--;
  if (row.event === 'flat_verified') closed++;
  appendFileSync(journal, JSON.stringify({ at: Date.now(), ...row }) + '\n');
}

session: try {
  venue = await connectVenue(port);
  const [{ shared }, catalog, state, orders, threshold] = await Promise.all([
    discoverSharedPerpetuals(), venue.call('catalog'), venue.call('account', { symbol: 'ETHUSDT' }),
    venue.call('open'), readJumpThreshold('config/darkex-jump-threshold.json'),
  ]);
  if (state.positions.length || state.openOrders.length || orders.length || state.available <= 0) {
    throw Error('Live startup requires a flat, funded account');
  }
  const rules = new Map(catalog.filter(p => shared.includes(p.symbol) && p.step > 0 &&
    Number.isInteger(p.decimals) && p.decimals >= 0 && p.decimals <= 12)
    .map(p => [p.symbol, { ...p, priceTick: 10 ** -p.decimals }]));
  const symbols = [...rules.keys()];
  if (!symbols.length) throw Error('No matching perpetual contracts');
  const detector = new ConfirmedJumpSignals({ confirmations: 1 });
  detector.setThreshold(threshold);
  const books = new Map(), references = new Map(), trades = new Set();
  const observations = new Set();
  function observeQuote(observation, book) {
    if (!book) return null;
    const { bid, ask, exchangeMs } = book;
    const crossed = observation.side === 'buy' ? ask <= observation.limit : bid >= observation.limit;
    return { bid, ask, exchangeMs, receivedAt: book.at.wallMs, crossed };
  }
  // Prime every symbol before subscribing. Signals during startup must never
  // be queued for later execution. --check exercises the same read-only path.
  readiness = startReadiness(venue, symbols);
  const warmupStarted = Date.now();
  let warming = true;
  readiness.warmed.then(() => { warming = false; });
  while (warming && !draining && !existsSync(stopPath)) {
    if (Date.now() - warmupStarted > 90000) throw Error('Darkex readiness sweep timed out');
    await delay(100);
  }
  if (draining || existsSync(stopPath)) {
    emit({ event: 'summary', ordersSubmitted: 0, tradesClosed: 0, unresolved: false });
    break session;
  }
  const initial = readiness.summary();
  emit({ event: 'readiness_checked', durationMs: Date.now() - warmupStarted, readiness: initial });
  if (!checking && !initial.ready) {
    throw Error('No Darkex pairs ready: ' + JSON.stringify(initial.blocked));
  }
  const end = continuous ? null : Date.now() + seconds * 1000;
  const expired = () => end !== null && Date.now() >= end;
  let bookUpdates = 0, tradeUpdates = 0, referenceBookUpdates = 0;
  function evaluate(symbol, at) {
    if (busy || draining || !detector.hasPendingConfirmation(symbol, at)) return;
    const rule = rules.get(symbol);
    const signal = detector.take(symbol, at, () => true);
    if (!signal) return;
    const plan = jumpLimit(signal, rule);
    if (!plan) return;
    const refresh = () => {
      const now = clock();
      if (draining || expired() || existsSync(stopPath) || !detector.canDispatch(signal, now)) return null;
      return plan;
    };
    const { prepared, reason } = readiness.inspect(symbol);
    if (!prepared || checking) {
      emit({ event: 'signal_skipped', symbol, side: signal.side, reason: reason ?? 'read_only_check',
        moveBps: signal.moveBps, gapBps: plan.gapBps });
      return;
    }
    readiness.invalidate(symbol);
    let observation;
    function journalOrder(row) {
      if (row.event === 'order_dispatch') {
        observation = { symbol, side: signal.side, limit: row.submittedPrice, updates: 0 };
        observations.add(observation);
      }
      if (observation && ['order_dispatch', 'cancel_dispatch', 'entry_terminal_observed'].includes(row.event)) {
        row.darkexQuote = observeQuote(observation, books.get(symbol));
      }
      if (observation && row.event === 'entry_terminal_observed') {
        observation.terminalObservedAt = Date.now();
        setTimeout(() => {
          observations.delete(observation);
          emit({ event: 'entry_quote_observation', signalId: signal.id, orderId: row.orderId, ...observation });
        }, 1000);
      }
      emit(row);
    }
    busy = executeSignal({ venue, signal, rule, plan, refresh, prepared, emit: journalOrder }).catch(error => {
      fatal = error.message;
      draining = true;
      emit({ event: 'execution_halted', symbol, reason: fatal });
      console.error(fatal);
    }).finally(() => {
      if (observation && !observation.terminalObservedAt) observations.delete(observation);
      readiness.invalidate(symbol);
      busy = null;
    });
  }
  emit({ event: 'startup', venue: 'Darkex', referenceVenue: 'Binance', mode: checking ? 'monitor' : 'live',
    symbols, tradingSymbols: checking ? [] : symbols, moveThresholdBps: threshold, minGapBps: ENTRY_GAP_BPS,
    entryPolicy: 'client_side_immediate_cancel', sides: ['buy', 'sell'], end, sizingLeverage,
    entryLeverage: sizingLeverage, sizing: { marginMinShare: 0.9, marginMaxShare: 0.9 } });
  console.log(JSON.stringify({ journal, pairs: symbols.length, readiness: initial,
    end: end === null ? null : new Date(end).toISOString() }));
  const stop = subscribeMarkets(symbols, {
    signal: controller.signal,
    book(symbol, book) {
      books.set(symbol, book);
      bookUpdates++;
      for (const observation of observations) {
        if (observation.symbol !== symbol) continue;
        observation.updates++;
        const key = observation.terminalObservedAt ? 'firstCrossAfterTerminalObservation' : 'firstCrossBeforeTerminalObservation';
        if (observation[key]) continue;
        const quote = observeQuote(observation, book);
        if (quote.crossed) observation[key] = quote;
      }
    },
    reference(symbol, book) { references.set(symbol, book); referenceBookUpdates++; },
    trade(symbol, trade) {
      trades.add(symbol);
      tradeUpdates++;
      detector.observe(symbol, trade);
      evaluate(symbol, trade.at);
    },
    down(symbol, feed) {
      if (feed === 'darkex') books.delete(symbol);
      if (feed === 'bookTicker') references.delete(symbol);
      if (feed === 'aggTrade') detector.invalidate(symbol);
    },
  });
  function heartbeat() {
    emit({ event: 'heartbeat', bookUpdates, referenceBookUpdates, tradeUpdates, ordersSubmitted: submitted,
      tradesClosed: closed, bookPairs: books.size, referencePairs: references.size, tradePairs: trades.size,
      readiness: readiness.summary(), confirmed: detector.stats.confirmed, tradingState: busy ? 'managing' : 'waiting' });
    bookUpdates = tradeUpdates = referenceBookUpdates = 0;
  }
  process.send?.('ready');
  const pulse = setInterval(heartbeat, 15000);
  try {
    while (!draining && !expired() && !existsSync(stopPath)) await delay(250);
  } finally {
    draining = true;
    clearInterval(pulse);
    controller.abort();
    stop();
    await busy;
    heartbeat();
    emit({ event: 'summary', ordersSubmitted: submitted, tradesClosed: closed, unresolved: Boolean(fatal) });
  }
} finally {
  if (process.connected) process.disconnect();
  await readiness?.stop();
  venue?.close();
  closeSync(lock);
  if (!fatal) unlinkSync(lockPath);
}
