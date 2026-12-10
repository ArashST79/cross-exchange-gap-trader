import { createWriteStream, existsSync } from 'node:fs';
import { readFile, writeFile, unlink } from 'node:fs/promises';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { clock, Market, Signals } from './strategy.mjs';
import { BITUNIX_MIN_GAP_BPS, normalizeBook, planEntry, validateUniverse } from './bitunix/market.mjs';
import { checkAccount } from './bitunix/account-check.mjs';
import { accountExposure, BITUNIX_ACTION_JITTER_MS, BITUNIX_GTC_CANCEL_MS, BITUNIX_STOP_BPS,
  drawActionDelayMs, drawOrderValue, planLiveEntry, planScheduledEntry, readLeverage, readSizingBalance, savedSizing, tradeOnce } from './bitunix/live.mjs';
import { acquireLock } from './live/lock.mjs';
import { drawScheduledTrade, openEntrySchedule, SCHEDULED_ENTRY } from './scheduled-entry.mjs';

const args = process.argv.slice(2);
const scheduledEnabled = args.length === 2 && args[0] === '--live-all' && args[1] === '--scheduled';
const [mode = '0', liveSymbol, quantityArg, ...extra] = scheduledEnabled ? args.slice(0, 1) : args;
const liveAll = mode === '--live-all';
const live = mode === '--live' || liveAll;
const lockPath = new URL('./bitunix/bitunix-live.lock', import.meta.url);
const stopPath = token => new URL('./bitunix/bitunix-live-' + token + '.stop', import.meta.url);
if (extra.length || (mode === '--live' ? liveSymbol !== 'ETHUSDT' || !/^\d+(\.\d+)?$/.test(quantityArg ?? '') : liveSymbol !== undefined)) {
  throw Error('usage: node run-bitunix.mjs [seconds | --check-account | --live ETHUSDT base-quantity | --live-all [--scheduled] | --stop-live]');
}
if (mode === '--stop-live') {
  const { pid, token } = JSON.parse(await readFile(lockPath, 'utf8'));
  if (typeof token !== 'string' || !/^[0-9a-f-]{36}$/.test(token)) throw Error('invalid live lock');
  process.kill(pid, 0);
  await writeFile(stopPath(token), '');
  console.log(JSON.stringify({ event: 'stop_requested', pid }));
  process.exit(0);
}
const duration = live ? '0' : mode;
if (duration === '--check-account') {
  const result = await checkAccount({ apiKey: process.env.BITUNIX_API_KEY, apiSecret: process.env.BITUNIX_API_SECRET });
  console.log(JSON.stringify(result));
  process.exit(result.flat ? 0 : 2);
}
const seconds = Number(duration);
const moveThresholdBps = Number(process.env.BITUNIX_MOVE_BPS ?? 60);
const minGapBps = Number(process.env.BITUNIX_MIN_GAP_BPS ?? BITUNIX_MIN_GAP_BPS);
const notionalUsdt = Number(process.env.BITUNIX_OBSERVATION_SIZE_USDT ?? 100);
if (!/^\d+$/.test(duration) || ![moveThresholdBps, minGapBps, notionalUsdt]
  .every(value => Number.isFinite(value) && value > 0)) throw Error('invalid monitor settings');

const previous = live && !liveAll ? [] : JSON.parse(await readFile(new URL('./saved-pairs.json', import.meta.url), 'utf8'));
const requested = liveAll ? [...new Set([...previous, ...(scheduledEnabled ? SCHEDULED_ENTRY.symbols : [])])] : live ? [liveSymbol] :
  [...new Set(process.env.BITUNIX_SYMBOLS?.split(',').map(x => x.trim()).filter(Boolean) ?? previous)];
let initialRankingError;
function discoverMovers(dayMovers) {
  const worker = new Worker(new URL('./bitunix/universe-worker.mjs', import.meta.url), {
    workerData: { requested, options: { withMovers: true, withFastMovers: true, dayMovers } },
  });
  return new Promise((resolve, reject) => {
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', code => reject(Error('universe worker exited with code ' + code)));
  });
}
const { instruments, excluded, movers } = liveAll
  ? await discoverMovers().catch(error => {
    initialRankingError = error.message;
    return validateUniverse(requested, { withMovers: true }).catch(() => validateUniverse(requested));
  })
  : await validateUniverse(requested);
const symbols = [...instruments.keys()];
const savedPairs = new Set(requested);
const pinned = symbols.filter(symbol => savedPairs.has(symbol));
const fastSymbols = selection => new Set(selection?.fast?.map(row => row.symbol) ?? []);
const initialFast = fastSymbols(movers);
let fastGroup = symbols.filter(symbol => initialFast.has(symbol));
let rotatingSymbols = symbols.filter(symbol => !savedPairs.has(symbol) && !initialFast.has(symbol));
const rotationPeriodMs = 3600000;
const fastRotationPeriodMs = 600000;
if (!symbols.length) throw Error('no Bitunix and Binance contracts matched');
const market = new Market({ historyLimit: 256 });
const signals = new Signals({ moveThresholdBps });
const quantity = live && !liveAll ? Number(quantityArg) : undefined;
const readySymbols = new Set();
const leverageBySymbol = new Map();
const executionExcluded = [];
let client, lock, balance, schedule;
async function verifyLeverage(symbol) {
  try {
    const leverage = await readLeverage(client, symbol);
    const configured = leverage[0];
    if (configured > 0 && configured <= savedSizing.leverage && leverage.every(value => value === configured)) {
      leverageBySymbol.set(symbol, configured);
      readySymbols.add(symbol);
      return null;
    }
    return { symbol, reason: 'leverage_outside_sizing_rule', leverage };
  } catch {
    return { symbol, reason: 'leverage_unverified' };
  }
}
if (live) {
  if (!liveAll) {
    const rule = instruments.get(liveSymbol);
    if (!Number.isFinite(quantity) || quantity < rule.minQuantity || quantity > rule.maxQuantity ||
        Number(quantity.toFixed(rule.qtyDigits)) !== quantity) throw Error('invalid live size for current contract rules');
  }
  lock = await acquireLock(lockPath);
  try {
    const { open } = await import('./bitunix/bitunix-lib.mjs');
    client = await open();
    if (!(await accountExposure(client)).flat) throw Error('Bitunix already has positions or open orders');
    if (liveAll) {
      balance = await readSizingBalance(client);
      if (scheduledEnabled) schedule = await openEntrySchedule(new URL('./bitunix/scheduled-entry-state.json', import.meta.url));
      for (const symbol of symbols) {
        const failure = await verifyLeverage(symbol);
        if (failure) executionExcluded.push(failure);
      }
      if (!readySymbols.size) throw Error('no contracts with verified leverage at or below 10x');
    } else readySymbols.add(liveSymbol);
  } catch (error) {
    client?.close();
    await lock.release();
    throw error;
  }
}
const pairState = () => ({ bitunix: 0, binance: 0 });
const state = new Map(symbols.map(symbol => [symbol, pairState()]));
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const journalPath = new URL('./bitunix/bitunix-' + (live ? 'live-' : 'monitor-') + stamp + '.jsonl', import.meta.url);
const file = createWriteStream(journalPath, { flags: 'wx' });
let closing = false;
let fatal = null;
let stopping = false;
let activeTrade = null;
let scheduleWork = null;
let scheduledPreparing = false;
let rotating = false;
let unresolved = false;
let reconcilingEntry = false;
let nextAttemptAt = -Infinity;
let nextAfterCloseAt = -Infinity;
let ordersSubmitted = 0;
let tradesClosed = 0;
file.on('error', error => { fatal = error; });
try { await once(file, 'open'); }
catch (error) {
  client?.close();
  await lock?.release();
  throw error;
}
const totals = { bitunixBooks: 0, binanceTrades: 0, signals: 0, eligible: 0 };
const write = row => file.write(JSON.stringify({ ...row, at: row.at ?? clock() }) + '\n');
const startup = { event: 'startup', mode: live ? 'live' : 'monitor', symbols, excluded, moveThresholdBps, minGapBps,
  ...(scheduledEnabled ? { scheduledEntry: SCHEDULED_ENTRY } : {}),
  ...(live ? { sides: ['buy', 'sell'], stopBps: BITUNIX_STOP_BPS, venueStopTriggerType: 'mark_price',
    entryTimeInForce: 'GTC', cancelTargetMs: BITUNIX_GTC_CANCEL_MS, actionJitterMs: BITUNIX_ACTION_JITTER_MS,
    maxFilledEntries: liveAll ? null : 1, tradingSymbols: [...readySymbols], executionExcluded } :
    { observationSizeUsdt: notionalUsdt }),
  ...(liveAll ? { sizing: savedSizing, sizingBalanceUsdt: balance,
    leverageBySymbol: Object.fromEntries(leverageBySymbol), pinnedSymbols: pinned,
    movers, rotationPeriodMs, fastRotationPeriodMs, nextRotationAt: Date.now() + rotationPeriodMs,
    nextFastRotationAt: Date.now() + fastRotationPeriodMs } : { baseQuantity: quantity }),
  ordersSubmitted: 0 };
write(startup);
if (initialRankingError) write({ event: 'universe_refresh_failed', reason: initialRankingError });
console.log(JSON.stringify({ ...startup, journal: journalPath.pathname.split('/').at(-1) }));

function websocket(url, venue, onOpen, onMessage, onDisconnect) {
  let retry = 0, socket, reconnectTimer, watchdog, lastFrame, disposed = false;
  const open = () => {
    if (closing || disposed) return;
    socket = new WebSocket(url);
    lastFrame = Date.now();
    socket.addEventListener('open', () => { if (!disposed && !closing) onOpen?.(socket); });
    socket.addEventListener('message', event => {
      if (closing || disposed) return;
      lastFrame = Date.now();
      try { if (onMessage(JSON.parse(event.data), clock())) retry = 0; }
      catch { /* Ignore malformed public frames. */ }
    });
    socket.addEventListener('close', event => {
      clearInterval(watchdog);
      if (closing || disposed) return;
      onDisconnect();
      write({ event: 'feed_disconnected', venue, code: event.code });
      reconnectTimer = setTimeout(open, Math.min(30000, 1000 * 2 ** Math.min(retry++, 5)));
    });
    watchdog = setInterval(() => {
      if (socket.readyState === WebSocket.OPEN && venue === 'bitunix') {
        socket.send(JSON.stringify({ op: 'ping', ping: Math.floor(Date.now() / 1000) }));
      }
      if (Date.now() - lastFrame > 25000) socket.close();
    }, 10000);
  };
  open();
  return () => {
    disposed = true;
    clearTimeout(reconnectTimer);
    clearInterval(watchdog);
    socket?.close();
    onDisconnect();
  };
}

function bookFrame(message, at) {
    const venue = state.get(message.symbol);
    if (!venue) return false;
    const book = normalizeBook(message, at);
    if (!book) return false;
    market.push(message.symbol, 'lbank', book);
    venue.bitunix++;
    totals.bitunixBooks++;
    return true;
}

function tradeFrame(payload, at) {
    const data = payload.data;
    const venue = state.get(data?.s);
    if (data?.e !== 'aggTrade' || !venue || ![data.T, data.a, data.E].every(Number.isSafeInteger)) return false;
    const price = Number(data.p);
    if (!(price > 0)) return false;
    const trade = { at, price, exchangeMs: data.T, eventMs: data.E, id: data.a };
    market.push(data.s, 'binance', trade);
    venue.binance++;
    totals.binanceTrades++;
    const signal = signals.observe(data.s, trade);
    if (signal) {
      totals.signals++;
      const evaluated = clock();
      const snapshot = market.snapshot(data.s, signal.side, evaluated.wallMs);
      const rule = instruments.get(data.s);
      const leverage = leverageBySymbol.get(data.s);
      const orderValue = leverage === undefined ? undefined : drawOrderValue(balance, leverage);
      const plan = live ? (readySymbols.has(data.s)
        ? planLiveEntry({ signal, snapshot, rule, quantity, notionalUsdt: orderValue, minGapBps })
        : { reason: 'execution_symbol_unverified' }) :
        planEntry({ signal, snapshot, rule, notionalUsdt, minGapBps });
      const reason = plan.reason ?? (live && (
        stopping || fatal ? 'operator_stop' : activeTrade || scheduledPreparing ? 'busy' : rotating ? 'universe_refresh' :
        evaluated.monoMs < nextAttemptAt ? 'attempt_gap' :
        evaluated.monoMs < nextAfterCloseAt ? 'global_cooldown' : null));
      if (!reason) totals.eligible++;
      write({ event: reason ? 'signal_skipped' : 'entry_candidate', at: evaluated,
        symbol: signal.symbol, side: signal.side, moveBps: signal.moveBps,
        gapBps: snapshot.directionalGapBps, spreadBps: snapshot.spreadBps,
        binanceTradeTimeMs: data.T, binanceEventTimeMs: data.E, localSignalAt: signal.at,
        timeToEvaluateMs: evaluated.monoMs - signal.at.monoMs,
        bitunixBookTimeMs: snapshot.lbank?.exchangeMs ?? null, bitunixBookAgeMs: snapshot.lbank?.ageMs ?? null,
        ...plan, reason: reason || undefined });
      if (live && !reason) {
        startTrade({ signal: { ...signal, eventMs: data.E }, rule, plan, quantity, notionalUsdt: orderValue, minGapBps });
      }
    }
    return true;
}

function startTrade(input) {
  const slot = input.scheduled;
  const strategy = slot ? 'scheduled' : 'gap';
  activeTrade = tradeOnce({ ...input, client, market,
    stopping: () => stopping || Boolean(fatal),
    write: row => {
      if (row.event === 'limit_entry_outcome' && row.sentAt) {
        ordersSubmitted++;
        row.attemptCooldownMs = drawActionDelayMs(20000);
        nextAttemptAt = row.sentAt.monoMs + row.attemptCooldownMs;
        reconcilingEntry = row.entryDeadlineReached === true;
      }
      if (row.event === 'limit_entry_recovery') reconcilingEntry = false;
      const event = { ...row, strategy, slotStart: slot?.start };
      write(event);
      console.log(JSON.stringify(event));
    },
  }).then(async outcome => {
    unresolved = outcome === 'unresolved';
    if (unresolved || outcome === 'flat_unprotected' || (outcome === 'flat' && !liveAll)) stopping = true;
    const closed = outcome === 'flat' || outcome === 'flat_unprotected';
    const postCloseCooldownMs = closed ? drawActionDelayMs(60000) : undefined;
    write({ event: 'live_attempt_end', outcome, postCloseCooldownMs, strategy });
    console.log(JSON.stringify({ event: 'live_attempt_end', outcome, strategy }));
    if (slot) {
      const finishedSlot = await schedule.finish(slot.start, outcome);
      if (finishedSlot) write({ event: 'scheduled_slot', slot: finishedSlot });
    }
    if (closed) {
      tradesClosed++;
      nextAfterCloseAt = clock().monoMs + postCloseCooldownMs;
      while (liveAll && !stopping && !fatal) {
        try {
          balance = await readSizingBalance(client);
          write({ event: 'sizing_balance_refreshed', balanceUsdt: balance, strategy });
          break;
        } catch (error) {
          write({ event: 'sizing_balance_unavailable', error: error.message });
          await delay(1500);
        }
      }
    }
  }).catch(error => {
    stopping = true;
    unresolved = true;
    console.error('Bitunix lifecycle interrupted: ' + error.message);
  }).finally(() => { activeTrade = null; });
}

let reportedSlot;
let scheduledRetryAt = 0;
function reportSlot(slot, waitingReason) {
  const key = JSON.stringify([slot.start, slot.status, slot.intent, waitingReason]);
  if (key === reportedSlot) return;
  reportedSlot = key;
  write({ event: 'scheduled_slot', slot: { ...slot, waitingReason } });
}

async function checkScheduledEntry() {
  const { current, changes } = await schedule.refresh();
  for (const slot of changes) if (slot.status === 'skipped') write({ event: 'scheduled_slot', slot });
  if (!current) return;
  const time = clock();
  if (current.status !== 'waiting' || time.wallMs < current.dueAt) return reportSlot(current);
  if (time.wallMs >= current.end || stopping || fatal) return;
  if (activeTrade || rotating || time.monoMs < nextAfterCloseAt || time.monoMs < nextAttemptAt) {
    return reportSlot(current, 'waiting_for_idle_account');
  }
  if (time.wallMs < scheduledRetryAt) return;
  scheduledPreparing = true;
  scheduledRetryAt = time.wallMs + 5000;
  try {
    if (!(await accountExposure(client)).flat) return reportSlot(current, 'account_not_flat');
    const eligible = [];
    for (const symbol of SCHEDULED_ENTRY.symbols) {
      if (!instruments.has(symbol)) continue;
      try {
        const leverages = await readLeverage(client, symbol);
        if (leverages.every(value => value === SCHEDULED_ENTRY.leverage)) {
          eligible.push(symbol);
          readySymbols.delete(symbol);
          leverageBySymbol.delete(symbol);
        }
      } catch { /* Leave this symbol ineligible until it can be checked again. */ }
    }
    if (!eligible.length) {
      scheduledRetryAt = time.wallMs + 30000;
      return reportSlot(current, 'no_pair_verified_at_20x');
    }
    const at = clock();
    const usable = eligible.filter(symbol => market.snapshot(symbol, 'buy', at.wallMs).lbankUsable);
    if (!usable.length || !(balance > 0)) return reportSlot(current, 'quote_or_balance_unavailable');
    const prepared = current.intent ? current : await schedule.prepare(current.start, drawScheduledTrade(usable));
    if (!prepared) return;
    const trade = prepared.intent;
    if (!usable.includes(trade.symbol)) return reportSlot(prepared, 'selected_pair_no_longer_eligible');
    const rule = instruments.get(trade.symbol);
    const signal = { symbol: trade.symbol, side: trade.side, at };
    const snapshot = market.snapshot(trade.symbol, trade.side, at.wallMs);
    const notionalUsdt = balance * trade.marginShare * SCHEDULED_ENTRY.leverage;
    const plan = planScheduledEntry({ side: trade.side, snapshot, rule, notionalUsdt, entryKind: trade.entryKind });
    if (plan.reason) return reportSlot(prepared, plan.reason);
    if (stopping || fatal || activeTrade) return;
    const claimed = await schedule.claim(current.start);
    if (!claimed) return;
    reportSlot(claimed);
    write({ event: 'entry_candidate', symbol: trade.symbol, side: trade.side, strategy: 'scheduled',
      slotStart: claimed.start, at, localSignalAt: at, bitunixBookTimeMs: snapshot.lbank.exchangeMs,
      bitunixBookAgeMs: snapshot.lbank.ageMs, entryKind: trade.entryKind, marginShare: trade.marginShare, ...plan });
    startTrade({ signal, rule, plan, notionalUsdt, scheduled: { ...trade, start: claimed.start, end: claimed.end } });
  } finally { scheduledPreparing = false; }
}

function binanceBookFrame(payload, at) {
    const data = payload.data;
    if (!state.has(data?.s) || !Number.isSafeInteger(data.E)) return false;
    const bid = Number(data.b), ask = Number(data.a);
    if (!(bid > 0 && bid < ask)) return false;
    market.push(data.s, 'binanceBook', { at, bid, ask, exchangeMs: data.E });
    return true;
}

function openFeeds(group) {
  if (!group.length) return () => {};
  const streams = channel => group.map(symbol => symbol.toLowerCase() + '@' + channel).join('/');
  const stops = [
    websocket('wss://fapi.bitunix.com/public/', 'bitunix',
      ws => ws.send(JSON.stringify({ op: 'subscribe', args: group.map(symbol => ({ symbol, ch: 'depth_book5' })) })),
      bookFrame, () => { for (const symbol of group) market.invalidate(symbol, 'lbank'); }),
    websocket('wss://fstream.binance.com/market/stream?streams=' + streams('aggTrade'), 'binance',
      null, tradeFrame, () => {
        for (const symbol of group) { market.invalidate(symbol, 'binance'); signals.invalidate(symbol); }
      }),
  ];
  if (live) stops.push(websocket('wss://fstream.binance.com/stream?streams=' + streams('bookTicker'),
    'binanceBook', null, binanceBookFrame, () => { for (const symbol of group) market.invalidate(symbol, 'binanceBook'); }));
  return () => { for (const stop of stops) stop(); };
}

const closePinnedFeeds = openFeeds(liveAll ? pinned : symbols);
let closeMoverFeeds = openFeeds(liveAll ? rotatingSymbols : []);
let closeFastFeeds = openFeeds(liveAll ? fastGroup : []);
let pendingRotation = null;
let rotationWork = null;
let nextRotationAt = startup.nextRotationAt;
let nextFastRotationAt = startup.nextFastRotationAt;
let dayMovers = movers && { gainers: movers.gainers, losers: movers.losers };

async function applyRotation(selection) {
  rotating = true;
  try {
    const next = [...selection.instruments.keys()].filter(symbol => !savedPairs.has(symbol));
    const fast = fastSymbols(selection.movers);
    const nextFast = next.filter(symbol => fast.has(symbol));
    const nextDay = next.filter(symbol => !fast.has(symbol));
    const nextSet = new Set(next);
    const current = new Set([...rotatingSymbols, ...fastGroup]);
    const removed = [...current].filter(symbol => !nextSet.has(symbol));
    const added = next.filter(symbol => !current.has(symbol));
    const changed = (before, after) => before.length !== after.length || after.some(symbol => !before.includes(symbol));
    const dayChanged = changed(rotatingSymbols, nextDay);
    const fastChanged = changed(fastGroup, nextFast);
    if (dayChanged) closeMoverFeeds();
    if (fastChanged) closeFastFeeds();
    for (const symbol of removed) {
      state.delete(symbol);
      instruments.delete(symbol);
      market.rows.delete(symbol);
      readySymbols.delete(symbol);
      leverageBySymbol.delete(symbol);
    }
    for (const symbol of added) state.set(symbol, pairState());
    rotatingSymbols = nextDay;
    fastGroup = nextFast;
    if (dayChanged) closeMoverFeeds = openFeeds(rotatingSymbols);
    if (fastChanged) closeFastFeeds = openFeeds(fastGroup);
    for (const symbol of [...pinned, ...next]) {
      const rule = selection.instruments.get(symbol);
      if (rule) instruments.set(symbol, rule);
      else {
        readySymbols.delete(symbol);
        leverageBySymbol.delete(symbol);
      }
    }
    const failures = [];
    for (const symbol of [...pinned, ...next]) {
      if (stopping) return;
      if (!selection.instruments.has(symbol)) {
        failures.push({ symbol, reason: 'instrument_unavailable' });
      } else if (!readySymbols.has(symbol)) {
        const failure = await verifyLeverage(symbol);
        if (failure) failures.push(failure);
      }
    }
    write({ event: 'universe_rotated', symbols: [...state.keys()], pinnedSymbols: pinned,
      movers: selection.movers, tradingSymbols: [...readySymbols], added, removed,
      executionExcluded: failures, nextRotationAt, nextFastRotationAt });
  } finally {
    rotating = false;
  }
}

let lastBooks = 0, lastTrades = 0;
function heartbeat() {
  const message = { event: 'heartbeat', ...totals, bookUpdates: totals.bitunixBooks - lastBooks,
    tradeUpdates: totals.binanceTrades - lastTrades,
    pairsWithBooks: [...state.values()].filter(pair => pair.bitunix > 0).length,
    pairsWithTrades: [...state.values()].filter(pair => pair.binance > 0).length,
    ordersSubmitted, ...(live ? { tradesClosed,
      tradingState: unresolved ? 'unresolved' : reconcilingEntry ? 'reconciling' : activeTrade ? 'managing' : 'waiting' } : {}) };
  lastBooks = totals.bitunixBooks;
  lastTrades = totals.binanceTrades;
  write(message);
  console.log(JSON.stringify(message));
}
const pulse = setInterval(heartbeat, 15000);
try {
  await new Promise(resolve => {
    const interrupt = () => { stopping = true; };
    process.once('SIGINT', interrupt);
    process.once('SIGTERM', interrupt);
    const end = seconds > 0 ? Date.now() + seconds * 1000 : Infinity;
    const operatorStop = lock ? stopPath(lock.token) : null;
    const timer = setInterval(() => {
      if (fatal || Date.now() >= end || (operatorStop && existsSync(operatorStop))) stopping = true;
      if (schedule && !stopping && !scheduleWork) {
        scheduleWork = checkScheduledEntry().catch(error => {
          stopping = true;
          write({ event: 'scheduled_entry_error', error: error.message });
        }).finally(() => { scheduleWork = null; });
      }
      if (liveAll && !stopping && !rotationWork) {
        if (!activeTrade && !scheduledPreparing && pendingRotation) {
          const selection = pendingRotation;
          pendingRotation = null;
          rotationWork = applyRotation(selection).catch(error => {
            write({ event: 'universe_refresh_failed', reason: error.message });
          }).finally(() => { rotationWork = null; });
        } else if (Date.now() >= nextFastRotationAt || Date.now() >= nextRotationAt) {
          const now = Date.now();
          const refreshDay = now >= nextRotationAt;
          if (refreshDay) nextRotationAt = now + rotationPeriodMs;
          nextFastRotationAt = now + fastRotationPeriodMs;
          rotationWork = discoverMovers(refreshDay ? undefined : dayMovers).then(selection => {
            dayMovers = { gainers: selection.movers.gainers, losers: selection.movers.losers };
            pendingRotation = selection;
          }).catch(error => {
            if (refreshDay) nextRotationAt = nextFastRotationAt;
            write({ event: 'universe_refresh_failed', reason: error.message, nextRotationAt, nextFastRotationAt });
          }).finally(() => { rotationWork = null; });
        }
      }
      if (stopping && !activeTrade && !rotationWork && !scheduleWork) { clearInterval(timer); resolve(); }
    }, 250);
  });
} finally {
  closing = true;
  clearInterval(pulse);
  closePinnedFeeds();
  closeMoverFeeds();
  closeFastFeeds();
  client?.close();
  try {
    if (fatal) throw fatal;
    heartbeat();
    if (live) write({ event: 'summary', ordersSubmitted, tradesClosed, unresolved });
    file.end();
    await finished(file);
  } finally {
    if (lock) {
      try { await unlink(stopPath(lock.token)); }
      catch (error) { if (error.code !== 'ENOENT') console.error(error.message); }
      if (!unresolved) await lock.release();
    }
  }
  if (unresolved) process.exitCode = 2;
}
