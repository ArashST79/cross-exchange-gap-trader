#!/usr/bin/env node
import { openKharaki2, drawFeeSymbol, feeSymbols, feeLeverage, feeQuantity, prepareFeeLeverage } from './live/kharaki2.mjs';
import { KHARAKI } from './live/lbank-kharaki.mjs';
import { classicReader, readClassicPage, reachedTarget } from './live/classic-margin.mjs';
import { createHash } from 'node:crypto';
import { openPairLocks } from './live/pair-loss-locks.mjs';
import { atFixedLeverage, supportsFixedLeverage, classicSettings } from './live/lbank-kharaki-settings.mjs';
import { createResearchRecorder } from './research/recorder.mjs';
import { entryPriceWeightFile, readEntryPriceWeight, validEntryPriceWeight } from './live/jump-gap-entry.mjs';
import { jumpGapEntry } from './live/jump-gap-entry.mjs';
import { ExperimentProfiles, profileFile, profileStateFile, readProfile, validateProfile, applyLiveProfile, entryFeatures, tradingDecision } from './live/experiment-profiles.mjs';
import { confirmedJumpPolicy, jumpThresholdFile, readJumpThreshold, validJumpThreshold } from './live/confirmed-jump-signals.mjs';
import { entriesActive, entryOverrideFile, entryScheduleFile, readEntryOverride, readEntrySchedule } from './live/entry-hours.mjs';
import { validateDailySchedule } from './live/daily-entry-schedule.mjs';
// Supervised multi-symbol live run. The execution gate is intentionally removed
// at the owner's explicit instruction. Trading is continuous: after each verified
// flat the runner keeps watching, with a 60 s gap between completed trades. Not for
// unattended use.
import { existsSync } from 'node:fs';
import { readFile, unlink } from 'node:fs/promises';
import { Market, Strategy, clock } from './strategy.mjs';
import { discover } from './universe.mjs';
import { selectLiveMovers } from './live-movers.mjs';
import { scanHotCoins } from './scan-hot-coins.mjs';
import { saveSchedule } from './live/random-schedule.mjs';
import { countMajorSend, disableFeeMode, enableFeeMode, entryCooldownMultiplier, hourlyMajorDue, updateFeeBalance,
  countGapOrder, deferMajorEntry, majorEntryCycleFile, ordersPerMajor, prepareMajorEntryCycle, readMajorEntryCycle, setMajorOrderCount, validMajorCount, verifyMajorEntryExposure } from './live/major-entry-cycle.mjs';
import { createMarketCapture } from './live/market-capture.mjs';
import { entryMarginPlan, entrySizingLeverage } from './live/entry-margin.mjs';
import { MinuteVolatility, prefillMinuteVolatility } from './live/minute-volatility.mjs';
import { DurableJournal } from './live/journal.mjs';
import { acquireLock } from './live/lock.mjs';
import { LbankFuturesBroker } from './live/lbank-broker.mjs';

let experimentProfile = readProfile(profileFile);
let experiment;
let experimentError = null;
let entryPolicyRevision=0;
import { reachedPhase } from './live/fee-recovery.mjs';
const phase = process.env.LBANK_PLAN_PHASE ? JSON.parse(process.env.LBANK_PLAN_PHASE) : null;
let phaseReached = false, restricted = false;
let operatorDrain = false;
let restartDrain = false;
let entryOverride = null;
let dailyEntrySchedule = null;
let receivedEntryOverride = false;
let changingControls = false;
process.on('message', message => {
  if (message === 'drain' || message === 'drain-for-restart') {
    operatorDrain = true;
    restartDrain = message === 'drain-for-restart';
  }
  if (message?.type === 'entry-override') {
    entryOverride = message.override;
    receivedEntryOverride = true;
  }
  if (message?.type === 'lbank-controls') void changeControls(message);
});
if (phase) {
  if (!process.connected) throw Error('missing_plan_supervisor');
  process.once('disconnect',()=>{operatorDrain=true;});
  await new Promise(resolve=>{
    process.once('message',message=>{if(message!=='phase-start') operatorDrain=true; resolve();});
    process.send('phase-ready');
  });
}
process.channel?.unref();

if(process.env.LBANK_ENABLE_LIVE!=='1'){console.error('Set LBANK_ENABLE_LIVE=1 to explicitly enable the LBank cycle runner.');process.exit(1);}
if (existsSync('lbank-live.pause')) {
  console.error('LBank live trading is paused (lbank-live.pause).');
  process.exit(2);
}

process.env.CDP_HOST ??= '127.0.0.1';
process.env.CDP_PORT ??= '18800';
const kharaki2 = process.env.LBANK_PRESET === 'kharaki2';
const kharaki = kharaki2 || (process.env.LBANK_PRESET ?? 'kharaki') === 'kharaki';
const classic = kharaki || Boolean(phase);
const { createLbankTransport } = await import('./live/lbank-transport.mjs');

const maxSeconds = Number(process.argv[2] ?? 0); // 0 = no deadline
// Legacy constructor field; live signals use the 80 bps LBank-cycle policy below.
const moveThresholdBps = Number(process.env.LIVE_MOVE_BPS ?? 100);
const started = Date.now();
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const journalPath = 'live-multi-orders-' + stamp + '.jsonl';
const resultPath = 'live-multi-result-' + stamp + '.json';
const lock = await acquireLock('live-multi.lock', { breakStale: true });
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
    await scanHotCoins({ save: false });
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
  grants: { submitOrders: true, cancelOrders: true, setLeverage: kharaki, transferFunds: false },
  execution: { slippageBps: 10 },
  exit: { holdMsMin: 3000, holdMsMax: 5000 },
};

if (kharaki) {
  if (kharaki2) authorization.scope.feeSymbols = feeSymbols;
  Object.assign(authorization.scope, { preset: KHARAKI.name, leveragePolicy: 'fixed', leverage: KHARAKI.leverage,
    maxOrderNotionalUsdt: Number.MAX_VALUE, maxBaseQuantity: Number.MAX_VALUE, maxTotalNotionalUsdt: Number.MAX_VALUE });
  authorization.exit = { holdMsMin: KHARAKI.minHoldMs, holdMsMax: KHARAKI.maxHoldMs };
}

const market = new Market({ historyMs: 12_000 });
const stop = new AbortController();
const volatility = new MinuteVolatility();
if (!kharaki) void prefillMinuteVolatility(volatility, [...movers, ...pairs], stop.signal);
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
let fillRow = null, flatRow = null;
let balance = null;
// Profit-target drain: when the balance has grown this much above the session's
// starting balance, block new entries and let the verified-flat drain path close
// the run. 0 disables it. Never used to kill the process directly.
const profitTargetUsdt = Number(process.env.LBANK_PROFIT_TARGET_USDT ?? 0);
let startingBalance = null;
let resumeStart = null;
let rotationPending = false;
let majorEntryCycle;
const conservativeSizing = new Set();
let checkingSchedule = false;
let cycleWrites = Promise.resolve();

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

async function changeControls({ id, action, threshold, schedule, profile }) {
  const reply = status => process.connected && process.send({ type: 'lbank-controls-result', id, status }, () => {});
  if (phase) return reply("Fee recovery plan controls are fixed.");
  if (kharaki && !['set-gap','set-entry-price-weight'].includes(action)) {
    reply('Kharaki uses gap entries around the clock.');
    return;
  }
  if (!strategyRef || operatorDrain || changingControls || (!['set-gap','set-experiment-profile'].includes(action) && checkingSchedule)) {
    reply('The runner is busy with another change or a major entry. Try again shortly.');
    return;
  }
  changingControls = true;
  try {
    if(action==='set-experiment-profile'){
      try{
        const next=applyLiveProfile(experiment,profile,profileFile);
        experiment=next;experimentProfile=next.profile;experimentError=null;entryPolicyRevision++;
        await durable.append({event:'experiment_profile_changed',experimentProfile,entryPolicyRevision,at:{wallMs:Date.now()}});
      }catch(error){experimentError='experiment_profile_persistence_failed';throw error}
    } else if (action === 'reset-hunter-usage' && experiment?.profile.enabled) {
      const at = Date.now();
      experiment.resetUsage(at);
      entryPolicyRevision++;
      await durable.append({ event: 'hunter_usage_reset', experimentProfile, entryPolicyRevision, at });
    } else if (action === 'set-gap' && validJumpThreshold(threshold)) {
      await saveSchedule(jumpThresholdFile, threshold);
      strategyRef.signals.setThreshold(threshold);
    } else if (action === 'set-entry-price-weight' && validEntryPriceWeight(threshold)) {
      await saveSchedule(entryPriceWeightFile, threshold);
      strategyRef.risk.entryReferenceShare = threshold / 100;
    } else if (action === 'set-hunter-variation' && experiment?.profile.enabled) {
      const next = validateProfile({ ...experimentProfile, hunterVariation: threshold });
      await saveSchedule(profileFile, next);
      experimentProfile = next;
      experiment.profile = next;
      experiment.tick();
    } else if (action === 'fee-mode-off') {
      await updateMajorCycle(disableFeeMode);
    } else if (action === 'fee-mode-on' || action === 'fee-mode-on-large') {
      if (!majorEntryCycle.feeMode) {
        if (strategyRef.busy || rotationPending) return reply('Enable Fee mode when the account is flat and idle.');
        await ruleRefresh;
        const account = await broker.account('BTCUSDT');
        if (account.flat !== true || account.openOrderCount !== 0) return reply('Fee mode needs a flat account to capture its target.');
        if (!await refreshMargin('fee_mode_start')) return reply('Could not read the current available margin.');
        const target = balance;
        await updateMajorCycle(state => enableFeeMode(state, target, action === 'fee-mode-on-large'));
      }
    } else if (action === 'defer-major') {
      await updateMajorCycle(deferMajorEntry);
    } else if (action === 'set-entry-schedule') {
      const next = validateDailySchedule(schedule);
      await saveSchedule(entryScheduleFile, next);
      dailyEntrySchedule = next;
      if (!entryOverride?.alwaysActive) entryOverride = null;
    } else if (action === 'set-major' && validMajorCount(threshold)) {
      await updateMajorCycle(state => setMajorOrderCount(state, threshold));
    } else {
      reply('Invalid control setting');
      return;
    }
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
const routineDiagnostics = new Set([
  'signal', 'preflight_timing', 'size_selected', 'size_clamped_to_risk_limit',
  'size_clamped_to_max_volume',
]);

let research;
let pairLocks;
let loop, verifyLoopAccount;
function publishLoop(state) {
  if (process.connected) process.send({ type: 'kharaki2', state }, () => {});
  console.error('Kharaki2 phase=' + state.phase + ' base=' + state.base + ' target=' + state.target +
    ' blocked=' + state.blocked + ' restore=' + state.restore);
}
function pairLockError(error) {
  operatorDrain = true;
  console.error('Kharaki pair lock update failed:', error.code ?? error.name);
}
async function tap(row) {
  try { research?.event(row, { diagnostic: routineDiagnostics.has(row.event) }); }
  catch (error) { console.error('Research event failed:', error.code || error.name); }
  if (routineDiagnostics.has(row.event)) return;
  pairLocks?.observe(row);
  if (row.event === 'flat_verified' || (row.event === 'flat_verified_recovery' && row.hadExposure === true)) {
    row = { ...row, nextEntryAt: strategyRef?.globalCooldownUntil };
  }
  // Entry attempts flush durably BEFORE the submission leaves; every other row
  // keeps the broker fsync policy while preserving the 26001 sizing signal.
  if (row.event === 'order_intent' && row.phase === 'open' && !row.reduceOnly) {
    row = { ...row, sendMayPrecedeFlush: true };
  }
  if (row.event === 'order_send_attempt' && row.phase === 'open' && row.reduceOnly === false) {
    const { written, flushed } = durable.appendBeforeSend(row);
    void flushed.catch(error => {
      // Continue managing any order already sent and drain before another entry.
      operatorDrain = true;
      console.error('Entry journal flush failed:', error.code ?? error.name);
    });
    await written;
  } else {
    await durable.append(row, { sync: row.event !== 'exposure_state' && row.event !== 'order_intent' });
  }
  if (phase && row.event === 'order_send_returned' && Number(row.code) === 20003) {
    restricted = operatorDrain = true;
    await durable.append({event:'fee_recovery_restricted',code:20003});
  }
  if (row.event === 'order_send_returned' && row.reduceOnly === false && row.code === 26001) {
    conservativeSizing.add(row.symbol);
  }
  if (row.event === 'order_send_returned' && row.majorEntrySource && majorEntryCycle?.feeMode?.hour) {
    await updateMajorCycle(state => countMajorSend(state, row.majorSentAt));
  }
  if (!kharaki && (!experimentProfile.enabled || majorEntryCycle?.feeMode) && majorEntryCycle && row.event === 'order_ack' && row.phase === 'open' && row.random === false &&
      row.status === 'accepted' && row.orderId) {
    await updateMajorCycle(state => countGapOrder(state, row));
  }
  if (row.event === 'order_send_attempt') submitted = true;
  if (row.event === 'order_fill' && row.phase === 'open') { entrySeen = true; fillRow = row; }
  if (row.event === 'flat_verified' || (row.event === 'flat_verified_recovery' && row.hadExposure === true)) {
    flatRow = row; completedTrades++; lastFlatAt = Date.now(); exposureUnknown = false;
    haltToken++;
    console.error('trade_completed count=' + completedTrades + ' event=' + row.event);
    if (loop?.snapshot().restore) await loop.closed(lastFlatAt).catch(pairLockError);
    else if (pairLocks) await pairLocks.closed(row).catch(pairLockError);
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

const transport = await createLbankTransport(classic ? { sessionFile: null, directOrders: false, directH2: false } : {});
const marginRefreshIntervalMs = classic ? 10_000 : 30_000;
let lastMarginReadAt = 0;
let readKharakiMargin, lastMarginFailure, lastMarginAttempt = 0;
const classicLib = classic ? await import('./lbank/lbank-lib.mjs') : null;
if (classicLib) classicLib.selectClassicFutures();
async function refreshMargin(reason) {
  const previousBalance = balance;
  balance = null;
  // Allow the venue's available balance to settle after a confirmed close.
  if (reason === 'confirmed_close') await new Promise(resolve => setTimeout(resolve, 750));
  lastMarginAttempt = Date.now();
  let reading;
  try {
    reading = classic ? await readKharakiMargin(reason) : {balance:await transport.marginBalance()};
  } catch { reading = {error:'margin_transport_failed'}; }
  if ((phase || kharaki2) && reading.source !== 'api') reading = {error:reading.error || 'api_balance_required'};
  const refreshed = reading.balance;
  if (!Number.isFinite(refreshed) || refreshed <= 0) {
    if (phase && refreshed === 0 && reason === 'confirmed_close') operatorDrain = true;
    const issue=reading.error || 'no_available_margin';
    if (lastMarginFailure !== issue || reason === 'confirmed_close') {
      await durable.append({event:'margin_refresh_unavailable',reason,issue,previousBalance,code:reading.code});
    }
    lastMarginFailure=issue;
    return false;
  }
  lastMarginFailure=null;
  await durable.append({event:'margin_balance_refreshed',reason,previousBalance,balance:refreshed,
    source:reading.source, panel:reading.panel, discrepancy:reading.discrepancy});
  if (startingBalance === null && Number.isFinite(refreshed) && refreshed > 0) {
    startingBalance = resumeStart ?? refreshed;
    if (profitTargetUsdt > 0) {
      console.error('profit_target armed: start=' + startingBalance + ' target=+' + profitTargetUsdt);
      await durable.append({ event: 'profit_target_armed', startingBalance, profitTargetUsdt });
    }
  }
  if (loop) {
    // Margin is reserved while a position is open. Never treat this as a loss.
    if (reason !== 'startup' && reason !== 'confirmed_close' && reason !== 'fee_preflight') {
      const account = await broker.account('BTCUSDT');
      if (!account.flat || account.openOrderCount !== 0 || strategyRef?.busy) return false;
    }
    if (!await verifyLoopAccount()) { operatorDrain = true; return false; }
    const before = loop.snapshot();
    await loop.observe(refreshed).catch(pairLockError);
    const state = loop.snapshot();
    if (state.blocked || state.saving) return false;
    if (state.complete) operatorDrain = true;
    if (reason === 'startup' || before.base !== state.base || before.phase !== state.phase || state.complete)
      await durable.append({ event: 'kharaki2_phase', phase: state.phase, stage: state.stage, complete: state.complete, base: state.base, target: state.target, balance: refreshed });
  }
  balance = refreshed;
  lastMarginReadAt = reading.at ?? Date.now();
  if (phase && !operatorDrain && reachedPhase(phase,balance)) {
    phaseReached = operatorDrain = true;
    await durable.append({event:'phase_threshold',stage:phase.stage,balance,target:phase.target});
  }
  if (!operatorDrain && reachedTarget(balance, startingBalance, profitTargetUsdt)) {
    operatorDrain = true;
    await durable.append({event:'profit_target_reached',reason,startingBalance,balance,
      profitUsdt:+(balance-startingBalance).toFixed(8),profitTargetUsdt});
  }
  if (majorEntryCycle?.feeMode && (reason === 'confirmed_close' ||
      (!strategyRef?.busy && strategyRef?.exposureState === 'ready'))) {
    await updateMajorCycle(state => updateFeeBalance(state, refreshed));
  }
  return true;
}
console.error('live-multi: transport created');
await durable.append({ event: 'startup_env_snapshot', cwd: process.cwd(),
  sizingLeverage: entrySizingLeverage, leverageChangesEnabled: authorization.grants.setLeverage,
  directOrders: kharaki ? '0' : process.env.LBANK_DIRECT_ORDERS ?? null,
  directH2: kharaki ? '0' : process.env.LBANK_DIRECT_H2 ?? null,
  directAfterEntries: process.env.LBANK_DIRECT_AFTER_ENTRIES ?? null,
  signingKeyPresent: Boolean(process.env.LBANK_WEB_SIGNING_KEY_B64),
  cdpPort: process.env.CDP_PORT ?? null });
let broker;
let capture;
let ruleRefreshTimer;
let ruleRefresh;
try {
  await transport.warm();
  console.error('live-multi: transport warm');
  const readPage = () => classicLib.withPage(c=>c.eval('('+readClassicPage.toString()+')()'));
  const accountFingerprint = async () => (await readPage())?.uid;
  const originalAccount = classic ? await accountFingerprint() : null;
  if (classic && !originalAccount) throw Error('kharaki_requires_signed_in_classic_futures');
  if (classic) {
    const accountKey = createHash('sha256').update(originalAccount).digest('hex');
    if (kharaki2) {
      verifyLoopAccount = async () => originalAccount === await accountFingerprint();
      loop = await openKharaki2('kharaki2-' + accountKey + '.json', publishLoop, process.env.LBANK_KHARAKI2_FOUR_STAGE === '1');
      if (loop.snapshot().complete) throw Error('kharaki2_plan_complete');
      if (loop.snapshot().blocked) throw Error('kharaki2_risk_control_20003');
      const request = transport.request.bind(transport);
      transport.request = async options => {
        const response = await request(options);
        if (Number(response?.code) === 20003 && !loop.snapshot().blocked) {
          await loop.block().catch(pairLockError);
          console.error('Kharaki2 entries paused by LBank risk control (20003)');
        }
        return response;
      };
    }
    if (phase && phase.account !== accountKey) throw Error('fee_recovery_account_mismatch');
    classicLib.bindClassicAccount(originalAccount);
    readKharakiMargin = classicReader(transport, readPage, originalAccount);
    // A deployment may resume a specific run without moving its absolute stop.
    const baseline = 'resume-margin-' + accountKey + '.json';
    if (!phase && existsSync(baseline)) {
      const record=JSON.parse(await readFile(baseline,'utf8'));
      if (record.profitTargetUsdt === profitTargetUsdt && Number.isFinite(record.start) && record.start>0)
        resumeStart=record.start;
    }
    if (kharaki) pairLocks = await openPairLocks('pair-loss-locks-' + accountKey + '.json');
    if (kharaki) console.error('Kharaki pair entry locks: ' + (pairLocks.blockedSymbols().join(', ') || 'none'));
  }
  try {
    const accountUid = classic ? originalAccount : await transport.researchAccountUid().catch(() => null);
    research = createResearchRecorder({ market, runtime: process.cwd(), journalPath,
      sessionId: stamp, startedAt: started, accountUid,
      accountLabel: process.env.RESEARCH_ACCOUNT_LABEL || null,
      settings: { ...(kharaki ? {preset: kharaki2 ? 'Kharaki2' : KHARAKI.name} : {}), experimentProfile, legacyConstructorMoveThresholdBps: moveThresholdBps } });
  } catch (error) { console.error('Research recorder startup failed:', error.code || error.name); }

  broker = new LbankFuturesBroker({ transport, journal: tap, authorization, pairLocks, feeEntryAllowed,
    volumeMultiple: 1, entryFillGraceMs: 800, ruleTtlMs: 30 * 60_000,
    venueSymbols: new Map(pairs.map(pair => [pair.symbol, pair.lbank.symbol])) });
  console.error('live-multi: broker ready');
  if (phase) await durable.append({event:'fee_recovery',stage:phase.stage,preset:phase.preset,initial:phase.initial,target:phase.target});
  const startupExposureSource = kharaki ? 'kharaki_startup_flat_verified' : 'operator_managed_startup';
  if (classic) {
    const snapshot = await broker.account(pairs[0].symbol);
    if (!snapshot.flat || snapshot.openOrderCount !== 0) throw Error('account_not_flat_at_startup');
  }
  console.error('live-multi: ' + startupExposureSource);
  if (!await refreshMargin('startup') && (!kharaki || phase)) throw new Error('margin_balance_unavailable');
  if (!kharaki) {
    const previousMajorCycle = await readMajorEntryCycle(majorEntryCycleFile);
    const normal = disableFeeMode(previousMajorCycle);
    majorEntryCycle = prepareMajorEntryCycle(normal,
      normal?.customOrderCount ? normal.ordersPerMajor : ordersPerMajor);
    if (phase) {
      majorEntryCycle = updateFeeBalance(enableFeeMode(majorEntryCycle, phase.initial), balance);
    }
    if (majorEntryCycle !== previousMajorCycle) {
      await saveSchedule(majorEntryCycleFile, majorEntryCycle);
      await durable.append({ event: 'major_entry_cycle_reset', ordersPerMajor: majorEntryCycle.ordersPerMajor });
    }
  }
  console.error('live-multi: margin balance ' + balance);
  const settings = kharaki ? classicSettings(broker) : null;
  const priority = new Map();
  const confirmed20 = new Set();
  let nextFixedChangeAt = 0;
  let leverageChanging = false, refreshCursor=0, coldSignal=false;
  let lastIdentityAt=0;
  const walletFresh=()=>balance>0 && Date.now()-lastMarginReadAt<=15000;
  function feeEntryAllowed(symbol) {
    if (!loop?.canFee(symbol) || !feeSymbols.includes(symbol) || !checkingSchedule || !walletFresh() ||
        operatorDrain || changingControls || stop.signal.aborted || rotationPending || Date.now()-lastIdentityAt > 15000) return false;
    const row = settings.get(symbol);
    return row?.long === feeLeverage && row.short === feeLeverage;
  }
  const orderReady = symbol => !pairLocks?.blocked(symbol) && (!kharaki || atFixedLeverage(settings.get(symbol))) &&
    broker.rulesCache.get(symbol)?.rules.contractMultiplier === 1;
  async function syncFixedLeverage(symbol) {
    const row = await settings.refresh(symbol);
    if (atFixedLeverage(row)) { confirmed20.add(symbol); return true; }
    confirmed20.delete(symbol);
    if (!supportsFixedLeverage(row) || operatorDrain || stop.signal.aborted || strategyRef?.busy) return false;
    if (Date.now() < nextFixedChangeAt) return false;
    leverageChanging = true;
    try {
      const account = await broker.account(symbol);
      if (!account.flat || account.openOrderCount !== 0 || originalAccount !== await accountFingerprint() ||
          operatorDrain || stop.signal.aborted || strategyRef?.busy || rotationPending) return false;
      settings.invalidate(symbol);
      await broker.setLeverage(symbol, KHARAKI.leverage);
      broker.rulesCache.delete(symbol);
      const verified = await settings.refresh(symbol);
      if (!atFixedLeverage(verified)) throw Error('fixed_leverage_readback_failed');
      confirmed20.add(symbol);
      return true;
    } catch (error) {
      settings.invalidate(symbol);
      nextFixedChangeAt = Date.now() + 30000;
      console.error('LBank 20x setup deferred for ' + symbol + ': ' + error.message);
      return false;
    } finally {
      nextFixedChangeAt = Math.max(nextFixedChangeAt, Date.now() + 2000);
      leverageChanging = false;
    }
  }
  if (kharaki) {
    for (const pair of new Set([pairs[0], ...movers.slice(0, 3)])) {
      if (loop && !loop.canGap()) break;
      if (!operatorDrain && balance > 0) await syncFixedLeverage(pair.symbol);
    }
    lastIdentityAt = originalAccount === await accountFingerprint() ? Date.now() : 0;
    await durable.append({ event: 'kharaki_setup', leverage: KHARAKI.leverage, verified: confirmed20.size,
      monitored: symbols.length, marginShare: KHARAKI.marginShare, holdMs: [KHARAKI.minHoldMs, KHARAKI.maxHoldMs] });
  } else {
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
  }
  // Owner rule: margin per trade is 60%-90% of the BALANCE (not of a fraction of
  // it). At 20x that is a large position, so the stop and the 10 s window matter.
  // Margin rule, in order of precedence:
  //   1. 60-90% of balance, but never more than 500 USDT per trade;
  //   2. if that band would start above 500, draw uniformly from 100-500 instead.
  // A margin rejection reduces the budget for later signals on that symbol.
  // The 20x multiplier is local sizing arithmetic and never sets venue leverage.
  const marginPlan = symbol => {
    const plan = entryMarginPlan(balance);
    if (!plan || !conservativeSizing.has(symbol)) return plan;
    return { ...plan, minUsdt: plan.minUsdt / 2, maxUsdt: plan.maxUsdt / 2 };
  };
  const persistedEntryOverride = await readEntryOverride(entryOverrideFile);
  dailyEntrySchedule = await readEntrySchedule(entryScheduleFile);
  const jumpThreshold = await readJumpThreshold(jumpThresholdFile);
  const entryReferenceShare = await readEntryPriceWeight(entryPriceWeightFile) / 100;
  if (!receivedEntryOverride) entryOverride = persistedEntryOverride;
  if (!kharaki) experiment = new ExperimentProfiles(experimentProfile, profileStateFile);
  const allowNewEntries = (at = Date.now()) => {
    if (phase && (operatorDrain || !walletFresh() || Date.now()-lastIdentityAt>15000)) return false;
    if (loop && !loop.canGap()) return false;
    if (kharaki) return !changingControls && !operatorDrain && !leverageChanging && Date.now()-lastIdentityAt<=15000 && walletFresh();
    if(changingControls||experimentError)return false;
    if (phase && !experimentProfile.enabled) return true;
    if (!experimentProfile.enabled) return entriesActive(at, entryOverride, dailyEntrySchedule);
    if (entryOverride?.alwaysActive === true) return true;
    try { return experiment.active(at); }
    catch { experimentError = 'experiment_persistence_failed'; return false; }
  };
  strategyRef = null;
  const hourlyMajorAllowed = () => !changingControls && !operatorDrain && !stop.signal.aborted &&
    allowNewEntries() && hourlyMajorDue(majorEntryCycle, balance);
  const strategy = new Strategy({ market, broker, journal: tap, now: clock,
    moveThresholdBps, globalCooldownMs: kharaki ? 0 : 60000, pairCooldownMs: kharaki ? 0 : 60000, minAttemptGapMs: kharaki ? 0 : 20000,
    cooldownJitter: 0.3,
    // Ready stays valid until a bot action invalidates it. Reconcile unknown outcomes only.
    readyMaxAgeMs: kharaki ? 15000 : Infinity,
    canEnter: signal => (!phase || allowNewEntries()) && !changingControls && !operatorDrain && !rotationPending && !checkingSchedule &&
      !(!kharaki && majorEntryCycle.pending[0]?.at <= Date.now() && !majorEntryCycle.pending[0].ordersRemaining) &&
      balance > 0 && orderReady(signal.symbol),
    risk: { preset: kharaki ? KHARAKI.name : null,
      feeEntryAllowed,
      feeSize: (symbol, price) => feeEntryAllowed(symbol) ? feeQuantity(settings.get(symbol), balance, price) : null,
      prepareCandidate: kharaki ? ({symbol}) => {
        if (loop && !loop.canGap()) return;
        if (pairLocks.blocked(symbol)) return;
        priority.set(symbol,Date.now());
        if (settings.get(symbol) || strategy.busy || coldSignal || operatorDrain || !allowNewEntries()) return;
        coldSignal = true;
        return settings.refresh(symbol).finally(() => { coldSignal = false; });
      } : undefined,
      kharakiSize:(symbol,side,price)=>allowNewEntries() ? settings?.size(symbol,side,price,balance) : null,
      maxNotionalUsdt: kharaki ? Number.MAX_VALUE : 100000, marginPlan,
      maxBaseQuantity: kharaki ? Number.MAX_VALUE : 1e9, slippageBps: 10,
      holdMsMin: kharaki ? KHARAKI.minHoldMs : 3000, holdMsMax: kharaki ? KHARAKI.maxHoldMs : 5000, leveragePolicy: 'accept_current', leverage: entrySizingLeverage,
      lbankStagedExits: !kharaki,
      hourlyMajorAllowed,
      entryCooldownMultiplier: () => entryCooldownMultiplier(majorEntryCycle),
      majorMarginPlan: () => majorEntryCycle?.feeMode?.largeSizing
        ? { minUsdt: balance * 0.70, maxUsdt: balance } : marginPlan(),
      emergencySlippageBps: 30, feeRate: 0.0006,
      marketStopExit: true, closeIocFallbackMs: 1000,
      stopPolicyFor: (symbol, at) => volatility.plan(symbol, at),
      signalMode: 'confirmed_binance_jump', jumpConfirmations: 1,
      entryPricing: 'binance_jump', exitGapMode: 'random',
      gapEntryOrderKind: 'ioc', entryReferenceShare,
      cycleRetries: false, cycleEntryCancelDelayMs: 1000, cachedOnlyPreflight: true, manualClosePollMs: 10_000,
      entriesActive: allowNewEntries,
      entryPolicyRevision:()=>entryPolicyRevision,
      observeCandidate: (signal, quote) => {
        if (!kharaki && experimentProfile.enabled) {
          const plan = jumpGapEntry(signal, quote, broker.cachedRules(signal.symbol), strategy.risk.entryReferenceShare);
          if (plan.ok && Number.isFinite(plan.price)) experiment.observe(signal.symbol, signal.at.wallMs, quote, signal.side, plan.price);
        }
      },
      entryExperiment: kharaki ? undefined : ({ order, quote, at }) => {
        if(!experimentProfile.enabled)return {allowed:true};
        const features = order.random ? null : entryFeatures(quote, order);
        const decision = order.random ? { allowed: true, reason: 'scheduled_major_entry' }
          : tradingDecision(experimentProfile.tradingMode, features);
        const audit = { profile: experimentProfile, features, decision, at };
        if (!decision.allowed) return { ...decision, audit };
        try {
          if (!experiment.reserve(Date.now())) return { allowed: false, reason: 'experiment_hourly_cap', audit };
        } catch {
          experimentError = 'experiment_persistence_failed';
          return { allowed: false, reason: experimentError, audit };
        }
        return { ...decision, audit };
      },
      requireDepth: !kharaki } });
  strategy.signals.setThreshold(jumpThreshold);
  strategyRef = strategy;
  function checkConfirmedJump(symbol, at) {
    const signal = strategy.takeConfirmedJump(symbol, at);
    if (!signal) return;
    const work = strategy.onSignal(signal);
    pending.add(work);
    work.catch(() => { failure = 'dispatch_error'; stop.abort(); }).finally(() => pending.delete(work));
  }
  strategy.markExposureReady(startupExposureSource);
  await durable.append({ event: 'startup_exposure_ready', source: startupExposureSource });
  await durable.append({ event: 'entry_signal_policy', signalMode: 'confirmed_binance_jump',
    ...confirmedJumpPolicy, thresholdBps: jumpThreshold, confirmations: strategy.signals.confirmations,
    maxAttempts: 1, orderKind: 'ioc', entryReferenceShare });
  await durable.append(kharaki ? { event: 'exit_order_policy', preset: KHARAKI.name, firstOrderKind: 'market', reduceOnly: true,
    holdMsMin: KHARAKI.minHoldMs, holdMsMax: KHARAKI.maxHoldMs } : { event: 'exit_order_policy', firstOrderKind: 'ioc', fallbackOrderKind: 'market',
    fallbackDelayMs: strategy.risk.closeIocFallbackMs, stopOrderKind: 'market', reduceOnly: true });
  if (process.env.LBANK_CONTINUOUS_CAPTURE === '1') {
    capture = await createMarketCapture('market-capture',
      error => console.error('market capture write failed ' + (error.code ?? error.name)));
  }

  const socketTimers = new Set();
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
    capture?.record(symbol, 'binance-book', at.wallMs, Number(d.E), [bid, ask, Number(d.B), Number(d.A)]);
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
    capture?.record(symbol, 'binance-trade', at.wallMs, d.T, [price, Number(d.q), d.a]);
    if (captureOnly) return true;
    feeds[symbol].binance++; feeds[symbol].binanceAt = at.wallMs; feeds[symbol].binanceExchangeMs = d.T;
    if (!kharaki && Math.abs(at.wallMs - d.T) <= 500) volatility.observe(symbol, price, d.T);
    feeds[symbol].binanceWireLagMs = at.wallMs - d.E;
    const work = strategy.trade(symbol, { at, price, exchangeMs: d.T, eventMs: d.E, id: d.a });
    pending.add(work);
    work.catch(error => { failure = 'dispatch_error'; stop.abort(); }).finally(() => pending.delete(work));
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
        capture?.record(symbol, 'lbank-book', at.wallMs, exchangeMs, [bid, ask]);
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
      capture?.record(symbol, 'lbank-book', at.wallMs, exchangeMs, [bid, ask]);
      const levels = (rows, side) => rows.map(([price, quantity]) => [Number(price), Number(quantity) * 1])
        .sort((a, b) => side * (a[0] - b[0]));
      lastExchangeMs = exchangeMs;
      feeds[symbol].lbank++; feeds[symbol].lbankAt = at.wallMs; feeds[symbol].lbankExchangeMs = exchangeMs;
      const depth = { bids: levels(d.b, -1), asks: levels(d.s, 1) };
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
  function subscribeCaptureCatalog(catalog) {
    if (!capture) return;
    const trading = new Set(symbols);
    const extra = catalog.filter(pair => !trading.has(pair.symbol));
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
    if (stop.signal.aborted || operatorDrain || rotationWork || checkingSchedule ||
        (Date.now() < nextRotationAt && !existsSync('live-rotation.request'))) return;
    rotationWork = (async () => {
      await unlink('live-rotation.request').catch(error => { if (error.code !== 'ENOENT') throw error; });
      const latestUniverse = await discover();
      const nextPairs = eligiblePairs(latestUniverse);
      if (!nextPairs.length) throw Error('no_compatible_lbank_pairs');
      const freshMovers = await rankMovers(latestUniverse);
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
      while (!stop.signal.aborted && (strategy.busy || checkingSchedule)) {
        await new Promise(resolve => setTimeout(resolve, 500));
      }
      if (stop.signal.aborted) return;
      await ruleRefresh;
      for (const pair of nextPairs) {
        if (!before.has(pair.symbol)) {
          authorization.scope.symbols.push(pair.symbol);
          broker.venueSymbols.set(pair.symbol, pair.lbank.symbol);
          feeds[pair.symbol] = { binance: 0, binanceBook: 0, lbank: 0,
            binanceAt: null, lbankAt: null, binanceExchangeMs: null, lbankExchangeMs: null, invalid: 0 };
          try {
            await broker.rules(pair.symbol, { refresh: true });
          } catch (error) {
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
        strategy.signals.invalidate(symbol);
        if (feeds[symbol]) { feeds[symbol].binanceAt = null; feeds[symbol].lbankAt = null; }
      }
      const removed = symbols.filter(symbol => !after.has(symbol));
      symbols.splice(0, symbols.length, ...after);
      authorization.scope.symbols.splice(0, authorization.scope.symbols.length, ...after);
      pairs.splice(0, pairs.length, ...nextPairs);
      for (const symbol of removed) {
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
    if (stop.signal.aborted || operatorDrain || rotationPending || checkingSchedule || strategy.busy || ruleRefresh) return;
    const hasBalance = balance > 0;
    if (!hasBalance || Date.now() - lastMarginReadAt >= marginRefreshIntervalMs) {
      if (kharaki && !hasBalance && Date.now()-lastMarginAttempt<3000) return;
      ruleRefresh = refreshMargin(hasBalance ? 'periodic_idle' : 'retry')
        .catch(error => console.error('live-multi: margin retry failed ' + error.message))
        .finally(() => { ruleRefresh = null; });
      return;
    }
    const now = Date.now();
    // Resolve completed positions away from signal dispatch. Pending pairs
    // stay locked across restarts and are retried if fill history is delayed.
    if (pairLocks?.due(now)) {
      ruleRefresh = pairLocks.reconcile(broker, now).then(async result => {
        if (!result) return;
        console.error('Kharaki pair loss check ' + JSON.stringify(result));
        await durable.append({ event: 'pair_loss_check', ...result, at: Date.now() });
      }).catch(pairLockError).finally(() => { ruleRefresh = null; });
      return;
    }
    if (now >= nextExposureCheckAt && !strategy.halted && !strategy.entriesBlocked &&
        (strategy.exposureState !== 'ready' || (classic && now - lastIdentityAt >= 10000))) {
      nextExposureCheckAt = now + 2500;
      const revision = strategy.exposureRevision;
      ruleRefresh = broker.account('BTCUSDT').then(async account => {
        if (classic) {
          if (originalAccount !== await accountFingerprint()) { lastIdentityAt=0; operatorDrain=true; return; }
          if (account.flat && account.openOrderCount===0) lastIdentityAt=Date.now();
        }
        if (strategy.busy || strategy.exposureRevision !== revision || operatorDrain) return;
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
    if (kharaki) {
      if(strategy.halted || strategy.entriesBlocked || strategy.exposureState!=='ready' ||
          coldSignal || !walletFresh() || now-lastIdentityAt>15000) return;
      for (const [s,t] of priority) if(now-t>90000 || !symbols.includes(s)) priority.delete(s);
      const recent=[...priority.keys()].reverse();
      // Alternate recently signalled instruments with the full catalog so a
      // restricted instrument cannot starve the rest of the scan.
      const cursor = refreshCursor++;
      if (loop && !loop.canGap()) return;
      const prioritySymbol = recent.find(s => !pairLocks.blocked(s) && !orderReady(s));
      const symbol = cursor % 2 === 0 && prioritySymbol ? prioritySymbol : symbols[refreshIndex++ % symbols.length];
      ruleRefresh = syncFixedLeverage(symbol)
        .catch(error => console.error('LBank leverage refresh failed for ' + symbol + ': ' + error.message))
        .finally(() => { ruleRefresh = null; });
      return;
    }
    for (let offset = 0; offset < symbols.length; offset++) {
      const index = (refreshIndex + offset) % symbols.length;
      const symbol = symbols[index];
      const cached = broker.rulesCache.get(symbol);
      if (cached && now - cached.at < 5 * 60_000) continue;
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
  let nextMajorAccountCheckAt = 0;
  let nextMajorEntryAttemptAt = 0;
  async function serviceKharaki2() {
    const state = loop.snapshot();
    if ((!state.restore && !loop.canFee()) || state.blocked || state.saving || checkingSchedule ||
        changingControls || ruleRefresh || rotationPending || rotationWork || coldSignal || leverageChanging ||
        stop.signal.aborted || operatorDrain || strategy.busy || strategy.halted || strategy.entriesBlocked ||
        Date.now() < nextMajorEntryAttemptAt || !strategy.hasFreshExposure() || !walletFresh()) return;
    checkingSchedule = true;
    try {
      nextMajorEntryAttemptAt = Date.now() + 5000;
      const symbol = state.restore ?? drawFeeSymbol();
      if (!symbols.includes(symbol)) return;
      const verifyFlat = async () => {
        const account = await broker.account(symbol);
        if (!account.flat || account.openOrderCount !== 0) {
          strategy.markExposureUnknown('kharaki2_account_not_flat');
          return false;
        }
        if (originalAccount !== await accountFingerprint()) { operatorDrain = true; return false; }
        lastIdentityAt = Date.now();
        strategy.markExposureReady('kharaki2_verified');
        return true;
      };
      if (!await verifyFlat()) return;
      // Restore 20x even if the last close changed the phase or the process restarted.
      if (state.restore) {
        if (await syncFixedLeverage(symbol)) await loop.restored();
        return;
      }
      if (!await refreshMargin('fee_preflight')) return;
      const canProceed = () => (loop.canFee() || loop.canFee(symbol)) && !operatorDrain &&
        !changingControls && !stop.signal.aborted && walletFresh() && strategy.hasFreshExposure();
      if (!canProceed() || !await prepareFeeLeverage({ symbol, broker, settings, cycle: loop, canProceed })) return;
      if (!canProceed() || !await verifyFlat() || !canProceed()) return;
      const result = await strategy.randomEntry({ symbol, orderKind: 'market', majorLeverage: feeLeverage,
        majorEntrySource: 'kharaki_fee', holdMsMin: 180000, holdMsMax: 300000 });
      await durable.append({ event: 'kharaki2_fee_result', symbol, ...result, at: Date.now() });
      if (result.closed && !operatorDrain && !loop.snapshot().blocked && await syncFixedLeverage(symbol)) {
        await loop.restored();
      }
    } catch (error) {
      console.error('Kharaki2 Fee Mode deferred:', error.message);
      if (loop.snapshot().storageError) operatorDrain = true;
    } finally {
      checkingSchedule = false;
    }
  }
  const randomTimer = setInterval(async () => {
    if (loop) return serviceKharaki2();
    if (kharaki || checkingSchedule || changingControls || stop.signal.aborted || operatorDrain || !allowNewEntries()) return;
    checkingSchedule = true;
    try {
      const now = Date.now();
      const head = majorEntryCycle.pending[0];
      const slot = head && !head.ordersRemaining && now >= head.at ? head : null;
      if (rotationPending || (!slot && !hourlyMajorDue(majorEntryCycle, balance, now)) ||
          now < nextMajorEntryAttemptAt || !(balance > 0) || !strategyRef ||
          strategyRef.busy || strategyRef.halted || strategyRef.entriesBlocked) return;
      const checkedAt = clock();
      const eligible = RANDOM_PAIRS.filter(symbol => orderReady(symbol) &&
        !strategyRef.entryCooldownReason(symbol, checkedAt));
      if (!eligible.length) return;
      const symbol = eligible[Math.floor(Math.random() * eligible.length)];
      if (!slot && now - lastMarginReadAt >= marginRefreshIntervalMs) {
        if (ruleRefresh || !await refreshMargin('fee_hourly_check') || !hourlyMajorAllowed()) return;
      }
      if (strategyRef.exposureState !== 'ready') {
        if (now < nextMajorAccountCheckAt) return;
        const verified = await verifyMajorEntryExposure(strategyRef, symbol);
        nextMajorAccountCheckAt = Date.now() + 5000;
        if (!verified) return;
        await durable.append({ event: 'major_entry_exposure_verified', symbol });
        if (stop.signal.aborted || operatorDrain || !allowNewEntries()) return;
      }
      const orderKind = Math.random() < 0.5 ? 'market' : 'ioc';
      if (stop.signal.aborted || operatorDrain || !allowNewEntries()) return;
      if (slot) await updateMajorCycle(state => ({ ...state, pending: state.pending.slice(1) }));
      const restoreSlot = () => slot && updateMajorCycle(state => ({ ...state, pending: [slot, ...state.pending] }));
      if (stop.signal.aborted || operatorDrain || !allowNewEntries() || (!slot && !hourlyMajorAllowed())) {
        await restoreSlot();
        return;
      }
      console.error('random_entry ' + symbol + ' ' + orderKind);
      const majorEntrySource = slot ? 'gap_count' : 'fee_hourly';
      const result = await strategyRef.randomEntry({ symbol, orderKind, majorEntrySource, holdMsMin: 300_000, holdMsMax: 900_000 });
      if (result.skipped && result.skipped !== 'unfilled') {
        await restoreSlot();
        nextMajorEntryAttemptAt = Date.now() + 5000;
        await durable.append({ event: 'major_entry_deferred', symbol, reason: result.skipped });
      }
      console.error('random_entry_result ' + JSON.stringify(result));
    } catch (error) {
      nextMajorEntryAttemptAt = Date.now() + 5000;
      console.error('random_entry_error ' + String(error?.message ?? error));
    } finally {
      checkingSchedule = false;
    }
  }, 1000);
  let lastHbBooks = 0;
  const heartbeat = setInterval(() => {
    const b = Object.values(feeds).reduce((sum, f) => sum + f.binance, 0);
    const l = Object.values(feeds).reduce((sum, f) => sum + f.lbank, 0);
    const bb = Object.values(feeds).reduce((sum, f) => sum + f.binanceBook, 0);
    const bookUpdates = Math.max(0, b + l + bb - lastHbBooks);
    lastHbBooks = b + l + bb;
    console.error('hb binanceFrames=' + b + ' binanceBookFrames=' + bb + ' lbankFrames=' + l +
      ' elapsedMs=' + (Date.now() - started));
    // Dashboard liveness (paper/shadow runners emit this via core/session).
    void durable.append({ event: 'heartbeat', bookUpdates, tradeUpdates: 0,
      ordersSubmitted: 0, tradingState: operatorDrain ? 'draining' : 'waiting',
      at: { wallMs: Date.now() } }, { sync: false }).catch(() => {});
    if (kharaki) {
      console.error('Kharaki: ' + symbols.filter(orderReady).length + ' currently verified at 20x out of ' + symbols.length + ' monitored.');
      return;
    }
    try { experiment?.tick(); } catch { experimentError = 'experiment_persistence_failed'; }
    void durable.append({ event: 'experiment_health', experimentProfile, experimentError, hunterPlan: experiment?.state.plan, at: { wallMs: Date.now() } }, { sync: false }).catch(error => console.error('experiment health journal failed ' + error.message));
  }, 30000);
  const deadline = maxSeconds > 0 ? started + maxSeconds * 1000 : Infinity;
  if (!operatorDrain && process.connected) process.send('running');
  let drainVerified = false;
  let operatorRestartCompleted = false;
  while (!stop.signal.aborted && Date.now() < deadline) {
    if (operatorDrain && !strategy.busy && !checkingSchedule && !rotationWork && pending.size === 0) {
      if (restartDrain) {
        if (strategy.managing || exposureUnknown) {
          await new Promise(resolve => setTimeout(resolve, 250));
          continue;
        }
        if (strategy.halted || strategy.entriesBlocked) failure ??= haltedReason ?? 'runner_blocked';
        operatorRestartCompleted = true;
        break;
      }
      const account = await broker.account(pairs[0].symbol).catch(() => null);
      if (account?.flat === true && account.openOrderCount === 0) {
        drainVerified = true;
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 2000));
    } else {
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }
  clearInterval(rotationTimer);
  await rotationWork;
  clearInterval(ruleRefreshTimer);
  await ruleRefresh;
  await new Promise(r => setTimeout(r, 1500));
  clearInterval(heartbeat);
  clearInterval(randomTimer);
  // Verify the account is genuinely flat before claiming success. A dispatch
  // error must never be masked by an earlier completed trade.
  let finalAccount = null;
  for (let attempt = 0; !operatorRestartCompleted && attempt < 4 && finalAccount === null; attempt++) {
    try { finalAccount = await broker.account(pairs[0].symbol); }
    catch { if (attempt < 3) await new Promise(r => setTimeout(r, 600 * (attempt + 1))); }
  }
  // A cancel and the open-order list can disagree for a beat. Re-check a bounded
  // number of times before declaring exposure at exit.
  for (let attempt = 0; attempt < 3 && finalAccount && finalAccount.openOrderCount !== 0; attempt++) {
    await new Promise(r => setTimeout(r, 800));
    try { finalAccount = await broker.account(pairs[0].symbol); } catch { /* keep last reading */ }
  }
  if (!operatorRestartCompleted) {
    if (finalAccount === null) failure = failure ?? 'final_account_unverified';
    else if (finalAccount.flat !== true || finalAccount.openOrderCount !== 0) failure = 'exposure_at_exit';
  }
  success = (completedTrades > 0 || drainVerified || operatorRestartCompleted) && failure === null;
  if (!success && failure === null) failure = 'no_trade_before_deadline';
  stop.abort();
  for (const t of socketTimers) clearTimeout(t);
  for (const ws of sockets) { try { ws.close(); } catch {} }
  await capture?.close();
  await Promise.allSettled([...pending]);
  if (phase && phaseReached && success && drainVerified && !restricted) {
    phaseReached = await refreshMargin('phase_exit') && reachedPhase(phase,balance);
  }
  const summary = { mode: 'live_multi_supervised', gate: 'removed_by_owner', startedAt: started,
    finishedAt: Date.now(), elapsedMs: Date.now() - started, pairs: symbols.length,
    success, failure, haltedReason, entrySeen, fill: fillRow, moveThresholdBps,
    completedTrades, lastFlatAt, balance, startingBalance, profitTargetUsdt,
    profitUsdt: startingBalance !== null && Number.isFinite(balance) ? +(balance - startingBalance).toFixed(2) : null,
    ...(kharaki ? { preset: KHARAKI.name, marginShare: KHARAKI.marginShare } : { marginRange: marginPlan() }),
    sizingLeverage: entrySizingLeverage,
    flat: flatRow, finalAccount, operatorRestartCompleted, journal: journalPath, authorization: { approvalId: authorization.approvalId,
      symbols: symbols.length, maxOrderNotionalUsdt: authorization.scope.maxOrderNotionalUsdt,
      moveThresholdBps, leveragePolicy: authorization.scope.leveragePolicy,
      holdMsMin: authorization.exit.holdMsMin, holdMsMax: authorization.exit.holdMsMax } };
  await durable.append({ event: 'live_multi_summary', ...summary });
  summaryWritten = true;
  clearInterval(keepAlive);
  await durable.close();
  await research?.close();
  const { writeFile } = await import('node:fs/promises');
  await writeFile(resultPath, JSON.stringify(summary, null, 2) + '\n');
  console.log(JSON.stringify(summary, null, 2));
  await lock.release();
  await transport.close();
  if (phase && process.connected) await new Promise(resolve=>process.send({
    type:'phase-result',stage:phase.stage,success,balance,flat:finalAccount?.flat,
    openOrders:finalAccount?.openOrderCount,verified:phaseReached && drainVerified && !restricted
  },resolve));
  process.exitCode = success ? 0 : 1;
  if (process.connected) process.disconnect();
} catch (error) {
  stop.abort();
  await capture?.close().catch(() => {});
  clearInterval(rotationTimer);
  await rotationWork;
  clearInterval(ruleRefreshTimer);
  await ruleRefresh;
  console.error(JSON.stringify({ failed: true, reason: String(error?.message ?? error) }));
  clearInterval(keepAlive);
  try { await durable.close(); } catch {}
  await research?.close().catch(() => {});
  try { await lock.release(); } catch {}
  try { await transport.close(); } catch {}
  process.exitCode = 1;
  if (process.connected) process.disconnect();
}
