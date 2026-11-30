import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

// Execute the runner's actual shutdown and random-entry wiring with inert
// dependencies. Importing the executable itself would initialize a live run.
const source = await readFile(new URL('./run-lbank-cycle.mjs', import.meta.url), 'utf8');
function section(start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `runner section available: ${start}`);
  return source.slice(from, to);
}
const helpers = section('function shutdownPending()', '\nfunction updateMajorCycle') +
  section('async function drainActiveWork()', '\ntry {\n  await transport.warm()');
const randomSetup = section('  let nextMajorAccountCheckAt = 0;', '\n  heartbeat = setInterval');
const mainExit = section('  if (!shutdownPending() && process.connected)', '\n} catch (error) {')
  .replace("  const { writeFile } = await import('node:fs/promises');\n", '');
const catchExit = source.slice(source.lastIndexOf('\n} catch (error) {') + '\n} catch (error) {'.length,
  source.lastIndexOf('\n}'));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function turn() {
  await new Promise(resolve => setImmediate(resolve));
}

function harness() {
  const events = [];
  const rows = [];
  let wallMs = 1000;
  const context = vm.createContext({
    console: { error() {}, log() {} },
    Date: { now: () => wallMs },
    Math,
    Promise,
    Set,
    Error,
    JSON,
    setTimeout(callback, ms) { wallMs += ms; queueMicrotask(callback); return {}; },
    clearTimeout() {},
    setInterval(callback) { return { callback }; },
    clearInterval(timer) { if (timer) timer.cleared = true; },
    process: { connected: false, exitCode: null },
    operatorDrain: false,
    entriesActive: () => true,
    entryOverride: null,
    dailyEntrySchedule: null,
    randomEntryHours: null,
    shutdownRequested: false,
    deadline: Infinity,
    runLimit: null, limitTimer: null, limitRead: null, limitStopReason: null,
    stop: { signal: { aborted: false }, abort() { this.signal.aborted = true; events.push('feeds_stopped'); } },
    pending: new Set(),
    failure: null,
    rotationWork: null,
    rotationTimer: {},
    ruleRefresh: null,
    ruleRefreshTimer: {},
    randomTimer: null,
    heartbeat: {},
    checkingSchedule: false,
    changingControls: false,
    strategyRef: { busy: false, managing: false, exposureState: 'ready',
      entryCooldownReason: () => null },
    cycleWrites: Promise.resolve(),
    submitted: false,
    exposureUnknown: false,
    shutdownAccountVerified: false,
    pairs: [{ symbol: 'BTCUSDT' }],
    symbols: ['BTCUSDT'],
    broker: {
      async account() { events.push('account_read'); return { flat: true, openOrderCount: 0 }; },
      async setLeverage(symbol, leverage) { events.push('leverage_' + leverage); },
      async rules() {},
    },
    durable: { async append(row) { rows.push(row); }, async close() { events.push('journal_closed'); } },
    capture: { async close() { events.push('capture_closed'); } },
    transport: { async close() { events.push('transport_closed'); } },
    accountSafety: { async close() { events.push('account_lock_released'); } },
    lock: { async release() { events.push('run_lock_released'); } },
    socketTimers: new Set(),
    sockets: new Set(),
    loopDelay: { disable() {} },
    randomTick: null,
    RANDOM_PAIRS: ['BTCUSDT'],
    majorEntryCycle: { pending: [{ at: 0, ordersRemaining: 0 }], majorLeverage: 30 },
    majorEntryCycleFile: 'fixture-cycle.json',
    rotationPending: false,
    balance: 100,
    orderReady: () => true,
    clock: () => ({ wallMs, monoMs: wallMs }),
    leverageReady: new Set(['BTCUSDT']),
    saveSchedule: async () => {},
    verifyMajorEntryExposure: async () => true,
    completedTrades: 1,
    success: false,
    started: 0,
    haltedReason: null,
    entrySeen: true,
    fillRow: null,
    flatRow: null,
    moveThresholdBps: 100,
    lastFlatAt: null,
    marginPlan: () => ({ minUsdt: 60, maxUsdt: 90 }),
    journalPath: 'fixture-journal.jsonl',
    resultPath: 'fixture-result.json',
    authorization: { approvalId: 'fixture', scope: { maxOrderNotionalUsdt: 100000,
      leveragePolicy: 'accept_current' }, exit: { holdMsMin: 3000, holdMsMax: 5000 } },
    summaryWritten: false,
    keepAlive: {},
    writeFile: async () => { events.push('summary_written'); },
  });
  vm.runInContext('const requestShutdown = () => { shutdownRequested = true; };\n' + helpers +
    '\nconst allowNewEntries = () => !shutdownPending();', context);
  const runMain = vm.runInContext(`async () => { try { ${mainExit} } catch (error) { ${catchExit} } }`, context);
  const runCatch = vm.runInContext(`async error => { ${catchExit} }`, context);
  return { context, events, rows, runMain, runCatch, now: () => wallMs };
}

test('deadline drains full major entry, leverage restoration, and pending signal before account and lock close', async () => {
  const { context, events, runMain, now } = harness();
  const position = deferred();
  const restore = deferred();
  const signal = deferred();
  context.strategyRef.randomEntry = async () => {
    context.strategyRef.busy = true;
    context.submitted = true;
    await position.promise;
    context.strategyRef.busy = false;
    events.push('position_managed');
    return { closed: true };
  };
  context.broker.setLeverage = async (symbol, leverage) => {
    if (leverage === 20) {
      events.push('restore_started');
      await restore.promise;
      events.push('restore_done');
    }
  };
  vm.runInContext(randomSetup, context);
  context.randomTimer.callback();
  await turn();
  assert.equal(context.pending.size, 1);
  assert.equal(context.strategyRef.busy, true);
  context.trackActiveWork(signal.promise);
  context.deadline = now();
  const shutdown = runMain();
  await turn();
  assert.equal(context.randomTimer.cleared, true);
  assert.equal(context.stop.signal.aborted, false);
  assert.ok(!events.includes('transport_closed'));
  position.resolve();
  await turn();
  assert.ok(events.includes('restore_started'));
  assert.equal(context.strategyRef.busy, false);
  assert.equal(context.pending.size, 2);
  assert.equal(context.stop.signal.aborted, false);
  restore.resolve();
  await turn();
  assert.equal(context.pending.size, 1);
  assert.ok(!events.includes('capture_closed'));
  signal.resolve();
  await shutdown;
  const restored = events.indexOf('restore_done');
  const verified = events.indexOf('account_read', restored);
  assert.ok(verified > restored);
  assert.ok(events.indexOf('feeds_stopped') > verified);
  assert.ok(events.indexOf('transport_closed') > events.indexOf('capture_closed'));
  assert.ok(events.indexOf('account_lock_released') > events.indexOf('transport_closed'));
  assert.equal(context.pending.size, 0);
  assert.equal(context.success, true);
});

test('operator drain and deadline prevent a late entry without aborting quote feeds', () => {
  const { context, now } = harness();
  context.assertEntryBeforeSend();
  context.operatorDrain = true;
  assert.throws(() => context.assertEntryBeforeSend(), error =>
    error.code === 'runner_shutting_down' && error.entryNotSent === true && error.definitive === true);
  assert.equal(context.stop.signal.aborted, false);
  context.operatorDrain = false;
  context.deadline = now();
  assert.throws(() => context.assertEntryBeforeSend(), error => error.entryNotSent === true);
  context.deadline = Infinity;
  context.shutdownRequested = true;
  assert.throws(() => context.assertEntryBeforeSend(), error => error.definitive === true);
});

test('a rejected signal requests shutdown but leaves another position manager and feeds alive until it settles', async () => {
  const { context, events, runMain } = harness();
  const position = deferred();
  const failed = deferred();
  context.trackActiveWork(position.promise);
  context.trackActiveWork(failed.promise);
  failed.reject(new Error('fixture_dispatch_error'));
  await turn();
  assert.equal(context.shutdownRequested, true);
  assert.equal(context.failure, 'dispatch_error');
  assert.equal(context.stop.signal.aborted, false);
  const shutdown = runMain();
  await turn();
  assert.ok(!events.includes('account_read'));
  position.resolve();
  await shutdown;
  assert.ok(events.indexOf('account_read') < events.indexOf('feeds_stopped'));
  assert.equal(context.process.exitCode, 1);
});

test('catch path retains ownership and feeds across unknown/nonflat final account until verified flat', async () => {
  const { context, events, rows, runCatch } = harness();
  const position = deferred();
  const flat = deferred();
  context.submitted = true;
  context.trackActiveWork(position.promise);
  let reads = 0;
  context.broker.account = async () => {
    reads++;
    if (reads <= 4) throw new Error('temporary_read_failure');
    if (reads === 5) return { flat: false, openOrderCount: 0 };
    return flat.promise;
  };
  const shutdown = runCatch(new Error('fixture_runner_failure'));
  await turn();
  assert.equal(reads, 0);
  assert.equal(context.stop.signal.aborted, false);
  position.resolve();
  await turn();
  assert.equal(reads, 6);
  assert.ok(rows.some(row => row.event === 'shutdown_waiting_for_flat'));
  assert.equal(context.stop.signal.aborted, false);
  assert.ok(!events.includes('transport_closed'));
  assert.ok(!events.includes('account_lock_released'));
  flat.resolve({ flat: true, openOrderCount: 0 });
  await shutdown;
  assert.equal(context.shutdownAccountVerified, true);
  assert.ok(events.indexOf('account_lock_released') > events.indexOf('transport_closed'));
});

test('a summary write failure after flat verification does not reread a closed journal or restart management', async () => {
  const { context, events, runMain } = harness();
  context.operatorDrain = true;
  context.submitted = true;
  context.writeFile = async () => { throw new Error('fixture_disk_failure'); };
  await runMain();
  assert.equal(events.filter(event => event === 'account_read').length, 1);
  assert.equal(context.shutdownAccountVerified, true);
  assert.ok(events.includes('account_lock_released'));
  assert.equal(context.process.exitCode, 1);
});

test('a failed schedule write still reaches final account verification and resource cleanup', async () => {
  const { context, events, runMain } = harness();
  context.operatorDrain = true;
  context.cycleWrites = Promise.reject(new Error('fixture_schedule_write_failure'));
  await runMain();
  assert.equal(context.failure, 'schedule_write_failed_during_shutdown');
  assert.equal(context.process.exitCode, 1);
  assert.ok(events.indexOf('account_read') < events.indexOf('transport_closed'));
  assert.ok(events.indexOf('account_lock_released') > events.indexOf('transport_closed'));
});
