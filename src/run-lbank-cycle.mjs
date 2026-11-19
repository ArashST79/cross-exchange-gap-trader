#!/usr/bin/env node
import {LbankCycleSignals} from './live/lbank-cycle-signals.mjs';
// Supervised multi-symbol live run. The execution gate is intentionally removed
// at the owner's explicit instruction. Trading is continuous: after each verified
// flat the runner keeps watching, with a 60 s gap between completed trades. Not for
// unattended use.
import { PriceWindows } from './live/price-window.mjs';
const priceWindows = new PriceWindows();
import { existsSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { Market, Strategy, clock } from './strategy.mjs';
import { discover } from './universe.mjs';
import { selectLiveMovers } from './live-movers.mjs';
import { scanHotCoins } from './scan-hot-coins.mjs';
import { readSchedule, saveSchedule, scheduledSlot } from './live/random-schedule.mjs';
import { DurableJournal } from './live/journal.mjs';
import { acquireLock } from './live/lock.mjs';
import { LbankFuturesBroker } from './live/lbank-broker.mjs';

if(process.env.LBANK_ENABLE_LIVE!=='1'){console.error('Set LBANK_ENABLE_LIVE=1 to explicitly enable the LBank cycle runner.');process.exit(1);}
if (existsSync('lbank-live.pause')) {
  console.error('LBank live trading is paused (lbank-live.pause).');
  process.exit(2);
}

process.env.CDP_HOST ??= '127.0.0.1';
process.env.CDP_PORT ??= '18800';
const { createLbankTransport } = await import('./live/lbank-transport.mjs');

const maxSeconds = Number(process.argv[2] ?? 0); // 0 = no deadline
// Legacy constructor field; live signals use the 80 bps LBank-cycle policy below.
const moveThresholdBps = Number(process.env.LIVE_MOVE_BPS ?? 100);
const started = Date.now();
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const journalPath = 'live-multi-orders-' + stamp + '.jsonl';
const resultPath = 'live-multi-result-' + stamp + '.json';
const lock = await acquireLock('live-multi.lock');
const durable = await new DurableJournal(journalPath).open();
// A silent exit while an order is in flight is the worst failure mode. The
// keep-alive holds the event loop open, and any exit without a written summary
// is forced to a non-zero code so supervision can see it.
const keepAlive = setInterval(() => {}, 15000);
let summaryWritten = false;
process.on('exit', code => {
  if (!summaryWritten) {
    console.error('live-multi: exit_without_summary code=' + code);
    process.exitCode = 1;
  }
});
console.error('live-multi: lock+journal ready');
await scanHotCoins();
const universe = await discover();
console.error('live-multi: universe loaded');
const savedPairs = universe.frozen.filter(row => row.compatible && row.lbank?.volumeMultiple === 1);
if (savedPairs.length !== 35) throw Error('expected_35_pairs');
const RANDOM_PAIRS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'];
let movers = await selectLiveMovers(universe);
const pairs = [...savedPairs, ...movers];
const scheduledOnly = universe.discovery.filter(row => RANDOM_PAIRS.includes(row.symbol) &&
  row.lbank?.volumeMultiple === 1 && !pairs.some(pair => pair.symbol === row.symbol));
pairs.push(...scheduledOnly);
const scheduledOnlySymbols = new Set(scheduledOnly.map(row => row.symbol));
const symbols = pairs.map(row => row.symbol);
console.error('live-multi: movers selected ' + movers.map(pair => pair.symbol).join(','));

const authorization = {
  approved: true,
  approvalId: 'owner-multi-' + stamp,
  operator: 'gateway-owner',
  // Notional follows margin x leverage: 60-90% of balance at 20x. The cap must sit
  // above that or every entry becomes a sizing halt.
  scope: { symbols: [...symbols], maxOrderNotionalUsdt: 100000, maxBaseQuantity: 1e9,
    maxTotalNotionalUsdt: 100000, leveragePolicy: 'accept_current' },
  grants: { submitOrders: true, cancelOrders: true, setLeverage: true, transferFunds: false },
  execution: { slippageBps: 10 },
  exit: { holdMsMin: 3000, holdMsMax: 5000 },
};

const market = new Market();
const stop = new AbortController();
const sockets = new Set();
const timers = new Set();
const pending = new Set();
let success = false, failure = null, entrySeen = false, submitted = false, haltedReason = null;
let completedTrades = 0, lastFlatAt = null, haltToken = 0;
// True while the account may hold a position we cannot fully explain. The process
// must stay alive in that state: exiting leaves an unmanaged position behind.
let exposureUnknown = false;
// Hoisted to module scope: the halt watchdog in tap() referenced this before it was
// declared inside the startup try block, throwing ReferenceError and killing the
// process ~12s after any halt while exposure was still being managed.
let strategyRef = null;
let cycleSignalRef = null;
let fillRow = null, flatRow = null;
let balance = null;
let rotationPending = false;
let rotationTimer;
let rotationWork;
const feeds = Object.fromEntries(symbols.map(s => [s, { binance: 0, binanceBook: 0, lbank: 0,
  binanceAt: null, lbankAt: null, binanceExchangeMs: null, lbankExchangeMs: null, invalid: 0 }]));
const loopDelay = monitorEventLoopDelay({ resolution: 20 });
loopDelay.enable();
function feedDiagnostics(symbol) {
  const feed = feeds[symbol];
  if (!feed) return null;
  const now = Date.now();
  return {
    lastLbankMessageAgeMs: feed.lbankMessageAt ? now - feed.lbankMessageAt : null,
    lastLbankAcceptedAgeMs: feed.lbankAt ? now - feed.lbankAt : null,
    lastLbankWireLagMs: feed.lbankWireLagMs ?? null,
    lbankMessages: feed.lbankMessages ?? 0,
    lbankAccepted: feed.lbank,
    lbankRejected: feed.rejectReasons ?? {},
    lastBinanceTradeAgeMs: feed.binanceAt ? now - feed.binanceAt : null,
    lastBinanceTradeWireLagMs: feed.binanceWireLagMs ?? null,
    lastBinanceBookAgeMs: feed.binanceBookAt ? now - feed.binanceBookAt : null,
    lastBinanceBookWireLagMs: feed.binanceBookWireLagMs ?? null,
    eventLoopP99Ms: loopDelay.percentile(99) / 1e6,
    eventLoopMaxMs: loopDelay.max / 1e6,
  };
}

async function tap(row) {
  priceWindows.event(row);
  if (row.event === 'signal') row = { ...row, feedDiagnostics: feedDiagnostics(row.signal.symbol) };
  await durable.append(row);
  if (row.event === 'signal') {
    console.error('signal ' + row.signal.symbol + ' ' + row.signal.side + ' ' +
      (row.disposition ?? '') + ' gap=' + (row.quote?.directionalGapBps ?? 'null'));
  }
  if (row.event === 'order_send_attempt') submitted = true;
  if (row.event === 'order_fill' && row.phase === 'open') { entrySeen = true; fillRow = row; }
  if (row.event === 'flat_verified' || (row.event === 'flat_verified_recovery' && row.hadExposure === true)) {
    flatRow = row; completedTrades++; lastFlatAt = Date.now(); exposureUnknown = false;
    haltToken++;
    console.error('trade_completed count=' + completedTrades + ' event=' + row.event);
    await refreshMargin('confirmed_close');
  }
  if (row.event === 'flat_after_unfilled_entry') {
    haltToken++;
    haltedReason = null;
    console.error('unfilled entry; continuing');
  }
  if (row.event === 'exposure_unknown') {
    // Never end the run while a position may exist: an unmanaged position is far
    // worse than a blocked bot. Entries stay blocked; the strategy keeps trying to
    // close. Only a flat account lets the process exit.
    console.error('exposure_unknown: ' + (row.reason ?? 'unknown') + ' - holding process open');
    exposureUnknown = true;
    haltedReason = row.reason ?? 'exposure_unknown';
  }
  if (row.event === 'halted') {
    haltedReason = row.reason ?? 'halted';
    // A pre-submit halt can still be followed by flat_after_unfilled_entry.
    // Only abort if no recovery resolves it within 3 s.
    const token = ++haltToken;
    // Never kill the process while exposure is being managed: an earlier build did
    // that 12 s after a halt and left a live position with no owner.
    const check = (attempt) => {
      setTimeout(() => {
        try {
          if (token !== haltToken || stop.signal.aborted || failure !== null) return;
          if (exposureUnknown === true) return;   // position may exist: never abort
          if (strategyRef?.managing === true) {
            // No cap: stopping the process here is what leaves a position with no
            // owner. Keep checking until management resolves or the account is flat.
            if (attempt % 12 === 0) console.error('halt: still managing (attempt ' + attempt + '); continuing');
            check(attempt + 1);
            return;
          }
          failure = haltedReason;
          console.error('halt unresolved; stopping');
          stop.abort();
        } catch (error) {
          // A bug in this watchdog must never kill a run that may hold a position.
          console.error('halt watchdog error: ' + String(error?.message ?? error));
        }
      }, attempt === 0 ? 12000 : 5000);
    };
    check(0);
  }
}

const transport = await createLbankTransport();
async function refreshMargin(reason) {
  const previousBalance = balance;
  balance = null;
  // Let LBank's balance panel receive the update after venue-confirmed flatness.
  if (reason === 'confirmed_close') await new Promise(resolve => setTimeout(resolve, 750));
  let refreshed = null;
  try { refreshed = await transport.marginBalance(); }
  catch (error) { console.error('live-multi: margin refresh failed ' + error.message); }
  if (!Number.isFinite(refreshed) || refreshed <= 0) {
    if (reason === 'confirmed_close') {
      await durable.append({ event: 'margin_refresh_unavailable', reason, previousBalance });
    }
    return false;
  }
  await durable.append({ event: 'margin_balance_refreshed', reason, previousBalance, balance: refreshed });
  balance = refreshed;
  return true;
}
console.error('live-multi: transport created');
let broker;
let ruleRefreshTimer;
let ruleRefresh;
try {
  await transport.warm();
  console.error('live-multi: transport warm');
  broker = new LbankFuturesBroker({ transport, journal: tap, authorization,
    volumeMultiple: 1, entryFillGraceMs: 800,
    venueSymbols: new Map(pairs.map(pair => [pair.symbol, pair.lbank.symbol])) });
  console.error('live-multi: broker ready');
  const startup = await broker.account(pairs[0].symbol);
  if (startup.flat !== true || startup.openOrderCount !== 0) {
    throw new Error('account_not_flat_at_startup');
  }
  console.error('live-multi: startup flat verified');
  if (!await refreshMargin('startup')) throw new Error('margin_balance_unavailable');
  console.error('live-multi: margin balance ' + balance);
  const leverageReady = new Set();
  for (const pair of pairs) {
    try { await broker.setLeverage(pair.symbol, 20); leverageReady.add(pair.symbol); }
    catch { console.error('live-multi: leverage_set_failed ' + pair.symbol); }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  console.error('live-multi: leverage ready ' + leverageReady.size + '/' + pairs.length);
  // Instrument rules are static for the session. Warm the cache at startup so a
  // signal never pays for a rules round trip on the dispatch path.
  let rulesReady = 0;
  const rulesMissing = [];
  // Wider spacing: a 60 ms burst made the signed page fail evaluation on several
  // symbols, which looked like unsupported instruments but was contention.
  for (const pass of [220, 400, 700]) {
    for (const pair of pairs) {
      if (broker.rulesCache?.has?.(pair.symbol)) continue;
      try { await broker.rules(pair.symbol); }
      catch (error) { rulesMissing.push(pair.symbol + ':' + String(error?.message ?? error).slice(0, 40)); }
      await new Promise(resolve => setTimeout(resolve, pass));
    }
    rulesReady = pairs.filter(pair => broker.rulesCache?.has?.(pair.symbol)).length;
    if (rulesReady === pairs.length) break;
  }
  const stillMissing = pairs.filter(pair => !broker.rulesCache?.has?.(pair.symbol)).map(pair => pair.symbol);
  console.error('live-multi: rules cached ' + rulesReady + '/' + pairs.length +
    (stillMissing.length ? ' missing=' + stillMissing.join(',') : ''));
  // Owner rule: margin per trade is 60%-90% of the BALANCE (not of a fraction of
  // it). At 20x that is a large position, so the stop and the 10 s window matter.
  // Margin rule, in order of precedence:
  //   1. 60-90% of balance, but never more than 500 USDT per trade;
  //   2. if that band would start above 500, draw uniformly from 100-500 instead.
  const MARGIN_CAP_USDT = 500;
  const MARGIN_CAP_FLOOR_USDT = 100;
  const marginPlan = () => {
    if (!(balance > 0)) return null;
    const max = balance * 0.90;
    const min = balance * 0.60;
    if (min > MARGIN_CAP_USDT) return { minUsdt: MARGIN_CAP_FLOOR_USDT, maxUsdt: MARGIN_CAP_USDT, leverage: 20 };
    return { minUsdt: min, maxUsdt: Math.min(max, MARGIN_CAP_USDT), leverage: 20 };
  };
  strategyRef = null;
  const strategy = new Strategy({ market, broker, journal: tap, now: clock,
    moveThresholdBps, globalCooldownMs: 60000, pairCooldownMs: 60000, minAttemptGapMs: 20000,
    canEnter: signal => !rotationPending && balance > 0 && !scheduledOnlySymbols.has(signal.symbol) &&
      leverageReady.has(signal.symbol) && broker.rulesCache.has(signal.symbol),
    risk: { maxNotionalUsdt: 100000, marginPlan,
      maxBaseQuantity: 1e9, slippageBps: 10,
      holdMsMin: 3000, holdMsMax: 5000, leveragePolicy: 'accept_current', leverage: null,
      maxHoldMinMs: 300000, maxHoldMaxMs: 1200000, emergencySlippageBps: 30, feeRate: 0.0006,
      signalMode: 'lbank_cycle', entryPricing: 'binance_jump', exitGapMode: 'random', cycleEntry: true, cycleRetries: true, retryOnCancelAck: true,
      requireDepth: true } });
  strategyRef = strategy;
  cycleSignalRef=new LbankCycleSignals({market,cycleClock:strategy.cycleClock,now:clock,onSignal:signal=>{
    if(stop.signal.aborted)return;
    const work=strategy.onSignal(signal);pending.add(work);
    work.catch(error=>{failure='dispatch_error';stop.abort();}).finally(()=>pending.delete(work));
  }});
  strategy.cycleSignals=cycleSignalRef;
  // The startup check just proved flat with zero open orders: that is the only
  // point at which local exposure knowledge may be seeded from the venue.
  strategy.markExposureReady('startup_flat_verified');
  await durable.append({event:'entry_signal_policy',signalMode:'lbank_cycle',thresholdBps:80,leadMs:200,baseline:'latest Binance trade known at each received LBank book update',decision:'next predicted LBank public update minus 200ms',retryEligibility:'original_cycle_baseline_80bps_and_gap'});

  const socketTimers = new Set();
  function connection(url, label, onFrame, onDown, onOpen, delay = 0) {
    let failures = 0;
    let disposed = false;
    let currentSocket;
    const localTimers = new Set();
    let ping;
    const schedule = ms => { const t = setTimeout(() => { socketTimers.delete(t); localTimers.delete(t); connect(); }, ms); socketTimers.add(t); localTimers.add(t); };
    function connect() {
      if (stop.signal.aborted || disposed) return;
      const ws = new WebSocket(url);
      sockets.add(ws);
      currentSocket = ws;
      ws.binaryType = 'arraybuffer';
      ping = onOpen ? setInterval(() => { if (ws.readyState === WebSocket.OPEN) ws.send('ping'); }, 15000) : null;
      ws.addEventListener('open', () => { if (!stop.signal.aborted && !disposed) onOpen?.(ws); });
      ws.addEventListener('message', event => {
        if (stop.signal.aborted || disposed) return;
        try { if (onFrame(event.data, clock(), ws)) failures = 0; }
        catch (error) {
          console.error('feed parser error ' + label + ' ' + error.message);
          onDown();
        }
      });
      ws.addEventListener('close', event => {
        clearInterval(ping); sockets.delete(ws);
        if (!stop.signal.aborted && !disposed) {
          // A dropped feed means the local exposure knowledge can no longer be
          // trusted: block entries until LBank confirms the account again.
          strategyRef?.markExposureUnknown('feed_disconnected:' + label);
          onDown();
          schedule(Math.min(30000, 1000 * 2 ** Math.min(failures++, 5)));
        }
      });
      ws.addEventListener('error', () => { if (!stop.signal.aborted && !disposed) onDown(); });
    }
    connect();
    return () => {
      disposed = true;
      clearInterval(ping);
      for (const timer of localTimers) { clearTimeout(timer); socketTimers.delete(timer); }
      currentSocket?.close();
    };
  }

  function subscribePairs(groupPairs) {
    const disposers = [];
    const groupSymbols = groupPairs.map(pair => pair.symbol);
    const connectionForGroup = (...args) => disposers.push(connection(...args));
  const binanceSymbols = new Map(groupPairs.map(row => [row.binance.symbol, row.symbol]));
  // Top of book from Binance is required by the exit policy: long compares LBank
  // bid against Binance bid, short compares LBank ask against Binance ask.
  const tickerStreams = groupPairs.map(row => encodeURIComponent(row.binance.symbol.toLowerCase()) + '@bookTicker').join('/');
  // bookTicker is NOT delivered on the /market/stream prefix (aggTrade is). The
  // canonical /stream path does deliver it; verified by probing both.
  connectionForGroup('wss://fstream.binance.com/stream?streams=' + tickerStreams, 'binanceBook', (raw, at) => {
    const d = JSON.parse(raw).data;
    const symbol = binanceSymbols.get(d?.s);
    if (!symbol) return false;
    const bid = Number(d.b), ask = Number(d.a);
    if (!(bid > 0) || !(ask > 0) || bid >= ask) throw Error('invalid_binance_book');
    if (!Number.isFinite(Number(d.E))) return false;
    market.push(symbol, 'binanceBook', { at, bid, ask,
      bidQty: Number(d.B), askQty: Number(d.A), exchangeMs: Number(d.E), updateId: d.u });
    feeds[symbol].binanceBook++;
    feeds[symbol].binanceBookAt = at.wallMs;
    feeds[symbol].binanceBookWireLagMs = at.wallMs - Number(d.E);
    return true;
  }, () => { for (const symbol of groupSymbols) { market.invalidate(symbol, 'binanceBook'); } });
  const streams = groupPairs.map(row => encodeURIComponent(row.binance.symbol.toLowerCase()) + '@aggTrade').join('/');
  connectionForGroup('wss://fstream.binance.com/market/stream?streams=' + streams, 'binance', (raw, at) => {
    const d = JSON.parse(raw).data;
    const symbol = binanceSymbols.get(d?.s);
    if (d?.e !== 'aggTrade' || !symbol) return false;
    const price = Number(d.p);
    if (!Number.isFinite(price) || price <= 0 || ![d.a, d.E, d.T].every(Number.isSafeInteger)) throw Error('invalid_trade');
    feeds[symbol].binance++; feeds[symbol].binanceAt = at.wallMs; feeds[symbol].binanceExchangeMs = d.T;
    feeds[symbol].binanceWireLagMs = at.wallMs - d.E;
    priceWindows.push({venue: 'binance',symbol,kind: 'trade',receiptMs: at.wallMs,exchangeMs:d.T,eventMs:d.E,price,quantity:Number(d.q),aggregateId:d.a});
    const work = strategy.trade(symbol, { at, price, exchangeMs: d.T, eventMs: d.E, id: d.a });
    pending.add(work);
    work.catch(error => { failure = 'dispatch_error'; stop.abort(); }).finally(() => pending.delete(work));
    return true;
  }, () => {
    for (const symbol of groupSymbols) { feeds[symbol].binanceAt = null; market.invalidate(symbol, 'binance'); strategy.signals.invalidate(symbol); cycleSignalRef?.invalidate(symbol); }
  });

  const context = '{"bvc":"202","isUsd":1}';
  for (const [index, pair] of groupPairs.entries()) {
    const { symbol, lbank: { symbol: exchangeSymbol } } = pair;
    let instrumentKey = null, lastExchangeMs = 0;
    const subscribe = (ws, x, i) => ws.send(JSON.stringify({ x, y: String(x * 1000000000 + 1),
      a: { i }, e: context, z: 1 }));
    connectionForGroup('wss://uuws.rerrkvifj.com/ws/v3?ws_schema=3', 'lbank:' + symbol, (raw, at, ws) => {
      const value = typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8');
      if (value === 'pong' || value === '"pong"') return false;
      let d; try { d = JSON.parse(value); } catch { d = JSON.parse(Buffer.from(value, 'base64').toString('utf8')); }
      if (!instrumentKey && d?.x === 23) {
        const instrument = d.d?.find(item => item.a === exchangeSymbol);
        if (instrument && Number(instrument.c) > 0 && Number.isFinite(Number(instrument.c))) {
          const precision = String(instrument.c).replace(/e(-?)0+(\d+)/, 'e$1$2');
          instrumentKey = exchangeSymbol + '_' + precision + '_25';
          subscribe(ws, 3, instrumentKey);
        }
      }
      if (!instrumentKey || d?.x !== 3) return false;
      const feed = feeds[symbol];
      feed.lbankMessages = (feed.lbankMessages ?? 0) + 1;
      const gapMs = feed.lbankMessageAt ? at.wallMs - feed.lbankMessageAt : 0;
      feed.lbankMaxMessageGapMs = Math.max(feed.lbankMaxMessageGapMs ?? 0, gapMs);
      feed.lbankMessageAt = at.wallMs;
      const reject = reason => {
        feed.rejectReasons ??= {};
        feed.rejectReasons[reason] = (feed.rejectReasons[reason] ?? 0) + 1;
        feed.invalid++;
        feed.lbankAt = null;
        market.invalidate(symbol, 'lbank', at);
        return false;
      };
      const valid = rows => Array.isArray(rows) && rows.length === 25 && rows.every(item =>
        Array.isArray(item) && item.length === 2 && item.every(x => Number.isFinite(Number(x)) && Number(x) > 0)) &&
        new Set(rows.map(item => Number(item[0]))).size === 25;
      const exchangeMs = Number(d.w);
      feed.lbankWireLagMs = Number.isFinite(exchangeMs) ? at.wallMs - exchangeMs : null;
      if (![3, 4].includes(d.z)) return reject('message_kind');
      if (!valid(d.b) || !valid(d.s)) return reject('depth_format');
      if (!Number.isSafeInteger(exchangeMs) || exchangeMs <= 0) return reject('invalid_timestamp');
      if (exchangeMs < lastExchangeMs) return reject('out_of_order');
      if (at.wallMs - exchangeMs > 750) return reject('old_exchange_timestamp');
      if (exchangeMs - at.wallMs > 500) return reject('future_exchange_timestamp');
      const bid = Math.max(...d.b.map(item => Number(item[0])));
      const ask = Math.min(...d.s.map(item => Number(item[0])));
      if (bid >= ask) return reject('crossed_book');
      const levels = (rows, side) => rows.map(([price, quantity]) => [Number(price), Number(quantity) * 1])
        .sort((a, b) => side * (a[0] - b[0]));
      lastExchangeMs = exchangeMs;
      feeds[symbol].lbank++; feeds[symbol].lbankAt = at.wallMs; feeds[symbol].lbankExchangeMs = exchangeMs;
      priceWindows.push({venue:'lbank',symbol,kind:'depth',receiptMs:at.wallMs,exchangeMs,bid,ask,bids:levels(d.b,-1),asks:levels(d.s,1)});
      const cycleObservation=strategy.cycleClock.observe(symbol,exchangeMs,at.wallMs);
      if(cycleObservation)void tap(cycleObservation).catch(error=>console.error('cycle observation journal failed '+error.message));
      market.push(symbol, 'lbank', { at, bid, ask, exchangeMs, levels: { bids: levels(d.b, -1), asks: levels(d.s, 1) } });
      cycleSignalRef.start(symbol,exchangeMs,at.wallMs);
      return true;
    }, () => {
      strategy.cycleClock.invalidate(symbol);cycleSignalRef?.invalidate(symbol);
      instrumentKey = null; lastExchangeMs = 0; feeds[symbol].lbankAt = null; market.invalidate(symbol, 'lbank');
    }, ws => { instrumentKey = null; lastExchangeMs = 0; subscribe(ws, 23, exchangeSymbol); }, index * 120);
  }

    return () => { for (const dispose of disposers) dispose(); };
  }
  let disposeFeeds = subscribePairs(pairs);

  console.error('live-multi: feeds started');
  const rotationIntervalMs = 20 * 60_000;
  let nextRotationAt = Date.now() + rotationIntervalMs;
  await durable.append({ event: 'universe_rotated', symbols: [...symbols],
    tradingSymbols: symbols.filter(symbol => leverageReady.has(symbol) && !scheduledOnlySymbols.has(symbol)),
    movers: { symbols: movers.map(pair => pair.symbol) }, nextRotationAt });
  rotationTimer = setInterval(() => {
    if (stop.signal.aborted || rotationWork ||
        (Date.now() < nextRotationAt && !existsSync('live-rotation.request'))) return;
    rotationWork = (async () => {
      await unlink('live-rotation.request').catch(error => { if (error.code !== 'ENOENT') throw error; });
      await scanHotCoins();
      const latestUniverse = await discover();
      const freshMovers = await selectLiveMovers(latestUniverse);
      if (!freshMovers.length) throw Error('fresh_movers_unavailable');
      const nextPairs = [...savedPairs, ...freshMovers];
      const nextScheduledOnly = latestUniverse.discovery.filter(pair => RANDOM_PAIRS.includes(pair.symbol) &&
        pair.lbank?.volumeMultiple === 1 && !nextPairs.some(item => item.symbol === pair.symbol));
      nextPairs.push(...nextScheduledOnly);
      const before = new Set(symbols);
      const after = new Set(nextPairs.map(pair => pair.symbol));
      const same = before.size === after.size && [...before].every(symbol => after.has(symbol));
      nextRotationAt = Date.now() + rotationIntervalMs;
      if (same) {
        await durable.append({ event: 'universe_rotated', symbols: [...symbols],
          tradingSymbols: symbols.filter(symbol => leverageReady.has(symbol) && !scheduledOnlySymbols.has(symbol)),
          movers: { symbols: freshMovers.map(pair => pair.symbol) }, nextRotationAt });
        return;
      }
      rotationPending = true;
      await durable.append({ event: 'universe_rotation_waiting', nextSymbols: [...after], nextRotationAt });
      while (!stop.signal.aborted && (strategy.busy || checkingSchedule)) {
        await new Promise(resolve => setTimeout(resolve, 500));
      }
      if (stop.signal.aborted) return;
      const account = await broker.account('BTCUSDT');
      if (account.flat !== true || account.openOrderCount !== 0) throw Error('rotation_account_not_flat');
      await ruleRefresh;
      for (const pair of nextPairs) {
        if (!before.has(pair.symbol)) {
          authorization.scope.symbols.push(pair.symbol);
          broker.venueSymbols.set(pair.symbol, pair.lbank.symbol);
          feeds[pair.symbol] = { binance: 0, binanceBook: 0, lbank: 0,
            binanceAt: null, lbankAt: null, binanceExchangeMs: null, lbankExchangeMs: null, invalid: 0 };
          try {
            await broker.setLeverage(pair.symbol, 20);
            await broker.rules(pair.symbol, { refresh: true });
            leverageReady.add(pair.symbol);
          } catch (error) {
            leverageReady.delete(pair.symbol);
            console.error('rotation setup failed ' + pair.symbol + ' ' + error.message);
          }
          await new Promise(resolve => setTimeout(resolve, 220));
        }
      }
      disposeFeeds();
      for (const symbol of new Set([...symbols, ...after])) {
        market.invalidate(symbol, 'binance');
        market.invalidate(symbol, 'binanceBook');
        market.invalidate(symbol, 'lbank');
        strategy.signals.invalidate(symbol);cycleSignalRef?.invalidate(symbol);strategy.cycleClock.invalidate(symbol);
        if (feeds[symbol]) { feeds[symbol].binanceAt = null; feeds[symbol].lbankAt = null; }
      }
      const removed = symbols.filter(symbol => !after.has(symbol));
      symbols.splice(0, symbols.length, ...after);
      authorization.scope.symbols.splice(0, authorization.scope.symbols.length, ...after);
      pairs.splice(0, pairs.length, ...nextPairs);
      scheduledOnlySymbols.clear();
      for (const pair of nextScheduledOnly) scheduledOnlySymbols.add(pair.symbol);
      for (const symbol of removed) {
        leverageReady.delete(symbol);
        broker.rulesCache.delete(symbol);
        broker.venueSymbols.delete(symbol);
        delete feeds[symbol];
      }
      movers = freshMovers;
      disposeFeeds = subscribePairs(pairs);
      await durable.append({ event: 'universe_rotated', symbols: [...symbols],
        tradingSymbols: symbols.filter(symbol => leverageReady.has(symbol) && !scheduledOnlySymbols.has(symbol)),
        added: symbols.filter(symbol => !before.has(symbol)), removed,
        movers: { symbols: movers.map(pair => pair.symbol) }, nextRotationAt });
      console.error('live-multi: rotated ' + symbols.length + ' pairs');
    })().catch(async error => {
      nextRotationAt = Date.now() + 60_000;
      console.error('rotation deferred ' + error.message);
      await durable.append({ event: 'universe_refresh_failed', reason: error.message, nextRotationAt });
    }).finally(() => { rotationPending = false; rotationWork = null; });
  }, 1000).unref();

  let refreshIndex = 0;
  ruleRefreshTimer = setInterval(() => {
    if (stop.signal.aborted || rotationPending || strategy.busy || ruleRefresh) return;
    if (!(balance > 0)) {
      ruleRefresh = refreshMargin('retry')
        .catch(error => console.error('live-multi: margin retry failed ' + error.message))
        .finally(() => { ruleRefresh = null; });
      return;
    }
    for (let offset = 0; offset < symbols.length; offset++) {
      const index = (refreshIndex + offset) % symbols.length;
      const symbol = symbols[index];
      const cached = broker.rulesCache.get(symbol);
      if (!leverageReady.has(symbol) || !cached || clock().wallMs - cached.at < 120000) continue;
      refreshIndex = (index + 1) % symbols.length;
      ruleRefresh = broker.rules(symbol, { refresh: true })
        .catch(error => console.error('live-multi: rule refresh failed ' + symbol + ' ' + error.message))
        .finally(() => { ruleRefresh = null; });
      break;
    }
  }, 2500).unref();
  // Occasional random position on a major pair, alongside the signal-driven run.
  // It obeys the same one-position-at-a-time rule: it only acts while the strategy
  // is ready and idle, and the signal path is blocked while it holds.
  const schedulePath = 'random-trade-schedule.json';
  let slot = await readSchedule(schedulePath);
  let checkingSchedule = false;
  const randomTimer = setInterval(async () => {
    if (checkingSchedule || stop.signal.aborted) return;
    checkingSchedule = true;
    try {
      const now = Date.now();
      const current = scheduledSlot(slot, now);
      if (current !== slot) {
        await saveSchedule(schedulePath, current);
        slot = current;
        await durable.append({ event: 'random_slot_scheduled', windowStart: slot.windowStart, scheduledAt: slot.at });
        console.error('random_entry scheduled ' + new Date(slot.at).toISOString());
      }
      if (rotationPending || slot.attempted || now < slot.at || !(balance > 0) || !strategyRef ||
          strategyRef.busy || strategyRef.halted || strategyRef.entriesBlocked ||
          strategyRef.exposureState !== 'ready') return;
      const eligible = RANDOM_PAIRS.filter(symbol => leverageReady.has(symbol) && broker.rulesCache.has(symbol));
      if (!eligible.length) return;
      const symbol = eligible[Math.floor(Math.random() * eligible.length)];
      const orderKind = Math.random() < 0.5 ? 'market' : 'ioc';
      const claimed = { ...slot, attempted: true };
      await saveSchedule(schedulePath, claimed);
      slot = claimed;
      if (stop.signal.aborted || scheduledSlot(slot, Date.now()) !== slot) return;
      console.error('random_entry ' + symbol + ' ' + orderKind);
      const result = await strategyRef.randomEntry({ symbol, orderKind });
      console.error('random_entry_result ' + JSON.stringify(result));
    } catch (error) {
      console.error('random_entry_error ' + String(error?.message ?? error));
    } finally {
      checkingSchedule = false;
    }
  }, 1000);
  const heartbeat = setInterval(() => {
    const b = Object.values(feeds).reduce((sum, f) => sum + f.binance, 0);
    const l = Object.values(feeds).reduce((sum, f) => sum + f.lbank, 0);
    const bb = Object.values(feeds).reduce((sum, f) => sum + f.binanceBook, 0);
    console.error('hb binanceFrames=' + b + ' binanceBookFrames=' + bb + ' lbankFrames=' + l +
      ' elapsedMs=' + (Date.now() - started));
    void durable.append({ event: 'feed_health', cycleSignals:cycleSignalRef?.stats,
      symbols: Object.fromEntries(symbols.map(symbol => [symbol, feedDiagnostics(symbol)])) })
      .catch(error => console.error('feed health journal failed ' + error.message));
    loopDelay.reset();
  }, 30000);
  const deadline = maxSeconds > 0 ? started + maxSeconds * 1000 : Infinity;
  while (!stop.signal.aborted && Date.now() < deadline) await new Promise(r => setTimeout(r, 250));
  cycleSignalRef?.dispose();
  clearInterval(rotationTimer);
  await rotationWork;
  clearInterval(ruleRefreshTimer);
  await ruleRefresh;
  await new Promise(r => setTimeout(r, 1500));
  clearInterval(heartbeat);
  loopDelay.disable();
  clearInterval(randomTimer);
  // Verify the account is genuinely flat before claiming success. A dispatch
  // error must never be masked by an earlier completed trade.
  let finalAccount = null;
  for (let attempt = 0; attempt < 4 && finalAccount === null; attempt++) {
    try { finalAccount = await broker.account(pairs[0].symbol); }
    catch { if (attempt < 3) await new Promise(r => setTimeout(r, 600 * (attempt + 1))); }
  }
  // A cancel and the open-order list can disagree for a beat. Re-check a bounded
  // number of times before declaring exposure at exit.
  for (let attempt = 0; attempt < 3 && finalAccount && finalAccount.openOrderCount !== 0; attempt++) {
    await new Promise(r => setTimeout(r, 800));
    try { finalAccount = await broker.account(pairs[0].symbol); } catch { /* keep last reading */ }
  }
  if (finalAccount === null) failure = failure ?? 'final_account_unverified';
  else if (finalAccount.flat !== true || finalAccount.openOrderCount !== 0) failure = 'exposure_at_exit';
  success = completedTrades > 0 && failure === null;
  if (!success && failure === null) failure = 'no_trade_before_deadline';
  for (const t of socketTimers) clearTimeout(t);
  for (const ws of sockets) { try { ws.close(); } catch {} }
  await Promise.allSettled([...pending]);
  const summary = { mode: 'live_multi_supervised', gate: 'removed_by_owner', startedAt: started,
    finishedAt: Date.now(), elapsedMs: Date.now() - started, pairs: symbols.length,
    success, failure, haltedReason, entrySeen, fill: fillRow, moveThresholdBps,
    completedTrades, lastFlatAt, balance,
    marginRange: marginPlan(),
    leverageReady: leverageReady.size,
    flat: flatRow, finalAccount, journal: journalPath, authorization: { approvalId: authorization.approvalId,
      symbols: symbols.length, maxOrderNotionalUsdt: authorization.scope.maxOrderNotionalUsdt,
      moveThresholdBps, leveragePolicy: authorization.scope.leveragePolicy,
      holdMsMin: authorization.exit.holdMsMin, holdMsMax: authorization.exit.holdMsMax } };
  await durable.append({ event: 'live_multi_summary', ...summary });
  summaryWritten = true;
  clearInterval(keepAlive);
  await durable.close();
  const { writeFile } = await import('node:fs/promises');
  await writeFile(resultPath, JSON.stringify(summary, null, 2) + '\n');
  console.log(JSON.stringify(summary, null, 2));
  await lock.release();
  await transport.close();
  process.exitCode = success ? 0 : 1;
} catch (error) {
  cycleSignalRef?.dispose();
  loopDelay.disable();
  clearInterval(rotationTimer);
  await rotationWork;
  clearInterval(ruleRefreshTimer);
  await ruleRefresh;
  console.error(JSON.stringify({ failed: true, reason: String(error?.message ?? error) }));
  clearInterval(keepAlive);
  try { await durable.close(); } catch {}
  try { await lock.release(); } catch {}
  try { await transport.close(); } catch {}
  process.exitCode = 1;
}
