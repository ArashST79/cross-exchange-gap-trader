#!/usr/bin/env node
import { confirmedJumpPolicy, jumpThresholdFile, readJumpThreshold, validJumpThreshold } from './live/confirmed-jump-signals.mjs';
import { entriesActive, entryOverrideFile, entryScheduleFile, entryScheduleStatus, readEntryOverride, readEntrySchedule } from './live/entry-hours.mjs';
import { randomEntryHoursFile, prepareRandomEntryHours, readRandomEntryHours, saveRandomEntryHours } from './live/random-entry-hours.mjs';
import { validateDailySchedule } from './live/daily-entry-schedule.mjs';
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
import { saveSchedule } from './live/random-schedule.mjs';
import { countGapOrder, deferMajorEntry, majorEntryCycleFile, ordersPerMajor, prepareMajorEntryCycle, readMajorEntryCycle, setMajorSettings, validMajorSettings, verifyMajorEntryExposure } from './live/major-entry-cycle.mjs';
import { createMarketCapture } from './live/market-capture.mjs';
import { entryMarginPlan } from './live/entry-margin.mjs';
import { MinuteVolatility, prefillMinuteVolatility } from './live/minute-volatility.mjs';
import { DurableJournal } from './live/journal.mjs';
import { acquireLock } from './live/lock.mjs';
import { LbankFuturesBroker } from './live/lbank-broker.mjs';
import { attachAccountSafety } from './live/account-safety.mjs';
import { openAccountRunLimit } from './live/account-run-limit.mjs';

let operatorDrain = false;
let shutdownRequested = false;
const requestShutdown = () => { shutdownRequested = true; };
let entryOverride = null;
let dailyEntrySchedule = null;
let randomEntryHours = null;
let receivedEntryOverride = false;
let changingControls = false;
process.on('message', message => {
  if (message === 'drain') { operatorDrain = true; requestShutdown(); }
  if (message?.type === 'entry-override') {
    entryOverride = message.override;
    receivedEntryOverride = true;
  }
  if (message?.type === 'lbank-controls') void changeControls(message);
});
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => { operatorDrain = true; requestShutdown(); });
}
process.channel?.unref();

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
let deadline = maxSeconds > 0 ? started + maxSeconds * 1000 : Infinity;
let runLimit = null;
let limitTimer, limitRead;
let limitStopReason = null;
function stopForLimit(reason) {
  limitStopReason ??= reason;
  operatorDrain = true;
  requestShutdown();
}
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
const universe = await discover();
console.error('live-multi: universe loaded');
const RANDOM_PAIRS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'];
const eligiblePairs = catalog => catalog.discovery.filter(pair => pair.lbank.volumeMultiple === 1);
async function rankMovers(catalog) {
  try {
    await scanHotCoins();
    return await selectLiveMovers(catalog);
  } catch (error) {
    console.error('live-multi: mover ranking unavailable ' + error.message);
    return [];
  }
}
const pairs = eligiblePairs(universe);
if (!pairs.length) throw Error('no_compatible_lbank_pairs');
let movers = await rankMovers(universe);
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

const market = new Market({ historyMs: 12_000 });
const stop = new AbortController();
const volatility = new MinuteVolatility();
void prefillMinuteVolatility(volatility, [...movers, ...pairs], stop.signal);
const sockets = new Set();
const socketTimers = new Set();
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
let accountSafety = null;
let fillRow = null, flatRow = null;
let balance = null;
let rotationPending = false;
let majorEntryCycle;
let checkingSchedule = false;
let cycleWrites = Promise.resolve();

function shutdownPending() {
  if (runLimit && Date.now() >= runLimit.deadline) stopForLimit('account_hour_elapsed');
  return shutdownRequested || operatorDrain || stop.signal.aborted || Date.now() >= deadline;
}

function assertEntryBeforeSend() {
  const reason = shutdownPending() ? 'runner_shutting_down' :
    runLimit && !runLimit.readable() ? 'session_balance_unavailable' :
    !entriesActive(Date.now(), entryOverride, dailyEntrySchedule, randomEntryHours) ? 'entry_hours_idle' : null;
  if (reason === null) return;
  const error = new Error(reason);
  error.code = reason;
  error.entryNotSent = true;
  error.definitive = true;
  throw error;
}

function trackActiveWork(work) {
  pending.add(work);
  void work.catch(() => {
    failure = failure ?? 'dispatch_error';
    requestShutdown();
  }).finally(() => pending.delete(work));
  return work;
}

function updateMajorCycle(update) {
  const work = cycleWrites.then(async () => {
    const next = update(majorEntryCycle);
    if (next !== majorEntryCycle) {
      await saveSchedule(majorEntryCycleFile, next);
      majorEntryCycle = next;
    }
  });
  cycleWrites = work.catch(() => {});
  return work;
}

async function changeControls({ id, action, threshold, leverage, schedule }) {
  const reply = status => process.connected && process.send({ type: 'lbank-controls-result', id, status }, () => {});
  if (!strategyRef || shutdownPending() || changingControls ||
      (['set-major', 'defer-major'].includes(action) && checkingSchedule)) {
    reply('The runner is busy with another change or a major entry. Try again shortly.');
    return;
  }
  changingControls = true;
  try {
    if (action === 'set-gap' && validJumpThreshold(threshold)) {
      await saveSchedule(jumpThresholdFile, threshold);
      strategyRef.signals.setThreshold(threshold);
    } else if (action === 'defer-major') {
      await updateMajorCycle(deferMajorEntry);
    } else if (action === 'set-entry-schedule') {
      const next = validateDailySchedule(schedule);
      const randomDisabled = prepareRandomEntryHours(randomEntryHours, Date.now(), { enabled: false });
      await saveSchedule(entryScheduleFile, next);
      await saveRandomEntryHours(randomEntryHoursFile, randomDisabled);
      await saveSchedule(entryOverrideFile, null);
      dailyEntrySchedule = next;
      randomEntryHours = randomDisabled;
      entryOverride = null;
    } else if (['random-hours-enable', 'random-hours-boost', 'random-hours-disable'].includes(action)) {
      const next = prepareRandomEntryHours(randomEntryHours, Date.now(), {
        enabled: action !== 'random-hours-disable', activate: true, boost: action === 'random-hours-boost',
      });
      await saveRandomEntryHours(randomEntryHoursFile, next);
      await saveSchedule(entryOverrideFile, null);
      randomEntryHours = next;
      entryOverride = null;
    } else if (action === 'set-major' && validMajorSettings(threshold, leverage)) {
      await updateMajorCycle(state => setMajorSettings(state, threshold, leverage));
    } else {
      reply('Invalid control setting');
      return;
    }
    accountSafety?.diagnostics.updateSettings({ jumpThresholdBps: strategyRef.signals.thresholdBps,
      ordersPerMajor: majorEntryCycle?.ordersPerMajor, majorLeverage: majorEntryCycle?.majorLeverage ?? 20,
      dailySchedule: dailyEntrySchedule });
    reply(null);
  } catch {
    reply('Could not save the change');
  } finally {
    changingControls = false;
  }
}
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

const unsyncedDiagnostics = new Set([
  'signal', 'preflight_timing', 'size_selected', 'size_clamped_to_risk_limit',
  'size_clamped_to_max_volume', 'exposure_state', 'order_intent',
]);

async function tap(row) {
  if (accountSafety) {
    row = { ...row, accountKey: accountSafety.runtime.accountKey };
    accountSafety.diagnostics.observeJournal(row);
  }
  priceWindows.event(row);
  if (row.event === 'signal') row = { ...row, feedDiagnostics: feedDiagnostics(row.signal.symbol) };
  if (row.event === 'flat_verified' || (row.event === 'flat_verified_recovery' && row.hadExposure === true)) {
    row = { ...row, nextEntryAt: strategyRef?.globalCooldownUntil };
  }
  // The broker fsyncs order_send_attempt before Chrome sends, flushing these
  // earlier records as part of the same durable order boundary.
  await durable.append(row, { sync: !unsyncedDiagnostics.has(row.event) });
  if (majorEntryCycle && row.event === 'order_ack' && row.phase === 'open' && row.random === false &&
      row.status === 'accepted' && row.orderId) {
    await updateMajorCycle(state => countGapOrder(state, row));
  }
  if (row.event === 'signal') {
    console.error('signal ' + row.signal.symbol + ' ' + row.signal.side + ' ' +
      (row.disposition ?? '') + ' gap=' + (row.quote?.directionalGapBps ?? 'null'));
  }
  if (row.event === 'order_send_attempt') submitted = true;
  if (row.event === 'order_fill' && row.phase === 'open') { entrySeen = true; fillRow = row; }
  if (row.event === 'flat_verified' || (row.event === 'flat_verified_recovery' && row.hadExposure === true)) {
    flatRow = row; completedTrades++; lastFlatAt = Date.now(); exposureUnknown = false;
    haltToken++;
    haltedReason = null;
    console.error('trade_completed count=' + completedTrades + ' event=' + row.event);
    await refreshMargin('confirmed_close');
  }
  if (row.event === 'flat_after_unfilled_entry' || row.event === 'flat_check_cleared') {
    haltToken++;
    exposureUnknown = false;
    haltedReason = null;
    console.error(row.event + ' - account confirmed flat');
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
          if (token !== haltToken || shutdownPending() || failure !== null) return;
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
          requestShutdown();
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
const marginRefreshIntervalMs = 30_000;
let lastMarginReadAt = 0;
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
  await runLimit?.observe(refreshed, () => stopForLimit('target_reached'));
  lastMarginReadAt = Date.now();
  return true;
}
console.error('live-multi: transport created');
let broker;
let capture;
let ruleRefreshTimer;
let ruleRefresh;
let randomTimer;
let heartbeat;
let shutdownAccountVerified = false;

async function drainActiveWork() {
  requestShutdown();
  clearInterval(limitTimer);
  await limitRead;
  clearInterval(randomTimer);
  clearInterval(rotationTimer);
  clearInterval(ruleRefreshTimer);
  console.error('live-multi: draining active position management before shutdown');
  // Keep quote feeds, the transport and account ownership until every position
  // manager (including a major entry's leverage restoration) has settled.
  while (pending.size || rotationWork || ruleRefresh || checkingSchedule ||
      changingControls || strategyRef?.busy || strategyRef?.managing) {
    const work = [...pending, rotationWork, ruleRefresh].filter(Boolean);
    if (work.length) await Promise.allSettled(work);
    else await new Promise(resolve => setTimeout(resolve, 50));
  }
  try { await cycleWrites; }
  catch {
    failure = failure ?? 'schedule_write_failed_during_shutdown';
    console.error('live-multi: schedule write failed while draining; checking final account before cleanup');
  }
}

async function verifyFinalAccount() {
  let account = null;
  for (let attempt = 0; attempt < 4 && account === null; attempt++) {
    try { account = await broker.account(pairs[0].symbol); }
    catch { if (attempt < 3) await new Promise(resolve => setTimeout(resolve, 600 * (attempt + 1))); }
  }
  // A cancel and the open-order list can disagree briefly.
  for (let attempt = 0; attempt < 3 && account && account.openOrderCount !== 0; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 800));
    try { account = await broker.account(pairs[0].symbol); } catch { account = null; }
  }
  // An unresolved incident must retain its owner. Once this run attempted an
  // order, unknown/nonflat exposure cannot be turned into an ordinary exit.
  let nextNoticeAt = 0;
  while ((submitted || exposureUnknown || operatorDrain) &&
      (account?.flat !== true || account.openOrderCount !== 0)) {
    if (Date.now() >= nextNoticeAt) {
      console.error('live-multi: shutdown waiting for verified flat account; retaining account lock');
      nextNoticeAt = Date.now() + 30_000;
      await durable.append({ event: 'shutdown_waiting_for_flat',
        reason: account === null ? 'account_unavailable' : 'exposure_present',
        flat: account?.flat ?? null, openOrderCount: account?.openOrderCount ?? null,
        at: Date.now() }).catch(() => console.error('live-multi: shutdown status journal unavailable'));
    }
    await new Promise(resolve => setTimeout(resolve, 2000));
    try { account = await broker.account(pairs[0].symbol); } catch { account = null; }
  }
  shutdownAccountVerified = account?.flat === true && account.openOrderCount === 0;
  return account;
}

function stopFeedResources() {
  stop.abort();
  clearInterval(heartbeat);
  loopDelay.disable();
  for (const timer of socketTimers) clearTimeout(timer);
  socketTimers.clear();
  for (const ws of sockets) { try { ws.close(); } catch {} }
}
try {
  await transport.warm();
  console.error('live-multi: transport warm');
  accountSafety = await attachAccountSafety({ transport,
    journal: row => durable.append(row, { sync: row.event === 'venue_entry_restriction' }),
    runtimeOptions: { breakStale: process.env.LBANK_BREAK_STALE_ACCOUNT_LOCK === '1' } });
  broker = new LbankFuturesBroker({ transport, journal: tap, authorization,
    volumeMultiple: 1, entryFillGraceMs: 800, ruleTtlMs: 30 * 60_000,
    venueSymbols: new Map(pairs.map(pair => [pair.symbol, pair.lbank.symbol])),
    entryGuard: accountSafety.guard, beforeEntrySend: assertEntryBeforeSend });
  console.error('live-multi: broker ready');
  const startup = await broker.account(pairs[0].symbol);
  if (startup.flat !== true || startup.openOrderCount !== 0) {
    throw new Error('account_not_flat_at_startup');
  }
  accountSafety.guard.assertCanOpen();
  console.error('live-multi: startup flat verified');
  if (!await refreshMargin('startup')) throw new Error('margin_balance_unavailable');
  runLimit = await openAccountRunLimit({ directory: process.cwd(),
    accountKey: accountSafety.runtime.accountKey, balance, started });
  if (runLimit) {
    deadline = Math.min(deadline, runLimit.deadline);
    await runLimit.observe(balance, () => stopForLimit('target_reached'));
    // Read live margin even during a position. Sizing continues to use its own flat balance.
  }
  function monitorRunLimit() {
    limitTimer = setInterval(() => {
      if (shutdownPending() || limitRead) return;
      limitRead = transport.marginBalance().catch(() => null)
        .then(value => runLimit.observe(value, () => stopForLimit('target_reached')))
        .catch(error => { failure = error.message; stopForLimit('limit_save_failed'); })
        .finally(() => { limitRead = null; });
    }, 1000);
  }
  const previousMajorCycle = await readMajorEntryCycle(majorEntryCycleFile);
  majorEntryCycle = prepareMajorEntryCycle(previousMajorCycle,
    previousMajorCycle?.majorLeverage != null ? previousMajorCycle.ordersPerMajor : ordersPerMajor);
  if (majorEntryCycle !== previousMajorCycle) {
    await saveSchedule(majorEntryCycleFile, majorEntryCycle);
    await durable.append({ event: 'major_entry_cycle_reset', ordersPerMajor: majorEntryCycle.ordersPerMajor });
  }
  console.error('live-multi: margin balance ' + balance);
  const leverageReady = new Set();
  const orderReady = symbol => leverageReady.has(symbol) &&
    broker.rulesCache.get(symbol)?.rules.contractMultiplier === 1;
  const leverageSnapshot = await broker.positions();
  for (const pair of pairs) {
    if (shutdownPending()) break;
    accountSafety.guard.assertCanOpen();
    try { await broker.ensureLeverage(pair.symbol, 20, { positions: leverageSnapshot }); leverageReady.add(pair.symbol); }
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
  const marginPlan = () => entryMarginPlan(balance);
  const persistedEntryOverride = await readEntryOverride(entryOverrideFile);
  dailyEntrySchedule = await readEntrySchedule(entryScheduleFile);
  const previousRandomHours = await readRandomEntryHours(randomEntryHoursFile);
  randomEntryHours = prepareRandomEntryHours(previousRandomHours, Date.now(), {
    enabled: previousRandomHours?.enabled !== false, activate: false,
  });
  if (randomEntryHours !== previousRandomHours) await saveRandomEntryHours(randomEntryHoursFile, randomEntryHours);
  const jumpThreshold = await readJumpThreshold(jumpThresholdFile);
  if (!receivedEntryOverride) entryOverride = persistedEntryOverride;
  const allowNewEntries = (at = Date.now()) => !shutdownPending() && entriesActive(at, entryOverride, dailyEntrySchedule, randomEntryHours);
  strategyRef = null;
  const strategy = new Strategy({ market, broker, journal: tap, now: clock,
    entryGuard: accountSafety.guard,
    moveThresholdBps, globalCooldownMs: 60000, pairCooldownMs: 60000, minAttemptGapMs: 20000,
    cooldownJitter: 0.3,
    readyMaxAgeMs: 15_000,
    canEnter: signal => !shutdownPending() && !rotationPending && !checkingSchedule &&
      !(majorEntryCycle.pending[0]?.at <= Date.now() && !majorEntryCycle.pending[0].ordersRemaining) &&
      balance > 0 && orderReady(signal.symbol),
    risk: { maxNotionalUsdt: 100000, marginPlan,
      maxBaseQuantity: 1e9, slippageBps: 10,
      holdMsMin: 3000, holdMsMax: 5000, leveragePolicy: 'accept_current', leverage: null,
      maxHoldMinMs: 300000, maxHoldMaxMs: 1200000, lateExitMinHoldMs: 10_000, lateExitMaxHoldMs: 60_000,
      emergencySlippageBps: 30, feeRate: 0.0006,
      marketStopExit: true,
      sessionExitReason: () => {
        shutdownPending();
        return limitStopReason;
      },
      stopPolicyFor: (symbol, at) => volatility.plan(symbol, at),
      signalMode: 'confirmed_binance_jump', jumpConfirmations: 1,
      entryPricing: 'binance_jump', exitGapMode: 'random',
      gapEntryOrderKind: 'ioc', entryReferenceShare: 0.40,
      cycleRetries: false, cycleEntryCancelDelayMs: 1000, cachedOnlyPreflight: true, manualClosePollMs: 10_000,
      entriesActive: allowNewEntries,
      requireDepth: true } });
  strategy.signals.setThreshold(jumpThreshold);
  strategyRef = strategy;
  accountSafety.diagnostics.updateSettings({
    jumpThresholdBps: jumpThreshold, jumpWindowMs: 300, jumpConfirmations: 1,
    minGapBps: 30, entryReferenceShare: 0.40, gapEntryOrderKind: 'ioc',
    globalCooldownMs: 60000, pairCooldownMs: 60000, minAttemptGapMs: 20000, cooldownJitter: 0.3,
    marginMinFraction: 0.60, marginMaxFraction: 0.90, marginCapUsdt: 500, leverage: 20,
    exitGapMode: 'random', maxHoldMinMs: 300000, maxHoldMaxMs: 1200000,
    lateExitMinHoldMs: 10000, lateExitMaxHoldMs: 60000,
    ordersPerMajor: majorEntryCycle.ordersPerMajor, majorLeverage: majorEntryCycle.majorLeverage ?? 20,
    queryMinGapMs: Number(process.env.LIVE_QUERY_MIN_GAP_MS ?? 130), dailySchedule: dailyEntrySchedule,
  });
  await accountSafety.flush();
  function checkConfirmedJump(symbol, at) {
    if (shutdownPending()) return;
    const signal = strategy.takeConfirmedJump(symbol, at);
    if (!signal) return;
    trackActiveWork(strategy.onSignal(signal));
  }
  // The startup check just proved flat with zero open orders: that is the only
  // point at which local exposure knowledge may be seeded from the venue.
  strategy.markExposureReady('startup_flat_verified');
  await durable.append({ event: 'entry_signal_policy', signalMode: 'confirmed_binance_jump',
    ...confirmedJumpPolicy, thresholdBps: jumpThreshold, confirmations: strategy.signals.confirmations,
    maxAttempts: 1, orderKind: 'ioc', entryReferenceShare: 0.40 });
  capture = await createMarketCapture('market-capture',
    error => console.error('market capture write failed ' + (error.code ?? error.name)));

  function connection(url, label, onFrame, onDown, onOpen, delay = 0, captureOnly = false) {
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
          if (!captureOnly) strategyRef?.markExposureUnknown('feed_disconnected:' + label);
          onDown();
          schedule(Math.min(30000, 1000 * 2 ** Math.min(failures++, 5)));
        }
      });
      ws.addEventListener('error', () => { if (!stop.signal.aborted && !disposed) onDown(); });
    }
    if (delay > 0) schedule(delay);
    else connect();
    return () => {
      disposed = true;
      clearInterval(ping);
      for (const timer of localTimers) { clearTimeout(timer); socketTimers.delete(timer); }
      currentSocket?.close();
    };
  }

  function subscribePairs(groupPairs, captureOnly = false, offset = 0) {
    const disposers = [];
    const groupSymbols = groupPairs.map(pair => pair.symbol);
    const connectionForGroup = (url, label, onFrame, onDown, onOpen, delay) =>
      disposers.push(connection(url, label, onFrame, onDown, onOpen, delay, captureOnly));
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
    capture.record(symbol, 'binance-book', at.wallMs, Number(d.E), [bid, ask, Number(d.B), Number(d.A)]);
    if (captureOnly) return true;
    market.push(symbol, 'binanceBook', { at, bid, ask,
      bidQty: Number(d.B), askQty: Number(d.A), exchangeMs: Number(d.E), updateId: d.u });
    feeds[symbol].binanceBook++;
    feeds[symbol].binanceBookAt = at.wallMs;
    feeds[symbol].binanceBookWireLagMs = at.wallMs - Number(d.E);
    checkConfirmedJump(symbol, at);
    return true;
  }, () => {
    if (!captureOnly) for (const symbol of groupSymbols) market.invalidate(symbol, 'binanceBook');
  });
  const streams = groupPairs.map(row => encodeURIComponent(row.binance.symbol.toLowerCase()) + '@aggTrade').join('/');
  connectionForGroup('wss://fstream.binance.com/market/stream?streams=' + streams, 'binance', (raw, at) => {
    const d = JSON.parse(raw).data;
    const symbol = binanceSymbols.get(d?.s);
    if (d?.e !== 'aggTrade' || !symbol) return false;
    const price = Number(d.p);
    if (!Number.isFinite(price) || price <= 0 || ![d.a, d.E, d.T].every(Number.isSafeInteger)) throw Error('invalid_trade');
    capture.record(symbol, 'binance-trade', at.wallMs, d.T, [price, Number(d.q), d.a]);
    if (captureOnly) return true;
    feeds[symbol].binance++; feeds[symbol].binanceAt = at.wallMs; feeds[symbol].binanceExchangeMs = d.T;
    if (Math.abs(at.wallMs - d.T) <= 500) volatility.observe(symbol, price, d.T);
    feeds[symbol].binanceWireLagMs = at.wallMs - d.E;
    priceWindows.push({venue: 'binance',symbol,kind: 'trade',receiptMs: at.wallMs,exchangeMs:d.T,eventMs:d.E,price,quantity:Number(d.q),aggregateId:d.a});
    const trade = { at, price, exchangeMs: d.T, eventMs: d.E, id: d.a };
    if (shutdownPending()) market.push(symbol, 'binance', trade);
    else trackActiveWork(strategy.trade(symbol, trade));
    return true;
  }, () => {
    if (captureOnly) return;
    for (const symbol of groupSymbols) { feeds[symbol].binanceAt = null; market.invalidate(symbol, 'binance'); strategy.signals.invalidate(symbol); }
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
      if (captureOnly) {
        const exchangeMs = Number(d.w);
        if (![3, 4].includes(d.z) || !Number.isSafeInteger(exchangeMs) ||
            exchangeMs <= lastExchangeMs || !Array.isArray(d.b) || !Array.isArray(d.s)) return false;
        const bid = Math.max(...d.b.map(item => Number(item[0])));
        const ask = Math.min(...d.s.map(item => Number(item[0])));
        if (!Number.isFinite(bid) || !Number.isFinite(ask) || !(bid > 0 && bid < ask)) return false;
        lastExchangeMs = exchangeMs;
        capture.record(symbol, 'lbank-book', at.wallMs, exchangeMs, [bid, ask]);
        return true;
      }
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
      capture.record(symbol, 'lbank-book', at.wallMs, exchangeMs, [bid, ask]);
      const levels = (rows, side) => rows.map(([price, quantity]) => [Number(price), Number(quantity) * 1])
        .sort((a, b) => side * (a[0] - b[0]));
      lastExchangeMs = exchangeMs;
      feeds[symbol].lbank++; feeds[symbol].lbankAt = at.wallMs; feeds[symbol].lbankExchangeMs = exchangeMs;
      const depth = { bids: levels(d.b, -1), asks: levels(d.s, 1) };
      priceWindows.push({venue:'lbank',symbol,kind:'depth',receiptMs:at.wallMs,exchangeMs,bid,ask,...depth});
      market.push(symbol, 'lbank', { at, bid, ask, exchangeMs, levels: depth });
      checkConfirmedJump(symbol, at);
      return true;
    }, () => {
      if (captureOnly) { instrumentKey = null; lastExchangeMs = 0; return; }
      strategy.signals.invalidate(symbol);
      instrumentKey = null; lastExchangeMs = 0; feeds[symbol].lbankAt = null; market.invalidate(symbol, 'lbank');
    }, ws => { instrumentKey = null; lastExchangeMs = 0; subscribe(ws, 23, exchangeSymbol); }, (offset + index) * 120);
  }

    return () => { for (const dispose of disposers) dispose(); };
  }
  function subscribeTradingCatalog(catalog) {
    const disposers = [];
    for (let from = 0; from < catalog.length; from += 80) {
      disposers.push(subscribePairs(catalog.slice(from, from + 80), false, from));
    }
    return () => { for (const dispose of disposers) dispose(); };
  }
  let disposeFeeds = subscribeTradingCatalog(pairs);
  let captureCatalogKey;
  let disposeCaptureFeeds = [];
  let capturePairCount = 0;
  function subscribeCaptureCatalog(catalog) {
    const trading = new Set(symbols);
    const extra = catalog.filter(pair => !trading.has(pair.symbol));
    capturePairCount = trading.size + extra.length;
    const key = JSON.stringify(extra.map(pair => [pair.symbol, pair.binance.symbol, pair.lbank.symbol]));
    if (key === captureCatalogKey) return;
    captureCatalogKey = key;
    for (const dispose of disposeCaptureFeeds) dispose();
    disposeCaptureFeeds = [];
    for (let from = 0; from < extra.length; from += 80) {
      disposeCaptureFeeds.push(subscribePairs(extra.slice(from, from + 80), true, pairs.length + from));
    }
  }
  subscribeCaptureCatalog(universe.discovery);

  console.error('live-multi: feeds started');
  const rotationIntervalMs = 20 * 60_000;
  let nextRotationAt = Date.now() + rotationIntervalMs;
  await durable.append({ event: 'universe_rotated', symbols: [...symbols],
    tradingSymbols: symbols.filter(orderReady),
    movers: { symbols: movers.map(pair => pair.symbol) }, nextRotationAt });
  rotationTimer = setInterval(() => {
    if (shutdownPending() || rotationWork || checkingSchedule ||
        (Date.now() < nextRotationAt && !existsSync('live-rotation.request'))) return;
    rotationWork = (async () => {
      await unlink('live-rotation.request').catch(error => { if (error.code !== 'ENOENT') throw error; });
      const latestUniverse = await discover();
      const nextPairs = eligiblePairs(latestUniverse);
      if (!nextPairs.length) throw Error('no_compatible_lbank_pairs');
      const freshMovers = await rankMovers(latestUniverse);
      if (shutdownPending()) return;
      const before = new Set(symbols);
      const after = new Set(nextPairs.map(pair => pair.symbol));
      const same = before.size === after.size && [...before].every(symbol => after.has(symbol));
      nextRotationAt = Date.now() + rotationIntervalMs;
      if (same) {
        subscribeCaptureCatalog(latestUniverse.discovery);
        await durable.append({ event: 'universe_rotated', symbols: [...symbols],
          tradingSymbols: symbols.filter(orderReady),
          movers: { symbols: freshMovers.map(pair => pair.symbol) }, nextRotationAt });
        return;
      }
      rotationPending = true;
      await durable.append({ event: 'universe_rotation_waiting', nextSymbols: [...after], nextRotationAt });
      while (!shutdownPending() && (strategy.busy || checkingSchedule)) {
        await new Promise(resolve => setTimeout(resolve, 500));
      }
      if (shutdownPending()) return;
      const account = await broker.account('BTCUSDT');
      if (account.flat !== true || account.openOrderCount !== 0) throw Error('rotation_account_not_flat');
      await ruleRefresh;
      const addedLeverageSnapshot = nextPairs.some(pair => !before.has(pair.symbol)) ? await broker.positions() : [];
      for (const pair of nextPairs) {
        if (shutdownPending()) return;
        if (!before.has(pair.symbol)) {
          authorization.scope.symbols.push(pair.symbol);
          broker.venueSymbols.set(pair.symbol, pair.lbank.symbol);
          feeds[pair.symbol] = { binance: 0, binanceBook: 0, lbank: 0,
            binanceAt: null, lbankAt: null, binanceExchangeMs: null, lbankExchangeMs: null, invalid: 0 };
          try {
            await broker.ensureLeverage(pair.symbol, 20, { positions: addedLeverageSnapshot });
            await broker.rules(pair.symbol, { refresh: true });
            leverageReady.add(pair.symbol);
          } catch (error) {
            leverageReady.delete(pair.symbol);
            console.error('rotation setup failed ' + pair.symbol + ' ' + error.message);
          }
          await new Promise(resolve => setTimeout(resolve, 220));
        }
      }
      if (shutdownPending()) return;
      disposeFeeds();
      for (const symbol of new Set([...symbols, ...after])) {
        market.invalidate(symbol, 'binance');
        market.invalidate(symbol, 'binanceBook');
        market.invalidate(symbol, 'lbank');
        strategy.signals.invalidate(symbol);
        if (feeds[symbol]) { feeds[symbol].binanceAt = null; feeds[symbol].lbankAt = null; }
      }
      const removed = symbols.filter(symbol => !after.has(symbol));
      symbols.splice(0, symbols.length, ...after);
      authorization.scope.symbols.splice(0, authorization.scope.symbols.length, ...after);
      pairs.splice(0, pairs.length, ...nextPairs);
      for (const symbol of removed) {
        leverageReady.delete(symbol);
        broker.rulesCache.delete(symbol);
        broker.venueSymbols.delete(symbol);
        delete feeds[symbol];
      }
      movers = freshMovers;
      disposeFeeds = subscribeTradingCatalog(pairs);
      subscribeCaptureCatalog(latestUniverse.discovery);
      await durable.append({ event: 'universe_rotated', symbols: [...symbols],
        tradingSymbols: symbols.filter(orderReady),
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
  let nextExposureCheckAt = 0;
  ruleRefreshTimer = setInterval(() => {
    if (shutdownPending() || rotationPending || checkingSchedule || strategy.busy || ruleRefresh) return;
    if (strategy.incident?.retryable && Date.now() >= strategy.incident.nextCheckAt &&
        strategy.blockReason === 'awaiting_flat_confirmation') {
      ruleRefresh = strategy.recheckFlatConfirmation(() => !shutdownPending() && !rotationPending && accountSafety.guard.canEnter())
        .catch(error => {
          // A venue read failure is handled by the checker. A journal failure needs review.
          strategy.blockNewEntries('recovery_journal_failed');
          console.error('live-multi: could not record recovery ' + error.message);
        }).finally(() => { ruleRefresh = null; });
      return;
    }
    const hasBalance = balance > 0;
    if (!hasBalance || Date.now() - lastMarginReadAt >= marginRefreshIntervalMs) {
      ruleRefresh = refreshMargin(hasBalance ? 'periodic_idle' : 'retry')
        .catch(error => console.error('live-multi: margin retry failed ' + error.message))
        .finally(() => { ruleRefresh = null; });
      return;
    }
    const now = Date.now();
    if (now >= nextExposureCheckAt && !strategy.halted && !strategy.entriesBlocked &&
        (strategy.exposureState !== 'ready' || now - strategy.stateVerifiedAt >= 10_000)) {
      nextExposureCheckAt = now + 2500;
      const revision = strategy.exposureRevision;
      ruleRefresh = broker.account('BTCUSDT').then(account => {
        if (strategy.busy || strategy.exposureRevision !== revision || shutdownPending()) return;
        if (account.flat === true && account.openOrderCount === 0) {
          strategy.markExposureReady('background_account_verified');
        } else {
          strategy.markExposureUnknown('background_account_not_flat');
        }
      }).catch(() => {
        if (!strategy.busy && strategy.exposureRevision === revision) {
          strategy.markExposureUnknown('background_account_unavailable');
        }
      }).finally(() => { ruleRefresh = null; });
      return;
    }
    for (let offset = 0; offset < symbols.length; offset++) {
      const index = (refreshIndex + offset) % symbols.length;
      const symbol = symbols[index];
      const cached = broker.rulesCache.get(symbol);
      if (!leverageReady.has(symbol) || (cached && now - cached.at < 5 * 60_000)) continue;
      refreshIndex = (index + 1) % symbols.length;
      ruleRefresh = broker.rules(symbol, { refresh: true })
        .catch(error => console.error('live-multi: rule refresh failed ' + symbol + ' ' + error.message))
        .finally(() => { ruleRefresh = null; });
      break;
    }
  }, 1000).unref();
  // Occasional random position on a major pair, alongside the signal-driven run.
  // It obeys the same one-position-at-a-time rule: it only acts while the strategy
  // is ready and idle, and the signal path is blocked while it holds.
  // The first continuous window starts after startup and feed setup, not while
  // login, leverage/rule preparation, or browser warm-up is still in progress.
  if (!shutdownPending() && randomEntryHours.enabled && randomEntryHours.startedAt === null) {
    const activeHours = prepareRandomEntryHours(randomEntryHours, Date.now(), { activate: true });
    await saveRandomEntryHours(randomEntryHoursFile, activeHours);
    randomEntryHours = activeHours;
    await durable.append({ event: 'entry_hours_started',
      entrySchedule: entryScheduleStatus(Date.now(), entryOverride, dailyEntrySchedule, randomEntryHours) });
  }
  let nextMajorAccountCheckAt = 0;
  let nextMajorEntryAttemptAt = 0;
  randomTimer = setInterval(() => {
    if (checkingSchedule || changingControls || shutdownPending() || !allowNewEntries()) return;
    checkingSchedule = true;
    trackActiveWork((async () => {
    try {
      const now = Date.now();
      const slot = majorEntryCycle.pending[0];
      if (rotationPending || !slot || slot.ordersRemaining > 0 || now < slot.at ||
          now < nextMajorEntryAttemptAt || !(balance > 0) || !strategyRef ||
          strategyRef.busy || strategyRef.halted || strategyRef.entriesBlocked) return;
      const checkedAt = clock();
      const eligible = RANDOM_PAIRS.filter(symbol => orderReady(symbol) &&
        !strategyRef.entryCooldownReason(symbol, checkedAt));
      if (!eligible.length) return;
      const symbol = eligible[Math.floor(Math.random() * eligible.length)];
      if (strategyRef.exposureState !== 'ready') {
        if (now < nextMajorAccountCheckAt) return;
        const verified = await verifyMajorEntryExposure(strategyRef, symbol);
        nextMajorAccountCheckAt = Date.now() + 5000;
        if (!verified) return;
        await durable.append({ event: 'major_entry_exposure_verified', symbol });
        if (!allowNewEntries()) return;
      }
      const orderKind = Math.random() < 0.5 ? 'market' : 'ioc';
      const queued = majorEntryCycle;
      const majorLeverage = queued.majorLeverage ?? 20;
      let restoreLeverage = false;
      try {
      if (majorLeverage !== 20) {
        const account = await broker.account(symbol);
        if (account.flat !== true || account.openOrderCount !== 0) return;
        leverageReady.delete(symbol);
        restoreLeverage = true;
        await broker.setLeverage(symbol, majorLeverage);
        await broker.rules(symbol, { refresh: true });
      }
      if (!allowNewEntries()) return;
      const claimed = { ...queued, pending: queued.pending.slice(1) };
      await saveSchedule(majorEntryCycleFile, claimed);
      if (!allowNewEntries()) {
        await saveSchedule(majorEntryCycleFile, queued);
        return;
      }
      majorEntryCycle = claimed;
      console.error('random_entry ' + symbol + ' ' + orderKind);
      const result = await strategyRef.randomEntry({ symbol, orderKind, majorLeverage, holdMsMin: 300_000, holdMsMax: 900_000 });
      if (result.skipped && result.skipped !== 'unfilled') {
        await saveSchedule(majorEntryCycleFile, queued);
        majorEntryCycle = queued;
        nextMajorEntryAttemptAt = Date.now() + 5000;
        await durable.append({ event: 'major_entry_deferred', symbol, reason: result.skipped });
      }
      console.error('random_entry_result ' + JSON.stringify(result));
      } finally {
        if (restoreLeverage) {
          const account = await broker.account(symbol).catch(() => null);
          if (account?.flat === true && account.openOrderCount === 0) {
            try {
              await broker.setLeverage(symbol, 20);
              await broker.rules(symbol, { refresh: true });
              leverageReady.add(symbol);
            } catch { console.error('Major leverage restore failed for ' + symbol); }
          }
        }
      }
    } catch (error) {
      nextMajorEntryAttemptAt = Date.now() + 5000;
      console.error('random_entry_error ' + String(error?.message ?? error));
    } finally {
      checkingSchedule = false;
    }
    })());
  }, 1000);
  heartbeat = setInterval(() => {
    const b = Object.values(feeds).reduce((sum, f) => sum + f.binance, 0);
    const l = Object.values(feeds).reduce((sum, f) => sum + f.lbank, 0);
    const bb = Object.values(feeds).reduce((sum, f) => sum + f.binanceBook, 0);
    console.error('hb binanceFrames=' + b + ' binanceBookFrames=' + bb + ' lbankFrames=' + l +
      ' elapsedMs=' + (Date.now() - started));
    void durable.append({ event: 'feed_health', signalStats: strategy.signals.stats, entryGate: strategy.entryGate(),
      accountKey: accountSafety.runtime.accountKey, venuePermission: accountSafety.guard.snapshot(),
      entrySchedule: entryScheduleStatus(Date.now(), entryOverride, dailyEntrySchedule, randomEntryHours),
      heapUsedBytes: process.memoryUsage().heapUsed,
      capture: { pairs: capturePairCount, ...capture.totals },
      symbols: Object.fromEntries(symbols.map(symbol => [symbol, feedDiagnostics(symbol)])) }, { sync: false })
      .catch(error => console.error('feed health journal failed ' + error.message));
    void accountSafety.flush().catch(() => console.error('operational diagnostics save failed'));
    loopDelay.reset();
  }, 30000);
  if (runLimit && !shutdownPending()) {
    if (!await refreshMargin('ready')) throw Error('margin_balance_unavailable');
    if (!shutdownPending()) {
      await runLimit.activate();
      deadline = Math.min(deadline, runLimit.deadline);
      monitorRunLimit();
      await durable.append({ event: 'session_countdown_started', accountKey: accountSafety.runtime.accountKey,
        deadline, balance });
    }
  }
  if (!shutdownPending() && process.connected) process.send('running');
  while (!shutdownPending()) {
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  await drainActiveWork();
  await new Promise(r => setTimeout(r, 1500));
  // Verify the account is genuinely flat before claiming success. A dispatch
  // error must never be masked by an earlier completed trade.
  const finalAccount = await verifyFinalAccount();
  const drainVerified = operatorDrain && finalAccount?.flat === true && finalAccount.openOrderCount === 0;
  if (finalAccount === null) failure = failure ?? 'final_account_unverified';
  else if (finalAccount.flat !== true || finalAccount.openOrderCount !== 0) failure = 'exposure_at_exit';
  success = (completedTrades > 0 || drainVerified) && failure === null;
  if (!success && failure === null) failure = 'no_trade_before_deadline';
  stopFeedResources();
  await capture.close();
  const summary = { mode: 'live_multi_supervised', gate: 'removed_by_owner', startedAt: started,
    finishedAt: Date.now(), elapsedMs: Date.now() - started, pairs: symbols.length,
    success, failure, haltedReason, entrySeen, fill: fillRow, moveThresholdBps,
    completedTrades, lastFlatAt, balance, limitStopReason,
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
  await transport.close();
  await accountSafety.close();
  await lock.release();
  process.exitCode = success ? 0 : 1;
  if (runLimit && limitStopReason && shutdownAccountVerified && process.connected) {
    await new Promise(resolve => process.send({ type: 'account-limit-flat', reason: limitStopReason }, () => resolve()));
  }
  if (process.connected) process.disconnect();
} catch (error) {
  requestShutdown();
  console.error(JSON.stringify({ failed: true, reason: String(error?.message ?? error),
    shutdown: 'draining_active_work' }));
  await drainActiveWork();
  if (broker && !shutdownAccountVerified && (submitted || exposureUnknown)) await verifyFinalAccount();
  stopFeedResources();
  await capture?.close().catch(() => {});
  clearInterval(keepAlive);
  try { await transport.close(); } catch {}
  try { await accountSafety?.close(); } catch {}
  try { await durable.close(); } catch {}
  try { await lock.release(); } catch {}
  process.exitCode = 1;
  if (process.connected) process.disconnect();
}
