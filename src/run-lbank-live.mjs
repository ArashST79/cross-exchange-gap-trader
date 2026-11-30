#!/usr/bin/env node
// Separate live entry point. Live execution is disabled by default.
//
//   node run-live.mjs check --authorization live-authorization.json
//   node run-live.mjs probe
//   node run-live.mjs run   --authorization live-authorization.json
//
// check:     offline validation only (no network, no account access)
// probe:     read-only LBank account/capability probe (no mutation)
// run:       dispatcher; requires the single authorization gate to approve
//
// No command in this file enables live execution by itself.
import { Worker } from 'node:worker_threads';
import { existsSync } from 'node:fs';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { Market, clock } from './strategy.mjs';
import { discover } from './universe.mjs';
import { PLAN, validatePlan } from './live/plan.mjs';
import { gateFromFile, GateError } from './live/authorization.mjs';
import { acquireLock, LockError } from './live/lock.mjs';
import { DurableJournal } from './live/journal.mjs';
import { createPublisher } from './live/snapshot-publisher.mjs';
import { recoverLiveState } from './live/recovery.mjs';
import { LiveSession, createLiveStrategy } from './live/runner.mjs';
import { LbankFuturesBroker } from './live/lbank-broker.mjs';
import { attachAccountSafety } from './live/account-safety.mjs';
import { ShutdownCoordinator } from './live/shutdown-coordinator.mjs';

const args = process.argv.slice(2);
const mode = args[0] && !args[0].startsWith('--') ? args.shift() : 'check';
const options = {};
for (let index = 0; index < args.length; index++) {
  const arg = args[index];
  if (arg === '--authorization') options.authorization = args[++index];
  else if (arg === '--lock') options.lock = args[++index];
  else if (arg === '--journal') options.journal = args[++index];
  else if (arg === '--status') options.status = args[++index];
  else if (arg === '--stop') options.stop = args[++index];
  else if (arg === '--seconds') options.seconds = Number(args[++index]);
  else if (arg === '--break-stale-lock') options.breakStaleLock = true;
  else if (arg === '--json') options.json = true;
  else throw new Error('Unknown argument: ' + arg);
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const print = value => console.log(JSON.stringify(value, null, 2));
const safeError = error => error instanceof GateError || error instanceof LockError
  ? { code: error.code, detail: error.detail }
  : { code: /^[a-z0-9_]+$/.test(error?.message ?? '') ? error.message : 'internal_error' };

async function btcUniverseRow() {
  const universe = await discover();
  const row = universe.frozen.find(item => item.symbol === 'BTCUSDT');
  if (!row) throw new Error('btc_universe_row_missing');
  if (!row.compatible) throw new Error('btc_universe_incompatible');
  if (!row.lbank || typeof row.lbank.symbol !== 'string') throw new Error('btc_lbank_mapping_missing');
  if (!(Number(row.lbank.volumeMultiple) > 0)) throw new Error('btc_volume_multiple_unverified');
  return { universe, row };
}

async function writeBlockedStatus(path, payload) {
  if (!path) return;
  const temp = path + '.' + process.pid + '.tmp';
  await writeFile(temp, JSON.stringify({ mode: 'live', ...payload }));
  await rename(temp, path);
}

async function probeMode() {
  process.env.CDP_HOST ??= '127.0.0.1';
  process.env.CDP_PORT ??= '18801';
  const { universe, row } = await btcUniverseRow();
  const { createLbankTransport } = await import('./live/lbank-transport.mjs');
  const transport = await createLbankTransport();
  let accountSafety;
  try {
    await transport.warm();
    accountSafety = await attachAccountSafety({ transport });
    const broker = new LbankFuturesBroker({ transport, journal: async () => {},
      volumeMultiple: row.lbank.volumeMultiple });
    const probe = await broker.probe('BTCUSDT');
    print({ mode: 'probe', universeRevision: universe.revision,
      mapping: { symbol: row.symbol, lbank: row.lbank.symbol, alias: row.lbank.alias ?? null,
        volumeMultiple: row.lbank.volumeMultiple },
      probe });
  } finally {
    try { await transport.close(); }
    finally { await accountSafety?.close(); }
  }
}

async function checkMode() {
  const planCheck = validatePlan(PLAN);
  const result = { mode: 'check', plan: PLAN, planOk: planCheck.ok, planReasons: planCheck.reasons,
    network: 'not_contacted', account: 'not_contacted' };
  if (options.authorization) {
    try {
      const auth = await gateFromFile({ file: options.authorization, plan: PLAN });
      result.authorization = auth.approved
        ? { approved: true, approvalId: auth.approvalId, expiresAt: new Date(auth.expiresAt).toISOString(),
          scope: auth.scope, grants: auth.grants, execution: auth.execution, exit: auth.exit }
        : { approved: false, reasons: auth.reasons };
    } catch (error) {
      result.authorization = { approved: false, ...safeError(error) };
    }
  } else {
    result.authorization = { approved: false, code: 'authorization_path_required' };
  }
  result.liveExecutionEnabled = false;
  print(result);
  return planCheck.ok && result.authorization.approved ? 0 : 2;
}

async function runMode() {
  if (existsSync(new URL('./lbank-live.pause', import.meta.url))) {
    print({ mode: 'run', refused: true, reason: 'lbank_live_paused' });
    return 2;
  }
  const planCheck = validatePlan(PLAN);
  if (!planCheck.ok) { print({ mode: 'run', refused: true, reasons: planCheck.reasons }); return 2; }

  let authorization;
  try {
    authorization = await gateFromFile({ file: options.authorization, plan: PLAN });
  } catch (error) {
    print({ mode: 'run', refused: true, gate: safeError(error) });
    return 2;
  }
  if (!authorization.approved) {
    print({ mode: 'run', refused: true, gate: { approved: false, reasons: authorization.reasons } });
    return 2;
  }

  const lockPath = options.lock ?? 'live-current.lock';
  if (!options.journal) await mkdir('journals', { recursive: true });
  const journalPath = options.journal ?? 'journals/lbank-live.jsonl';
  const statusPath = options.status ?? 'live-current.status.json';
  const stopPath = options.stop ?? 'live-current.stop';
  let lock;
  try {
    lock = await acquireLock(lockPath, { breakStale: options.breakStaleLock === true });
  } catch (error) {
    print({ mode: 'run', refused: true, lock: safeError(error) });
    return 2;
  }

  let transport = null;
  let accountSafety = null;
  let durable = null;
  let publisher = null;
  let session = null;
  let shutdownPromise = null;
  const abort = new AbortController();
  const sockets = new Set();
  const socketTimers = new Set();
  let statusTimer = null;
  let lastFrameAt = 0;
  let accountBusy = false;
  let stopCheckBusy = false;
  const signalHandlers = new Map();

  const lifecycle = new ShutdownCoordinator({
    stop: async ({ reason }) => {
      clearInterval(statusTimer);
      if (session) await session.stop(reason ?? 'shutdown');
    },
    cleanup: [
      // Existing position management still needs the live books while it
      // finishes. Feeds close only after tracked strategy/refresh work drains.
      { name: 'feeds', run: () => {
        abort.abort();
        for (const timer of socketTimers) clearTimeout(timer);
        for (const ws of sockets) { try { ws.close(); } catch { /* already closed */ } }
      } },
      { name: 'publisher', run: async ({ code, reason }) => {
        try {
          if (session && publisher) publisher.offer({ ...session.snapshot(), state: code === 0 ? 'stopped' : 'halted',
            haltReason: reason ?? session.haltReason });
          await sleep(250);
        } finally { await publisher?.close(); }
      } },
      { name: 'transport', run: () => transport?.close() },
      { name: 'account_safety', run: () => accountSafety?.close() },
      { name: 'journal', run: () => durable?.close() },
      { name: 'runtime_lock', run: () => lock.release() },
      { name: 'signals', run: () => {
        for (const [signal, handler] of signalHandlers) process.off(signal, handler);
      } },
    ],
  });
  const shutdown = (code, reason) => {
    if (!shutdownPromise) shutdownPromise = lifecycle.shutdown({ code, reason }).then(result => {
      print({ mode: 'run', finished: true, exitCode: result.code, reason: result.reason,
        cleanupErrors: result.failures.map(({ phase, error }) => ({ phase, ...safeError(error) })),
        authorization: authorization.approvalId,
        state: session?.state ?? 'not_started',
        orders: session ? session.snapshot().orders : [],
        exposure: session?.account ?? null,
        pnl: session ? session.pnl() : null });
      process.exitCode = result.code;
      return result.code;
    });
    return shutdownPromise;
  };
  const requestStop = reason => {
    if (lifecycle.stopping) return;
    lifecycle.track(session.stop(reason)).catch(error => shutdown(1, safeError(error).code));
  };

  try {
    process.env.CDP_HOST ??= '127.0.0.1';
    process.env.CDP_PORT ??= '18801';
    const { universe, row } = await btcUniverseRow();
    const { createLbankTransport } = await import('./live/lbank-transport.mjs');
    transport = await createLbankTransport();
    await transport.warm();

    durable = new DurableJournal(journalPath);
    await durable.open();
    const append = rowEvent => {
      accountSafety?.diagnostics.observeJournal(rowEvent);
      return durable.append({ ...rowEvent, accountKey: accountSafety?.runtime.accountKey ?? null,
        at: rowEvent.at ?? rowEvent.observed ?? clock() });
    };
    accountSafety = await attachAccountSafety({ transport, journal: append,
      runtimeOptions: { breakStale: options.breakStaleLock === true || process.env.LBANK_BREAK_STALE_ACCOUNT_LOCK === '1' } });
    await append({ event: 'startup', venue: 'LBank', referenceVenue: 'Binance', mode: 'live',
      symbols: [PLAN.symbol], moveThresholdBps: PLAN.moveThresholdBps, minGapBps: PLAN.minGapBps });
    const broker = new LbankFuturesBroker({ transport, journal: append,
      authorization, volumeMultiple: row.lbank.volumeMultiple, entryGuard: accountSafety.guard,
      beforeEntrySend: () => {
        if (lifecycle.stopping || session?.stopping) {
          const error = new GateError('entry_disabled_during_shutdown');
          error.definitive = true;
          error.entryNotSent = true;
          throw error;
        }
      } });

    const recovery = await recoverLiveState({ journalPath, journal: durable, broker,
      symbol: PLAN.symbol, now: Date.now });
    if (!recovery.entriesAllowed) {
      await writeBlockedStatus(statusPath, { state: 'blocked', updatedAt: clock().wallMs,
        entriesBlocked: true, blockReason: recovery.reason, recovery,
        readinessBlockers: [recovery.reason], liveEnabled: true,
        authorization: { approvalId: authorization.approvalId },
        account: recovery.account });
      print({ mode: 'run', refused: true, reason: recovery.reason, recovery,
        note: 'No submission was replayed. Resolve account/order state before running.' });
      return await shutdown(4, recovery.reason);
    }

    const probe = await broker.probe(PLAN.symbol);
    broker.capabilities = probe.capabilities;
    if (!probe.ready) {
      await writeBlockedStatus(statusPath, { state: 'blocked', updatedAt: clock().wallMs,
        entriesBlocked: true, blockReason: 'capability_blockers', readiness: probe,
        readinessBlockers: probe.blockers, liveEnabled: true,
        authorization: { approvalId: authorization.approvalId }, account: recovery.account });
      print({ mode: 'run', refused: true, reason: 'capability_blockers',
        blockers: probe.blockers, capabilities: probe.capabilities,
        note: 'These venue semantics are unverified. No order was submitted.' });
      return await shutdown(5, 'capability_blockers');
    }

    const preflight = await broker.account(PLAN.symbol);
    if (preflight.flat !== true || preflight.openOrderCount !== 0) {
      await writeBlockedStatus(statusPath, { state: 'blocked', updatedAt: clock().wallMs,
        entriesBlocked: true, blockReason: 'account_not_flat', account: preflight });
      print({ mode: 'run', refused: true, reason: 'account_not_flat', account: preflight });
      return await shutdown(4, 'account_not_flat');
    }
    accountSafety.guard.assertCanOpen();
    if (authorization.scope.leveragePolicy !== 'accept_current' &&
        (preflight.leverage !== authorization.scope.leverage || preflight.marginMode !== 'isolated')) {
      await writeBlockedStatus(statusPath, { state: 'blocked', updatedAt: clock().wallMs,
        entriesBlocked: true,
        blockReason: preflight.leverage === null || preflight.marginMode === null
          ? 'leverage_or_margin_unverified' : 'leverage_or_margin_mismatch',
        account: preflight });
      print({ mode: 'run', refused: true,
        reason: preflight.leverage === null || preflight.marginMode === null
          ? 'leverage_or_margin_unverified' : 'leverage_or_margin_mismatch',
        account: preflight, note: 'Leverage is never changed automatically.' });
      return await shutdown(5, 'leverage_or_margin_mismatch');
    }

    const market = new Market();
    const baseSession = new LiveSession({ strategy: null, append, plan: PLAN,
      authorization, now: Date.now });
    const tap = rowEvent => baseSession.record(rowEvent);
    broker.journal = tap;
    const strategy = createLiveStrategy({ market, broker, journal: tap,
      authorization, now: clock, entryGuard: accountSafety.guard });
    baseSession.strategy = strategy;
    baseSession.setAccount(preflight);
    baseSession.state = 'running';
    session = baseSession;

    publisher = options.status === '-' ? null : createPublisher({
      metadata: { mode: 'live', startedAt: clock().wallMs, symbol: PLAN.symbol,
        universeRevision: universe.revision,
        mapping: { lbank: row.lbank.symbol, alias: row.lbank.alias ?? null,
          volumeMultiple: row.lbank.volumeMultiple },
        authorization: { approvalId: authorization.approvalId, operator: authorization.operator,
          expiresAt: new Date(authorization.expiresAt).toISOString() },
        risk: { maxBaseQuantity: authorization.scope.maxBaseQuantity,
          maxOrderNotionalUsdt: authorization.scope.maxOrderNotionalUsdt,
          maxTotalNotionalUsdt: authorization.scope.maxTotalNotionalUsdt,
          leveragePolicy: authorization.scope.leveragePolicy,
          leverage: authorization.scope.leverage, marginMode: authorization.scope.marginMode,
          holdMsMin: authorization.exit.holdMsMin,
          holdMsMax: authorization.exit.holdMsMax,
          slippageBps: authorization.execution.slippageBps },
        readiness: { ready: probe.ready, capabilities: probe.capabilities,
          blockers: probe.blockers },
        tradingEnabled: { paper: [], live: [PLAN.symbol] }, liveEnabled: true },
      workerFactory: () => new Worker(new URL('./live/live-status-worker.mjs', import.meta.url),
        { workerData: { path: statusPath, metadata: { mode: 'live' } } }),
    });

    wireFeeds({ market, session, strategy, abort, sockets, socketTimers,
      row, onFrame: () => { lastFrameAt = clock().wallMs; }, trackWork: work => lifecycle.track(work) });

    const refreshAccount = ({ force = false } = {}) => {
      if (lifecycle.stopping || accountBusy) return Promise.resolve(false);
      if (!force && (strategy.busy || clock().wallMs - lastFrameAt < 1500)) return Promise.resolve(false);
      accountBusy = true;
      return lifecycle.track((async () => {
        try {
          session.setAccount(await broker.account(PLAN.symbol));
          return true;
        } catch {
          session.setAccountUnknown();
          return false;
        } finally { accountBusy = false; }
      })());
    };

    statusTimer = setInterval(() => {
      if (lifecycle.stopping) return;
      if (existsSync(stopPath)) requestStop('stop_file');
      if (session.stopping && session.state !== 'halted') session.state = 'stopping';
      if (publisher) publisher.offer({ ...session.snapshot(), publisher: publisher.stats,
        latency: session.latencies });
      // Do not occupy accountBusy with a background refresh immediately before
      // the fresh stop-flat check, which would starve that check on every tick.
      if (!session.stopping) refreshAccount();
      if (session.stopping && !strategy.busy && !stopCheckBusy) {
        // Exit only after a fresh, successful account read proving flat and zero
        // open orders. A failed refresh or a cached snapshot keeps us alive.
        stopCheckBusy = true;
        refreshAccount({ force: true })
          .then(ok => {
            if (ok && session.accountIsVerifiedFlat({ maxAgeMs: 5000 })) {
              return shutdown(0, 'verified_flat_after_stop');
            }
          })
          .catch(error => shutdown(1, safeError(error).code))
          .finally(() => { stopCheckBusy = false; });
      }
      if (options.seconds && clock().wallMs - startedAt > options.seconds * 1000) {
        requestStop('duration_elapsed');
      }
    }, 1000);

    const startedAt = clock().wallMs;
    for (const signal of ['SIGINT', 'SIGTERM']) {
      const handler = () => { requestStop(signal.toLowerCase()); };
      signalHandlers.set(signal, handler);
      process.on(signal, handler);
    }
    // Keep the process alive until shutdown resolves.
    while (!lifecycle.finished) await sleep(500);
    return await shutdownPromise;
  } catch (error) {
    const reason = safeError(error).code;
    print({ mode: 'run', failed: true, reason, note: 'No automatic retry was attempted.' });
    return await shutdown(1, reason);
  }
}

function wireFeeds({ market, session, strategy, abort, sockets, socketTimers, row, onFrame, trackWork }) {
  const symbol = PLAN.symbol;
  const exchangeSymbol = row.lbank.symbol;
  const multiple = Number(row.lbank.volumeMultiple);

  function connection(url, label, { onOpen, onFrame: frame, onDown }) {
    let failures = 0;
    const schedule = ms => {
      const timer = setTimeout(() => { socketTimers.delete(timer); connect(); }, ms);
      socketTimers.add(timer);
    };
    function connect() {
      if (abort.signal.aborted) return;
      const ws = new WebSocket(url);
      sockets.add(ws);
      ws.binaryType = 'arraybuffer';
      const ping = onOpen ? setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) ws.send('ping');
      }, 15000) : null;
      ws.addEventListener('open', () => { if (!abort.signal.aborted) onOpen?.(ws); });
      ws.addEventListener('message', event => {
        if (abort.signal.aborted) return;
        try {
          if (frame(event.data, clock(), ws)) { failures = 0; onFrame(); }
        } catch { onDown(); }
      });
      ws.addEventListener('close', event => {
        clearInterval(ping);
        sockets.delete(ws);
        if (!abort.signal.aborted) {
          onDown();
          schedule(Math.min(30000, 1000 * 2 ** Math.min(failures++, 5)));
        }
      });
      ws.addEventListener('error', () => { if (!abort.signal.aborted) onDown(); });
    }
    connect();
  }

  connection('wss://fstream.binance.com/market/stream?streams=btcusdt@aggTrade', 'binance', {
    onFrame: raw => {
      const d = JSON.parse(raw).data;
      if (d?.e !== 'aggTrade' || d.s !== symbol) return false;
      const price = Number(d.p);
      if (!Number.isFinite(price) || price <= 0 || ![d.a, d.E, d.T].every(Number.isSafeInteger)) {
        throw new Error('invalid binance trade');
      }
      session.updateFeed(symbol, 'binance', clock(), { exchangeMs: d.T });
      trackWork(strategy.trade(symbol, { at: clock(), price, exchangeMs: d.T, eventMs: d.E, id: d.a }))
        .catch(() => {});
      return true;
    },
    onDown: () => {
      session.invalidateFeed(symbol);
      market.invalidate(symbol, 'binance');
      strategy.signals.invalidate(symbol);
    },
  });

  const context = '{"bvc":"202","isUsd":1}';
  let instrumentKey = null;
  let lastExchangeMs = 0;
  const subscribe = (ws, x, i) => ws.send(JSON.stringify({ x, y: String(x * 1000000000 + 1),
    a: { i }, e: context, z: 1 }));
  connection('wss://uuws.rerrkvifj.com/ws/v3?ws_schema=3', 'lbank', {
    onOpen: ws => { instrumentKey = null; lastExchangeMs = 0; subscribe(ws, 23, exchangeSymbol); },
    onFrame: (raw, at, ws) => {
      const value = typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8');
      if (value === 'pong' || value === '"pong"') return false;
      let d;
      try { d = JSON.parse(value); } catch { d = JSON.parse(Buffer.from(value, 'base64').toString('utf8')); }
      if (!instrumentKey && d?.x === 23) {
        const instrument = d.d?.find(item => item.a === exchangeSymbol);
        if (instrument && Number(instrument.c) > 0 && Number.isFinite(Number(instrument.c))) {
          const precision = String(instrument.c).replace(/e(-?)0+(\d+)/, 'e$1$2');
          instrumentKey = exchangeSymbol + '_' + precision + '_25';
          subscribe(ws, 3, instrumentKey);
        }
      }
      if (!instrumentKey || d?.x !== 3) return false;
      const valid = rows => Array.isArray(rows) && rows.length === 25 && rows.every(item =>
        Array.isArray(item) && item.length === 2 && item.every(x => Number.isFinite(Number(x)) && Number(x) > 0)) &&
        new Set(rows.map(item => Number(item[0]))).size === 25;
      const exchangeMs = Number(d.w);
      if (![3, 4].includes(d.z) || !valid(d.b) || !valid(d.s) ||
          !Number.isSafeInteger(exchangeMs) || exchangeMs <= 0 || exchangeMs < lastExchangeMs ||
          at.wallMs - exchangeMs > 750 || exchangeMs - at.wallMs > 500) {
        session.updateFeed(symbol, 'lbank', at, { invalid: true });
        market.invalidate(symbol, 'lbank', at);
        return false;
      }
      const bid = Math.max(...d.b.map(item => Number(item[0])));
      const ask = Math.min(...d.s.map(item => Number(item[0])));
      if (bid >= ask) {
        session.updateFeed(symbol, 'lbank', at, { invalid: true });
        market.invalidate(symbol, 'lbank', at);
        return false;
      }
      const levels = (rows, side) => rows.map(([price, quantity]) => [Number(price), Number(quantity) * multiple])
        .sort((a, b) => side * (a[0] - b[0]));
      lastExchangeMs = exchangeMs;
      session.updateFeed(symbol, 'lbank', at, { exchangeMs });
      market.push(symbol, 'lbank', { at, bid, ask, exchangeMs,
        levels: { bids: levels(d.b, -1), asks: levels(d.s, 1) } });
      return true;
    },
    onDown: () => {
      instrumentKey = null;
      lastExchangeMs = 0;
      session.invalidateFeed(symbol);
      market.invalidate(symbol, 'lbank');
    },
  });
}

try {
  if (mode === 'check') process.exitCode = await checkMode();
  else if (mode === 'probe') { await probeMode(); process.exitCode = 0; }
  else if (mode === 'run') process.exitCode = await runMode();
  else { console.error('Usage: node run-live.mjs <check|probe|run> [options]'); process.exitCode = 64; }
} catch (error) {
  print({ ok: false, mode, error: safeError(error) });
  process.exitCode = 1;
}
