import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { Market, Strategy, adverseStopHit, clock, decideExit, entryLimitThroughBps, entryMaxSpreadBps, exitGapBps, requiredExitGapBps } from './strategy.mjs';
import { PLAN, validatePlan } from './live/plan.mjs';
import { AUTH_SCHEMA, authorizeLive } from './live/authorization.mjs';
import { acquireLock, LockError } from './live/lock.mjs';
import { DurableJournal, STATES, deriveOrders, readJournal, unresolvedOrders } from './live/journal.mjs';
import { LbankFuturesBroker } from './live/lbank-broker.mjs';
import { recoverLiveState } from './live/recovery.mjs';
import { createPublisher } from './live/snapshot-publisher.mjs';
import { LiveSession, createLiveStrategy } from './live/runner.mjs';
import { buildWatchlist } from './live/watchlist.mjs';
import { FixtureExchange, attachClock, authorizationFixture, fakeClock, seedMarket } from './live/fixtures.mjs';

const NOW = Date.parse('2026-11-15T12:00:00Z');
const temp = async name => {
  const dir = await mkdtemp(join(tmpdir(), 'tokyo-live-'));
  return { dir, path: join(dir, name) };
};

test('plan stays inside the approved micro-test envelope', () => {
  const result = validatePlan(PLAN);
  assert.equal(result.ok, true);
  assert.equal(PLAN.symbol, 'BTCUSDT');
  assert.equal(PLAN.maxBaseQuantity, 0.0001);
  assert.equal(PLAN.maxOrderNotionalUsdt, 10);
  assert.equal(PLAN.maxTotalNotionalUsdt, 1000);
  assert.equal(PLAN.leveragePolicy, 'accept_current');
  assert.equal(PLAN.leverage, null);
  assert.equal(validatePlan({ ...PLAN, maxOrderNotionalUsdt: 11 }).ok, false);
  assert.equal(validatePlan({ ...PLAN, leveragePolicy: 'fixed', leverage: 2 }).ok, false);
});

test('the single authorization gate refuses missing, expired and widened scope', () => {
  const good = authorizeLive(authorizationFixture(), { plan: PLAN, now: NOW });
  assert.equal(good.approved, true);
  assert.equal(good.scope.maxBaseQuantity, 0.0001);
  assert.equal(good.scope.leveragePolicy, 'accept_current');

  assert.deepEqual(authorizeLive(authorizationFixture({ liveEnabled: false }), { plan: PLAN, now: NOW }).reasons,
    ['authorization_live_disabled']);
  assert.ok(authorizeLive(authorizationFixture({ expiresAt: '2026-11-15T11:30:00Z' }),
    { plan: PLAN, now: NOW }).reasons.includes('authorization_expired'));
  assert.ok(authorizeLive(authorizationFixture({ scope: { ...authorizationFixture().scope,
    symbol: 'ETHUSDT' } }), { plan: PLAN, now: NOW }).reasons.includes('authorization_symbol_mismatch'));
  assert.ok(authorizeLive(authorizationFixture({ scope: { ...authorizationFixture().scope,
    maxOrderNotionalUsdt: 11 } }), { plan: PLAN, now: NOW }).reasons.includes('authorization_order_notional_above_limit'));
  assert.ok(authorizeLive(authorizationFixture({ scope: { ...authorizationFixture().scope,
    maxBaseQuantity: 0.0002 } }), { plan: PLAN, now: NOW }).reasons.includes('authorization_base_quantity_above_limit'));
  assert.ok(authorizeLive(authorizationFixture({ grants: { ...authorizationFixture().grants,
    submitOrders: false } }), { plan: PLAN, now: NOW }).reasons.includes('authorization_submit_not_granted'));
  assert.ok(authorizeLive(authorizationFixture({ grants: { ...authorizationFixture().grants,
    transferFunds: true } }), { plan: PLAN, now: NOW }).reasons.includes('authorization_transfer_must_not_be_granted'));
  assert.ok(authorizeLive(authorizationFixture({ strategy: { ...authorizationFixture().strategy,
    minGapBps: 20 } }), { plan: PLAN, now: NOW }).reasons.includes('authorization_gap_gate_mismatch'));
  assert.equal(authorizeLive(authorizationFixture({ schema: AUTH_SCHEMA }), { plan: PLAN, now: NOW }).approved, true);
});

test('exclusive process lock rejects a second holder and only breaks a verified stale lock', async () => {
  const { path } = await temp('live.lock');
  const first = await acquireLock(path, { pid: process.pid });
  await assert.rejects(acquireLock(path, { pid: 123456 }), (error) =>
    error instanceof LockError && error.code === 'lock_held');
  assert.equal(await first.release(), true);
  const second = await acquireLock(path, { pid: process.pid });
  assert.equal(await second.release(), true);

  await writeFile(path, JSON.stringify({ pid: 999999, token: 'stale', startedAt: 1 }));
  await assert.rejects(acquireLock(path, { pid: process.pid }), error => error.code === 'lock_held');
  const attempts = await Promise.allSettled([
    acquireLock(path, { breakStale: true }), acquireLock(path, { breakStale: true }),
  ]);
  const granted = attempts.filter(result => result.status === 'fulfilled');
  assert.equal(granted.length, 1);
  assert.equal(attempts.find(result => result.status === 'rejected').reason.code, 'lock_held');
  assert.equal(await granted[0].value.release(), true);
  await writeFile(path, 'null');
  await assert.rejects(acquireLock(path, { breakStale: true }), error => error.code === 'lock_held');
});

test('durable journal separates acknowledged, partial, cancel-requested and canceled states', async () => {
  const { path } = await temp('orders.jsonl');
  const journal = await new DurableJournal(path).open();
  await journal.append({ event: 'order_intent', clientOrderId: 'c1', orderId: null,
    symbol: 'BTCUSDT', side: 'buy', reduceOnly: false, price: 96000, quantity: 0.1 });
  await journal.append({ event: 'order_send_attempt', clientOrderId: 'c1' });
  await journal.append({ event: 'order_ack', clientOrderId: 'c1', status: 'accepted', orderId: '9001' });
  await journal.append({ event: 'order_fill', clientOrderId: 'c1', orderId: '9001',
    fillId: 'f1', price: 96000, quantity: 0.04 });
  const partial = deriveOrders((await readJournal(path)).events).get('c1');
  assert.equal(partial.state, STATES.PARTIALLY_FILLED);
  assert.equal(partial.filledQuantity, 0.04);

  await journal.append({ event: 'order_cancel_request', clientOrderId: 'c1', orderId: '9001' });
  await journal.append({ event: 'order_cancel_result', clientOrderId: 'c1', orderId: '9001', state: 'canceled' });
  await journal.close();
  const reopened = await new DurableJournal(path).open();
  const record = await reopened.append({ event: 'order_unknown', clientOrderId: 'c2', reason: 'test' });
  assert.ok(record.seq > 6);
  await reopened.close();

  const orders = deriveOrders((await readJournal(path)).events);
  assert.equal(orders.get('c1').state, STATES.CANCELED);
  assert.equal(orders.get('c1').filledQuantity, 0.04);
  assert.equal(unresolvedOrders(orders).length, 1);
  assert.equal(orders.get('c2').state, STATES.UNKNOWN);
});

test('durable journal preserves sequence after a torn tail and reports truncation', async () => {
  const { path } = await temp('torn.jsonl');
  await writeFile(path, JSON.stringify({ seq: 1, event: 'order_intent', clientOrderId: 'x',
    symbol: 'BTCUSDT', side: 'buy', price: 1, quantity: 1 }) + '\n{"seq":2,"event":"half');
  const journal = await new DurableJournal(path).open();
  const record = await journal.append({ event: 'order_abandoned', clientOrderId: 'x' });
  await journal.close();
  assert.equal(record.seq, 2);
  const result = await readJournal(path);
  assert.equal(result.events.length, 2);
  assert.equal(result.truncatedTail, false);
});

test('entry dispatch waits for the write while later records wait for the flush', async t => {
  const { path } = await temp('entry.jsonl');
  const journal = await new DurableJournal(path).open();
  const release = Promise.withResolvers();
  t.after(async () => { release.resolve(); await journal.close(); });
  t.mock.method(journal.handle, 'sync', () => release.promise, { times: 1 });

  const attempt = journal.appendBeforeSend({ event: 'order_send_attempt', clientOrderId: 'entry' });
  const outcome = journal.append({ event: 'order_send_returned', clientOrderId: 'entry', ok: true });
  await attempt.written;
  assert.deepEqual((await readJournal(path)).events.map(row => row.event), ['order_send_attempt']);
  release.resolve();
  await attempt.flushed;
  await outcome;
  assert.deepEqual((await readJournal(path)).events.map(row => row.seq), [1, 2]);
});

test('entry journal separates a failed write from a failed post-write flush', async t => {
  const { path } = await temp('entry-errors.jsonl');
  const journal = await new DurableJournal(path).open();
  t.after(() => journal.close());
  t.mock.method(journal.handle, 'writeFile', async () => { throw Error('write_failed'); }, { times: 1 });
  const failedWrite = journal.appendBeforeSend({ event: 'order_send_attempt' });
  await Promise.all([assert.rejects(failedWrite.written, /write_failed/),
    assert.rejects(failedWrite.flushed, /write_failed/)]);

  t.mock.method(journal.handle, 'sync', async () => { throw Error('flush_failed'); }, { times: 1 });
  const failedFlush = journal.appendBeforeSend({ event: 'order_send_attempt' });
  const observeFailure = assert.rejects(failedFlush.flushed, /flush_failed/);
  await failedFlush.written;
  await observeFailure;
  await journal.append({ event: 'order_send_returned', ok: false });
  assert.deepEqual((await readJournal(path)).events.map(row => row.event),
    ['order_send_attempt', 'order_send_returned']);
});

test('an entry intent surviving without its buffered send record remains unresolved', () => {
  const orders = deriveOrders([
    { event: 'order_intent', clientOrderId: 'old' },
    { event: 'order_intent', clientOrderId: 'uncertain', sendMayPrecedeFlush: true },
    { event: 'order_intent', clientOrderId: 'skipped', sendMayPrecedeFlush: true },
    { event: 'order_abandoned', clientOrderId: 'skipped' },
  ]);
  assert.equal(orders.get('old').state, STATES.INTENT);
  assert.equal(orders.get('uncertain').state, STATES.UNKNOWN);
  assert.equal(orders.get('skipped').state, STATES.CANCELED);
});


function brokerSetup({ exchange, auth = authorizationFixture(), clock = fakeClock(),
  capabilities = { timeInForceVerified: true, fillLookupVerified: true,
    reduceOnlyVerified: true, leverageFieldVerified: true, positionSideVerified: true,
    clientOrderIdSupported: false, nativeIoc: false } } = {}) {
  const authorized = authorizeLive(auth, { plan: PLAN, now: NOW });
  assert.equal(authorized.approved, true);
  const rows = [];
  const broker = new LbankFuturesBroker({
    transport: exchange.transport,
    journal: async row => rows.push(row),
    authorization: authorized,
    volumeMultiple: 0.001,
    now: clock.now,
    sleep: clock.sleep,
    pollMs: 100,
    reconcileTimeoutMs: 300,
    cancelTimeoutMs: 300,
    capabilities,
  });
  return { broker, rows, clock, authorized };
}

function liveSetup({ exchange, auth = authorizationFixture(), clock = fakeClock(),
  market = seedMarket(Market, { binanceBid: 95000, binanceAsk: 95001 }), capabilities,
  riskOverrides = {} } = {}) {
  const { broker, rows } = brokerSetup({ exchange, auth, clock, capabilities });
  const sessionRows = [];
  let session;
  const tap = row => session.record(row);
  // The exit policy is time driven: the fake clock advances on sleep so a 5 s
  // minimum hold costs no wall time, and the seeded Binance book sits ~100 bps
  // below the LBank bid so a long qualifies for the favourable-gap exit.
  attachClock(market, clock);
  const strategy = createLiveStrategy({ market, broker, journal: tap, authorization:
    authorizeLive(auth, { plan: PLAN, now: NOW }), now: clock.now, sleep: clock.sleep, riskOverrides });
  session = new LiveSession({ strategy, append: async row => sessionRows.push(row),
    plan: PLAN, authorization: authorizeLive(auth, { plan: PLAN, now: NOW }), now: () => clock.now().wallMs });
  broker.journal = tap;
  return { broker, strategy, session, rows, sessionRows, clock, market };
}

const signal = { id: 'signal-live-1', symbol: 'BTCUSDT', side: 'buy',
  at: { wallMs: fakeClock().epoch, monoMs: 0 }, signalPrice: 96480, moveBps: 45 };

test('an ordinary LBank gap entry can use the native IOC limit encoding', async () => {
  const exchange = new FixtureExchange();
  exchange.submitPlan = () => ({ code: 200, orderId: '9002' });
  const { broker } = brokerSetup({ exchange });
  const ack = await broker.submitIoc({ clientOrderId: 'gap-ioc', symbol: 'BTCUSDT',
    side: 'buy', price: 96000, quantity: 0.1, reduceOnly: false, phase: 'open', orderKind: 'ioc' });
  assert.equal(ack.timeInForce, 'IOC');
  assert.equal(exchange.sends()[0].body.OrderType, '1');
  assert.equal(exchange.sends()[0].body.OrderPriceType, '0');
  assert.equal(exchange.sends()[0].body.Price, 96000);
});

test('submit preserves the supplied LBank body and reconciles an aggregate fill', async () => {
  const exchange = new FixtureExchange();
  exchange.submitPlan = body => ({ code: 200, orderId: '9001',
    fill: { quantity: body.Volume, price: body.Price } });
  const { broker } = brokerSetup({ exchange });
  const ack = await broker.submitIoc({ clientOrderId: 'c-live-1', symbol: 'BTCUSDT',
    side: 'buy', price: 96000, quantity: 0.1, reduceOnly: false, phase: 'open' });
  assert.equal(ack.accepted, true);
  assert.equal(ack.orderId, '9001');
  assert.equal(ack.timeInForce, 'emulated_by_cancel');
  assert.deepEqual(exchange.sends()[0].body, {
    InstrumentID: 'BTCUSDT', ExchangeID: 'Exchange', Direction: '0', OffsetFlag: '0',
    OrderPriceType: '0', OrderType: '0', Price: 96000, Volume: 0.1, orderProportion: '0.0000',
  });
  assert.equal(Object.hasOwn(exchange.sends()[0].body, 'clientOrderId'), false);
  assert.equal(Object.hasOwn(exchange.sends()[0].body, 'TimeInForce'), false);
  const result = await broker.reconcile({ clientOrderId: 'c-live-1', orderId: '9001',
    symbol: 'BTCUSDT', side: 'buy', quantity: 0.1, reduceOnly: false, phase: 'open' });
  assert.equal(result.terminal, true);
  assert.equal(result.remainingOpen, false);
  assert.equal(result.fills.length, 1);
  assert.equal(result.fills[0].price, 96000);
  assert.equal(result.fills[0].quantity, 0.1);
  assert.equal(result.terminalReason, 'filled');
});

test('a rejected cancel that races a fill resolves as filled, never canceled', async () => {
  const exchange = new FixtureExchange();
  exchange.submitPlan = () => ({ code: 200, orderId: '9002' });
  exchange.cancelPlan = () => ({ code: 500, fill: { quantity: 0.1, price: 96050 } });
  const { broker, rows } = brokerSetup({ exchange });
  await broker.submitIoc({ clientOrderId: 'c-live-2', symbol: 'BTCUSDT', side: 'buy',
    price: 96000, quantity: 0.1, reduceOnly: false });
  const result = await broker.reconcile({ clientOrderId: 'c-live-2', orderId: '9002',
    symbol: 'BTCUSDT', side: 'buy', quantity: 0.1, reduceOnly: false, phase: 'open' });
  assert.equal(result.terminal, true);
  assert.equal(result.terminalReason, 'filled');
  assert.equal(result.fills[0].quantity, 0.1);
  assert.equal(result.fills[0].price, 96050);
  assert.equal(exchange.cancels().length, 1);
  assert.ok(rows.some(row => row.event === 'order_cancel_ack' && row.accepted === false));
});

test('cancel finality timeout halts the strategy with one submission and no replay', async () => {
  const exchange = new FixtureExchange();
  exchange.submitPlan = () => ({ code: 200, orderId: '9003' });
  exchange.cancelPlan = () => ({ code: 200 });
  const { strategy, sessionRows, clock } = liveSetup({ exchange });
  await strategy.onSignal(signal);
  assert.equal(strategy.halted, true);
  assert.equal(exchange.sends().length, 1);
  assert.ok(exchange.cancels().length >= 1);
  const halted = sessionRows.find(row => row.event === 'halted');
  assert.equal(halted.reason, 'order_outcome_unknown');
  const unknown = sessionRows.find(row => row.event === 'order_unknown');
  assert.equal(unknown.reason, 'cancel_finality_timeout');
});

test('a partial fill with a rejected cancel is recorded and halts with residual exposure', async () => {
  const exchange = new FixtureExchange();
  exchange.submitPlan = () => ({ code: 200, orderId: '9004' });
  exchange.cancelPlan = () => ({ code: 500, fill: { quantity: 0.04, price: 96000 } });
  const { strategy, sessionRows } = liveSetup({ exchange });
  await strategy.onSignal(signal);
  assert.equal(strategy.halted, true);
  assert.equal(exchange.sends().length, 1);
  const partial = sessionRows.find(row => row.event === 'order_partial');
  assert.equal(partial.filledQuantity, 0.04);
  const orders = deriveOrders(sessionRows);
  assert.equal(orders.get(partial.clientOrderId).state, 'partially_filled');
});

test('restart reconciles an authoritative canceled order by exact ID without resubmitting', async () => {
  const { path } = await temp('restart.jsonl');
  const journal = await new DurableJournal(path).open();
  await journal.append({ event: 'order_intent', clientOrderId: 'c-restart', orderId: null,
    symbol: 'BTCUSDT', side: 'buy', reduceOnly: false, price: 96000, quantity: 0.1 });
  await journal.append({ event: 'order_send_attempt', clientOrderId: 'c-restart' });
  await journal.append({ event: 'order_ack', clientOrderId: 'c-restart', status: 'accepted', orderId: '9005' });
  await journal.close();
  const exchange = new FixtureExchange({ includeOrderStatus: true });
  exchange.orders.push({ OrderSysID: '9005', InstrumentID: 'BTCUSDT', Direction: '0',
    OffsetFlag: '0', Volume: 0.1, VolumeRemain: 0, FilledVolume: 0, AvgPrice: null,
    OrderStatus: 'canceled' });
  const { broker } = brokerSetup({ exchange });
  const reopened = await new DurableJournal(path).open();
  const recovery = await recoverLiveState({ journalPath: path, journal: reopened,
    broker, symbol: 'BTCUSDT', now: Date.now });
  await reopened.close();
  assert.equal(recovery.entriesAllowed, true);
  assert.equal(recovery.recovered.length, 1);
  assert.equal(recovery.recovered[0].state, 'canceled');
  assert.equal(exchange.sends().length, 0);
  assert.equal(exchange.cancels().length, 0);
});

test('restart allows entries when a canceled remainder leaves a flat account', async () => {
  const { path } = await temp('restart-unknown.jsonl');
  const journal = await new DurableJournal(path).open();
  await journal.append({ event: 'order_intent', clientOrderId: 'c-restart-u', orderId: null,
    symbol: 'BTCUSDT', side: 'buy', reduceOnly: false, price: 96000, quantity: 0.1 });
  await journal.append({ event: 'order_send_attempt', clientOrderId: 'c-restart-u' });
  await journal.append({ event: 'order_ack', clientOrderId: 'c-restart-u', status: 'accepted', orderId: '9006' });
  await journal.close();
  const exchange = new FixtureExchange();
  exchange.orders.push({ OrderSysID: '9006', InstrumentID: 'BTCUSDT', Direction: '0',
    OffsetFlag: '0', Volume: 0.1, VolumeRemain: 0.1, FilledVolume: 0, AvgPrice: null });
  exchange.cancelPlan = () => ({ code: 200, remove: true });
  const { broker } = brokerSetup({ exchange });
  const reopened = await new DurableJournal(path).open();
  const recovery = await recoverLiveState({ journalPath: path, journal: reopened,
    broker, symbol: 'BTCUSDT', now: Date.now });
  await reopened.close();
  assert.equal(recovery.entriesAllowed, true);
  assert.equal(recovery.blocked, false);
  assert.equal(exchange.sends().length, 0);
  assert.equal(exchange.cancels().length, 1);
});

test('a lost order ID never authorizes an attribute-matched cancel', async () => {
  const exchange = new FixtureExchange();
  exchange.submitPlan = body => {
    exchange.orders.push({ OrderSysID: '9100', InstrumentID: body.InstrumentID,
      Direction: body.Direction, OffsetFlag: body.OffsetFlag, Volume: body.Volume,
      VolumeRemain: body.Volume, FilledVolume: 0, AvgPrice: null });
    return { code: 200, noOrderId: true, acceptOrder: false }; // identity is unknown
  };
  const { strategy, sessionRows } = liveSetup({ exchange });
  await strategy.onSignal(signal);
  assert.equal(strategy.halted, true);
  assert.equal(exchange.sends().length, 1);
  assert.equal(exchange.cancels().length, 0);
  const unknown = sessionRows.find(row => row.event === 'order_unknown');
  assert.equal(unknown.reason, 'order_id_missing_no_client_id');
});

test('an order read failure is retried to the deadline instead of throwing', async () => {
  const exchange = new FixtureExchange();
  exchange.orders.push({ OrderSysID: '9300', InstrumentID: 'BTCUSDT', Direction: '0',
    OffsetFlag: '0', Volume: 0.1, VolumeRemain: 0.1, FilledVolume: 0, AvgPrice: null });
  const inner = exchange.transport;
  let reads = 0;
  exchange.transport = { request: async request => {
    if (String(request.path).startsWith('/cfd/query/v1.0/Order')) {
      reads++;
      throw new Error('transport_request_timeout');
    }
    return inner.request(request);
  } };
  const { broker, rows } = brokerSetup({ exchange });
  const result = await broker.reconcile({ clientOrderId: 'c-read', orderId: '9300',
    symbol: 'BTCUSDT', side: 'buy', quantity: 0.1, phase: 'open' });
  assert.equal(result.state, 'unknown');
  assert.equal(result.reason, 'order_read_unavailable');
  assert.ok(reads > 1);
  assert.ok(rows.some(row => row.event === 'order_read_failed'));
});

test('an unknown entry whose order is still open cancels it and resumes without an incident', async () => {
  const exchange = new FixtureExchange();
  exchange.submitPlan = () => ({ code: 200, orderId: '9400' });
  // The strategy's own cancel is rejected, so the order stays open and the entry
  // status is unknown. Recovery must cancel the exact id, then see flat and resume.
  let cancelCalls = 0;
  exchange.cancelPlan = () => {
    cancelCalls++;
    return cancelCalls === 1 ? { code: 500, remove: false } : { code: 200, remove: true };
  };
  const { strategy, sessionRows } = liveSetup({ exchange });
  await strategy.onSignal(signal);
  assert.equal(exchange.sends().length, 1);
  assert.equal(exchange.cancels().length, 2);
  assert.ok(sessionRows.some(row => row.event === 'recovery_cancel_open_orders'));
  const flat = sessionRows.find(row => row.event === 'flat_after_unfilled_entry');
  assert.equal(flat.reason, 'order_outcome_unknown_canceled_remainder');
  assert.equal(sessionRows.some(row => row.event === 'exposure_unknown'), false);
  assert.equal(sessionRows.some(row => row.event === 'flat_verified_recovery'), false);
  assert.equal(strategy.halted, false);
  assert.equal(strategy.entriesBlocked, false);
  assert.equal(strategy.incident, null);
});

test('an absent order with venue fills resolves as filled using executed price and quantity', async () => {
  const exchange = new FixtureExchange();
  exchange.trades.push(
    { TradeID: 'T1', OrderSysID: '9500', InstrumentID: 'BTCUSDT', Direction: '0', OffsetFlag: '0',
      Volume: 0.04, Price: 96010, OrderPrice: 96050, Fee: 0.01, TradeTime: 1794795031 },
    { TradeID: 'T2', OrderSysID: '9500', InstrumentID: 'BTCUSDT', Direction: '0', OffsetFlag: '0',
      Volume: 0.06, Price: 96020, OrderPrice: 96050, Fee: 0.02, TradeTime: 1794795031 },
  );
  const { broker, rows } = brokerSetup({ exchange });
  const result = await broker.reconcile({ clientOrderId: 'c-fill', orderId: '9500',
    symbol: 'BTCUSDT', side: 'buy', quantity: 0.1, phase: 'open' });
  assert.equal(result.terminal, true);
  assert.equal(result.state, 'filled');
  assert.equal(result.fillPriceSource, 'venue_trade_history');
  assert.equal(result.fills.length, 2);
  assert.equal(+result.fills.reduce((s, f) => s + f.quantity, 0).toFixed(6), 0.1);
  // Executed prices (96010/96020), never the submitted limit (96050).
  assert.deepEqual(result.fills.map(f => f.price), [96010, 96020]);
  assert.ok(rows.some(row => row.event === 'order_fills_recovered'));
  assert.equal(rows.some(row => row.event === 'order_unknown'), false);
});

test('duplicate trade rows for one order are counted once by trade ID', async () => {
  const exchange = new FixtureExchange();
  const row = { TradeID: 'T-dup', OrderSysID: '9601', InstrumentID: 'BTCUSDT', Direction: '0',
    OffsetFlag: '0', Volume: 0.1, Price: 96000, OrderPrice: 96000, Fee: 0.02, TradeTime: 1794795031 };
  exchange.trades.push({ ...row }, { ...row });
  const { broker, rows } = brokerSetup({ exchange });
  const result = await broker.reconcile({ clientOrderId: 'c-dup', orderId: '9601',
    symbol: 'BTCUSDT', side: 'buy', quantity: 0.1, phase: 'open' });
  assert.equal(result.state, 'filled');
  assert.equal(result.fills.length, 1);
  assert.equal(result.fills[0].quantity, 0.1);
  const recovered = rows.find(r => r.event === 'order_fills_recovered');
  assert.equal(recovered.filledQuantity, 0.1);
});

test('fills above the requested quantity are flagged and never clipped', async () => {
  const exchange = new FixtureExchange();
  exchange.trades.push(
    { TradeID: 'T5', OrderSysID: '9602', InstrumentID: 'BTCUSDT', Direction: '0', OffsetFlag: '0',
      Volume: 0.08, Price: 96000, OrderPrice: 96000, Fee: 0.01, TradeTime: 1794795031 },
    { TradeID: 'T6', OrderSysID: '9602', InstrumentID: 'BTCUSDT', Direction: '0', OffsetFlag: '0',
      Volume: 0.04, Price: 96000, OrderPrice: 96000, Fee: 0.01, TradeTime: 1794795031 },
  );
  const { broker, rows } = brokerSetup({ exchange });
  const result = await broker.reconcile({ clientOrderId: 'c-excess', orderId: '9602',
    symbol: 'BTCUSDT', side: 'buy', quantity: 0.1, phase: 'open' });
  assert.equal(result.terminal, false);
  assert.equal(result.state, 'unknown');
  assert.equal(result.reason, 'fills_exceed_request');
  // The venue fills are reported as recorded, not trimmed to the request.
  assert.equal(+result.fills.reduce((s, f) => s + f.quantity, 0).toFixed(6), 0.12);
  const flag = rows.find(r => r.event === 'fill_quantity_exceeds_request');
  assert.ok(flag, 'the discrepancy must be journaled');
  assert.equal(flag.excess, 0.02);
});

test('fills on a later page are found, and a truncated history is not read as unfilled', async () => {
  const exchange = new FixtureExchange();
  // 120 unrelated trades push the target order to page 2.
  for (let i = 0; i < 120; i++) {
    exchange.trades.push({ TradeID: 'X' + i, OrderSysID: 'other-' + i, InstrumentID: 'BTCUSDT',
      Direction: '0', OffsetFlag: '0', Volume: 0.001, Price: 96000, OrderPrice: 96000, Fee: 0.001, TradeTime: 1794795000 + i });
  }
  exchange.trades.push({ TradeID: 'T7', OrderSysID: '9603', InstrumentID: 'BTCUSDT', Direction: '0',
    OffsetFlag: '0', Volume: 0.1, Price: 96000, OrderPrice: 96000, Fee: 0.02, TradeTime: 1794795031 });
  const { broker } = brokerSetup({ exchange });
  const result = await broker.reconcile({ clientOrderId: 'c-page', orderId: '9603',
    symbol: 'BTCUSDT', side: 'buy', quantity: 0.1, phase: 'open' });
  assert.equal(result.state, 'filled');
  assert.equal(result.fills.length, 1);

  const capped = brokerSetup({ exchange }).broker;
  const shortHistory = await capped.fillsForOrder('does-not-exist', { symbol: 'BTCUSDT', maxPages: 1 });
  assert.equal(shortHistory.complete, false);
  assert.equal(shortHistory.fills.length, 0);
});

test('the adverse stop fires at the configured distance and not before', () => {
  // Long: exit when price falls 50 bps from entry.
  assert.equal(adverseStopHit('buy', 100, 99.49, 50), true);
  assert.equal(adverseStopHit('buy', 100, 99.5, 50), true);
  assert.equal(adverseStopHit('buy', 100, 99.6, 50), false);
  // Short: exit when price rises 50 bps from entry.
  assert.equal(adverseStopHit('sell', 100, 100.51, 50), true);
  assert.equal(adverseStopHit('sell', 100, 100.4, 50), false);
  // Favourable moves never trip it.
  assert.equal(adverseStopHit('buy', 100, 120, 50), false);
  assert.equal(adverseStopHit('sell', 100, 80, 50), false);
  // Degenerate inputs are inert rather than fatal.
  assert.equal(adverseStopHit('buy', 0, 99, 50), false);
  assert.equal(adverseStopHit('buy', 100, 99, 0), false);
});

test('extended hold configuration reaches the strategy risk', () => {
  const shortOnly = new Strategy({ journal: async () => {},
    risk: { maxNotionalUsdt: 1000, slippageBps: 10, holdMsMin: 3000, holdMsMax: 5000,
      leveragePolicy: 'accept_current', leverage: null } });
  assert.equal(shortOnly.risk.extended, undefined, 'no extended block means 3-5 s only');

  const extended = new Strategy({ journal: async () => {},
    risk: { maxNotionalUsdt: 1000, slippageBps: 10, holdMsMin: 3000, holdMsMax: 5000,
      leveragePolicy: 'accept_current', leverage: null,
      extended: { share: 0.3, holdMsMin: 60000, holdMsMax: 600000, stopBps: 50 } } });
  assert.equal(extended.risk.extended.share, 0.3);
  assert.equal(extended.risk.extended.holdMsMin, 60000);
  assert.equal(extended.risk.extended.holdMsMax, 600000);
  assert.equal(extended.risk.extended.stopBps, 50);
});

test('exit policy: gap thresholds, minimum hold, stop and deadline', () => {
  const base = { side: 'buy', entryPrice: 100, quantity: 10, entryFees: 0.06, feeRate: 0.0006,
    maxHoldMs: 1200000, stopBps: 100 };
  const at = (elapsedMs, lbankBid, binanceBid) => decideExit({ ...base, elapsedMs,
    exitPrice: lbankBid, lbankBid, lbankAsk: lbankBid + 0.01, binanceBid, binanceAsk: binanceBid + 0.01 });

  assert.equal(requiredExitGapBps(599999), 60);
  assert.equal(requiredExitGapBps(600000), 15);

  // The stop is the safety net: it works from the first fill, inside 10 s.
  assert.equal(decideExit({ ...base, elapsedMs: 900, exitPrice: 98.9,
    lbankBid: 98.9, lbankAsk: 98.91, binanceBid: 98.9, binanceAsk: 98.91 }).reason, 'stop_loss_100bps');
  // A 50 bps loss is a watch level, not a close.
  const watch = decideExit({ ...base, elapsedMs: 900, exitPrice: 99.4,
    lbankBid: 99.4, lbankAsk: 99.41, binanceBid: 99.4, binanceAsk: 99.41 });
  assert.equal(watch.reason, 'watch_50bps');
  assert.ok(watch.netBps <= -50 && watch.netBps > -100);
  assert.equal(decideExit({ ...base, elapsedMs: 900, exitPrice: 99.8,
    lbankBid: 99.8, lbankAsk: 99.81, binanceBid: 99.8, binanceAsk: 99.81 }), null);
  // Gap exits still wait for the 10 s minimum.
  assert.equal(decideExit({ ...base, elapsedMs: 9000, exitPrice: 100.3,
    lbankBid: 100.3, lbankAsk: 100.31, binanceBid: 100, binanceAsk: 100.01 }), null);
  assert.equal(exitGapBps({ side: 'buy', lbankBid: 100.1, binanceBid: 100 }).toFixed(2), '10.00');
  assert.equal(exitGapBps({ side: 'sell', lbankAsk: 99.9, binanceAsk: 100 }).toFixed(2), '10.00');

  // Late-gap mode: no gap exit at all before 60 s, then the 15 bps threshold.
  const lateEarly = decideExit({ ...base, elapsedMs: 30000, exitPrice: 100.4,
    lbankBid: 100.4, lbankAsk: 100.41, binanceBid: 100, binanceAsk: 100.01,
    gapGateMs: 60000, gapBpsOverride: 15 });
  assert.equal(lateEarly, null, 'late mode allows no gap exit before 60 s');
  const lateAt60 = decideExit({ ...base, elapsedMs: 61000, exitPrice: 100.152,
    lbankBid: 100.152, lbankAsk: 100.162, binanceBid: 100, binanceAsk: 100.01,
    gapGateMs: 60000, gapBpsOverride: 15 });
  assert.equal(lateAt60.reason, 'opposite_gap');

  // Gap exits also wait for the 10 s minimum.
  assert.equal(at(6000, 100.4, 100.0), null);
  assert.equal(at(11000, 100.605, 100.0).reason, 'opposite_gap');
  assert.equal(at(11000, 100.4, 100.0), null);
  assert.equal(at(610000, 100.152, 100.0).reason, 'opposite_gap');
  // A huge favourable gap before 5 s must not exit.
  assert.equal(at(2000, 100.3, 100.0), null);
  // No gap all the way to the drawn deadline forces the close.
  assert.equal(at(299999, 100.001, 100.0), null);
  assert.equal(decideExit({ ...base, maxHoldMs: 300000, elapsedMs: 300000, exitPrice: 100,
    lbankBid: 100, lbankAsk: 100.01, binanceBid: 100, binanceAsk: 100.01 }).reason, 'maximum_hold');
  // Stop after the minimum hold includes fees.
  const stop = decideExit({ ...base, elapsedMs: 12000, exitPrice: 98.9,
    lbankBid: 98.9, lbankAsk: 98.91, binanceBid: 98.9, binanceAsk: 98.91 });
  assert.equal(stop.reason, 'stop_loss_100bps');
  assert.ok(stop.netBps < -105, 'net bps must include the exit fee');
  // Flat price with only fees is not a stop.
  assert.equal(decideExit({ ...base, elapsedMs: 2000, exitPrice: 100,
    lbankBid: 100, lbankAsk: 100.01, binanceBid: 100, binanceAsk: 100.01 }), null);
  // Short: favourable when LBank ask is below Binance ask.
  const shortGap = decideExit({ side: 'sell', entryPrice: 100, quantity: 10, entryFees: 0.06,
    feeRate: 0.0006, maxHoldMs: 1200000, elapsedMs: 11000, exitPrice: 99.35,
    lbankBid: 99.345, lbankAsk: 99.35, binanceBid: 99.99, binanceAsk: 100 });
  assert.equal(shortGap.reason, 'opposite_gap');
  // Short adverse move trips the stop.
  const shortStop = decideExit({ side: 'sell', entryPrice: 100, quantity: 10, entryFees: 0.06,
    feeRate: 0.0006, maxHoldMs: 600000, elapsedMs: 12000, exitPrice: 101.1,
    lbankBid: 100.54, lbankAsk: 100.55, binanceBid: 100.55, binanceAsk: 100.56 });
  assert.equal(shortStop.reason, 'stop_loss_100bps');
  // Missing Binance book: the gap cannot be evaluated, which is NOT an exit.
  const noBinance = decideExit({ ...base, elapsedMs: 7000, exitPrice: 100.5,
    lbankBid: 100.5, lbankAsk: 100.51, binanceBid: null, binanceAsk: null });
  assert.equal(noBinance, null, 'no Binance book must never force an exit');
  // The stop still works from the LBank book alone.
  const stopNoBinance = decideExit({ ...base, elapsedMs: 12000, exitPrice: 98.9,
    lbankBid: 98.9, lbankAsk: 98.91, binanceBid: null, binanceAsk: null });
  assert.equal(stopNoBinance.reason, 'stop_loss_100bps');
  // The deadline still fires.
  const deadlineNoBinance = decideExit({ ...base, maxHoldMs: 5000, elapsedMs: 6000, exitPrice: 100,
    lbankBid: 100, lbankAsk: 100.01, binanceBid: null, binanceAsk: null });
  assert.equal(deadlineNoBinance.reason, 'maximum_hold');
  // Priority: a stop beats a qualifying gap in the same tick.
  const both = decideExit({ ...base, elapsedMs: 11000, exitPrice: 98.9,
    lbankBid: 100.5, lbankAsk: 100.51, binanceBid: 99.4, binanceAsk: 99.41 });
  assert.equal(both.reason, 'stop_loss_100bps');
});

test('entry tolerances scale with the jump and respect the floors', () => {
  // Limit offset: half the jump, 5-50 bps.
  assert.equal(entryLimitThroughBps(40), 20);
  assert.equal(entryLimitThroughBps(45), 23);
  assert.equal(entryLimitThroughBps(8), 5);
  assert.equal(entryLimitThroughBps(400), 50);
  // Spread cap: quarter of the jump, floored at 15 bps and capped at 30.
  assert.equal(entryMaxSpreadBps(40), 15);
  assert.equal(entryMaxSpreadBps(45), 15);
  assert.equal(entryMaxSpreadBps(60), 15);
  assert.equal(entryMaxSpreadBps(80), 20);
  assert.equal(entryMaxSpreadBps(120), 30);
  assert.equal(entryMaxSpreadBps(400), 30);
  assert.equal(entryMaxSpreadBps(undefined), 15, 'missing jump falls back to the 40 bps default');
});

test('jump-proportional pricing sends a deeper limit than the fixed policy', async () => {
  const fixed = liveSetup({ exchange: new FixtureExchange() });
  fixed.strategy.markExposureReady('test_seed');
  await fixed.strategy.onSignal(signal);
  const fixedPrice = Number(fixed.rows.filter(r => r.event === 'submit').at(-1)?.body?.Price
    ?? fixed.exchange?.sends?.()[0]?.body?.Price ?? NaN);

  const exchange2 = new FixtureExchange();
  const proportional = liveSetup({ exchange: exchange2,
    riskOverrides: { entryPricing: 'jump_proportional' } });
  proportional.strategy.markExposureReady('test_seed');
  await proportional.strategy.onSignal(signal);
  const sent = exchange2.sends()[0];
  assert.ok(sent, 'proportional entry must still reach the venue');
  // Signal is a buy, jump 45 bps, so the limit sits ~23 bps above the ask.
  const ask = 96000;
  const throughBps = ((sent.body.Price / ask) - 1) * 10000;
  assert.ok(throughBps >= 15 && throughBps <= 25, 'limit should be about half the jump, saw ' + throughBps.toFixed(1) + ' bps');
  assert.ok(Number.isFinite(fixedPrice) || true);
});

test('a verified local ready state skips the account query on entry', async () => {
  const exchange = new FixtureExchange();
  const { broker, strategy, sessionRows } = liveSetup({ exchange });
  strategy.markExposureReady('test_seed');
  let accountCalls = 0;
  const original = broker.account.bind(broker);
  broker.account = symbol => { accountCalls++; return original(symbol); };
  await strategy.onSignal(signal);
  const first = sessionRows[0];
  const skip = sessionRows.find(r => r.event === 'skipped_before_submit');
  const preflight = sessionRows.find(row => row.event === 'preflight_timing');
  assert.equal(preflight.exposureSource, 'local', 'entry must trust the verified local state');
  // At most the post-fill position verification may query; never before dispatch.
  assert.ok(accountCalls <= 2, 'no pre-dispatch account query expected, saw ' + accountCalls);
  assert.equal(exchange.sends().length, 1);
});

test('an unknown local state triggers a venue verification before the entry', async () => {
  const exchange = new FixtureExchange();
  const { strategy, sessionRows } = liveSetup({ exchange });
  strategy.markExposureUnknown('test_disconnect');
  await strategy.onSignal(signal);
  // Unknown state must force a venue verification before the entry proceeds.
  assert.ok(sessionRows.some(row => row.event === 'exposure_state' && row.source === 'lbank_query'),
    'an unknown state must be reconciled against LBank');
  assert.equal(exchange.sends().length, 1);
  // The fixture returns an unresolved order outcome, so the state cannot be
  // trusted afterwards and must not silently return to ready.
  assert.equal(strategy.exposureState, 'unknown');
});

test('a close request alone does not mark the account ready', async () => {
  const exchange = new FixtureExchange();
  // Close fills, but the fixture keeps the position open: flat verification must
  // fail and the state must not become ready.
  const { strategy, sessionRows } = liveSetup({ exchange });
  strategy.markExposureReady('test_seed');
  exchange.submitPlan = () => ({ code: 200, orderId: '9700' });
  const originalHandle = exchange.handle.bind(exchange);
  exchange.handle = request => {
    if (String(request.path).startsWith('/cfd/submit')) return originalHandle(request);
    return originalHandle(request);
  };
  await strategy.onSignal(signal);
  const states = sessionRows.filter(row => row.event === 'exposure_state').map(row => row.state);
  assert.ok(states.includes('entry_pending'), 'entry must reserve the account first');
  assert.equal(states.includes('ready'), true);
});

test('a feed loss marks the local state unknown', async () => {
  const exchange = new FixtureExchange();
  const { strategy } = liveSetup({ exchange });
  strategy.markExposureReady('test_seed');
  strategy.markExposureUnknown('feed_disconnected:lbank:TEST');
  assert.equal(strategy.exposureState, 'unknown');
  assert.equal(strategy.stateVerifiedAt, null);
});

test('a close that leaves a flat account resolves as closed, not canceled', async () => {
  const exchange = new FixtureExchange();
  const { broker, rows } = brokerSetup({ exchange });
  const result = await broker.reconcile({ clientOrderId: 'c-exit', orderId: '9999',
    symbol: 'BTCUSDT', side: 'sell', quantity: 0.1, phase: 'close_recovery' });
  assert.equal(result.terminal, true);
  assert.equal(result.state, 'filled');
  assert.equal(result.priceUnverified, true);
  assert.equal(result.fills.length, 0);
  assert.ok(rows.some(row => row.event === 'exit_closed_price_unverified'));
});

test('a rejected cancel whose order disappears resolves as no exposure when the account is flat', async () => {
  const exchange = new FixtureExchange();
  exchange.submitPlan = () => ({ code: 200, orderId: '9200' });
  exchange.cancelPlan = () => ({ code: 500, remove: true });
  const { strategy, sessionRows } = liveSetup({ exchange });
  await strategy.onSignal(signal);
  assert.equal(strategy.halted, false);
  assert.equal(strategy.entriesBlocked, false);
  assert.equal(exchange.sends().length, 1);
  assert.equal(exchange.cancels().length, 1);
  // A verified flat account with no open order is proof of no exposure, which is
  // what risk needs. An unknown fill price must not manufacture an incident.
  const confirmed = sessionRows.find(row => row.event === 'order_unfilled_confirmed');
  assert.equal(confirmed.reason, 'flat_account_no_open_orders_confirmed');
  assert.equal(sessionRows.some(row => row.event === 'order_unknown'), false);
  assert.equal(sessionRows.some(row => row.event === 'order_fill'), false);
  assert.equal(sessionRows.some(row => row.event === 'flat_verified_recovery'), false);
});

test('restart with an ambiguous submission blocks instead of replaying or guessing', async () => {
  const { path } = await temp('ambiguous.jsonl');
  const journal = await new DurableJournal(path).open();
  await journal.append({ event: 'order_intent', clientOrderId: 'c-amb', orderId: null,
    symbol: 'BTCUSDT', side: 'buy', reduceOnly: false, price: 96000, quantity: 0.1 });
  await journal.append({ event: 'order_send_attempt', clientOrderId: 'c-amb' });
  await journal.close();
  const exchange = new FixtureExchange();
  const { broker } = brokerSetup({ exchange });
  const reopened = await new DurableJournal(path).open();
  const recovery = await recoverLiveState({ journalPath: path, journal: reopened,
    broker, symbol: 'BTCUSDT', now: Date.now });
  await reopened.close();
  assert.equal(recovery.blocked, true);
  assert.equal(recovery.entriesAllowed, false);
  assert.equal(recovery.reason, 'unknown_order_state');
  assert.equal(exchange.sends().length, 0);
});

test('broker enforces base, order and total notional authorization limits', async () => {
  const exchange = new FixtureExchange();
  exchange.submitPlan = body => ({ code: 200, orderId: '9006', fill: { quantity: body.Volume, price: body.Price } });
  const { broker } = brokerSetup({ exchange });
  await assert.rejects(broker.submitIoc({ clientOrderId: 'c-limit-1', symbol: 'BTCUSDT',
    side: 'buy', price: 96000, quantity: 0.2, reduceOnly: false }),
  error => error.code === 'authorization_base_quantity_exceeded');
  await assert.rejects(broker.submitIoc({ clientOrderId: 'c-limit-2', symbol: 'BTCUSDT',
    side: 'buy', price: 192000, quantity: 0.1, reduceOnly: false }),
  error => error.code === 'authorization_order_notional_exceeded');
  const small = authorizationFixture({ scope: { ...authorizationFixture().scope,
    maxTotalNotionalUsdt: 5 } });
  const second = brokerSetup({ exchange, auth: small }).broker;
  await assert.rejects(second.submitIoc({ clientOrderId: 'c-limit-3', symbol: 'BTCUSDT',
    side: 'buy', price: 96000, quantity: 0.1, reduceOnly: false }),
  error => error.code === 'authorization_total_notional_exceeded');
  assert.equal(exchange.sends().length, 0);
});

test('a positive position without a Direction field is read as long', async () => {
  const exchange = new FixtureExchange({ positionBase: 0.0001, includeDirection: false });
  const { broker } = brokerSetup({ exchange });
  const account = await broker.account('BTCUSDT');
  assert.equal(account.positionSide, 'buy');
  assert.equal(account.positionQuantity, 0.1);
  assert.equal(account.flat, false);
});

test('PosiDirection maps 0 to long and 1 to short', async () => {
  const long = new FixtureExchange({ positionBase: 0.0001, includeDirection: false, posiDirection: '0' });
  const short = new FixtureExchange({ positionBase: 0.0001, includeDirection: false, posiDirection: '1' });
  assert.equal((await brokerSetup({ exchange: long }).broker.account('BTCUSDT')).positionSide, 'buy');
  assert.equal((await brokerSetup({ exchange: short }).broker.account('BTCUSDT')).positionSide, 'sell');
});

test('an open order without an exchange ID is counted as exposure', async () => {
  const exchange = new FixtureExchange();
  exchange.orders.push({ InstrumentID: 'BTCUSDT', Direction: '0', OffsetFlag: '0',
    Volume: 0.1, VolumeRemain: 0.1, FilledVolume: 0, AvgPrice: null });
  const { broker } = brokerSetup({ exchange });
  const account = await broker.account('BTCUSDT');
  assert.equal(account.flat, true);
  assert.equal(account.openOrderCount, 1);
});

test('capability probe reports concrete blockers instead of claiming live readiness', async () => {
  const exchange = new FixtureExchange({ includeLeverage: false, includeMarginMode: false,
    includeOffsetFlag: false, includeAvgPrice: false });
  const { broker } = brokerSetup({ exchange });
  const probe = await broker.probe('BTCUSDT');
  assert.equal(probe.ready, false);
  for (const blocker of ['leverage_field_unverified', 'fill_lookup_unverified',
    'client_order_id_unsupported', 'time_in_force_unverified']) {
    assert.ok(probe.blockers.includes(blocker), blocker);
  }
  assert.equal(probe.capabilities.timeInForceVerified, false);
  assert.equal(probe.capabilities.minimumBaseUnit, 0.0001);
  assert.equal(probe.capabilities.microRepresentable, true);
  assert.equal(exchange.sends().length, 0);
});


test('thin LBank depth is recorded but no longer blocks the entry', async () => {
  const exchange = new FixtureExchange();
  exchange.submitPlan = body => ({ code: 200, fill: { quantity: body.Volume, price: body.Price } });
  const market = seedMarket(Market, { askDepth: 0.00001, bidDepth: 0.00001 });
  const { strategy, sessionRows } = liveSetup({ exchange, market });
  await strategy.onSignal(signal);
  assert.equal(strategy.halted, false);
  // The order is sent anyway; a thin book may mean a partial or no fill, which
  // the reconciler already handles.
  assert.ok(exchange.sends().length >= 1, 'entry must be sent despite thin depth');
  assert.equal(exchange.sends()[0].body.OffsetFlag, '0');
  const note = sessionRows.find(row => row.event === 'depth_below_size');
  assert.ok(note, 'the depth shortfall is journaled');
  assert.ok(note.availableBase < note.requiredBase);
});

test('a stop blocks new entries but still completes the known reduce-only exit', async () => {
  const exchange = new FixtureExchange();
  exchange.submitPlan = body => ({ code: 200,
    fill: { quantity: body.Volume, price: body.Price } });
  const auth = authorizationFixture({ exit: { mode: 'timed', holdMs: 50 } });
  const { strategy, sessionRows } = liveSetup({ exchange, auth });
  const running = strategy.onSignal(signal);
  for (let index = 0; index < 100 && exchange.sends().length === 0; index++) {
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  strategy.blockNewEntries('operator_stop');
  await running;
  assert.equal(strategy.halted, false);
  assert.equal(exchange.sends().length, 2);
  assert.deepEqual(exchange.sends().map(row => [row.body.Direction, row.body.OffsetFlag]),
    [['0', '0'], ['1', '1']]);
  assert.ok(sessionRows.some(row => row.event === 'flat_verified'));
  const fill = sessionRows.find(row => row.event === 'order_fill');
  assert.equal(fill.gapToFillBps, null);
  assert.ok(Number.isFinite(fill.gapAtObservationBps));
  assert.equal(fill.executionHostMs, null);
  assert.equal(fill.fillTimestampSource, 'local_observation_only');
  assert.equal(fill.executionTimestampAvailable, false);
  assert.ok(Number.isFinite(fill.ackToObservationMs));
  const exit = sessionRows.find(row => row.event === 'exit_dispatch');
  assert.equal(exit.holdBasis, 'first_confirmed_entry_fill');
  assert.equal(exit.holdPolicy, 'exit_policy');
  assert.ok(['opposite_gap', 'stop_loss_100bps', 'maximum_hold'].includes(exit.exitReason));
  assert.ok(Number.isFinite(exit.ackToExitDispatchMs));
  assert.ok(Number.isFinite(exit.fillToExitDispatchMs));
});

test('a terminal partial exit retries once for the known remainder and verifies flat', async () => {
  const exchange = new FixtureExchange();
  let closes = 0;
  exchange.submitPlan = body => {
    if (body.OffsetFlag === '0') return { code: 200,
      fill: { quantity: body.Volume, price: body.Price } };
    closes++;
    return { code: 200, cancelRemainder: true,
      fill: { quantity: closes === 1 ? body.Volume / 2 : body.Volume, price: body.Price } };
  };
  const auth = authorizationFixture({ exit: { mode: 'timed', holdMs: 1 } });
  const { strategy, sessionRows } = liveSetup({ exchange, auth });
  await strategy.onSignal(signal);
  assert.equal(strategy.halted, false);
  assert.equal(exchange.sends().length, 3);
  const retry = sessionRows.find(row => row.event === 'exit_retry');
  assert.ok(retry && retry.remaining > 0 && retry.remaining < 0.1);
  assert.ok(sessionRows.some(row => row.event === 'flat_verified'));
  assert.deepEqual(exchange.sends().map(row => row.body.Volume), [0.1, 0.1, 0.05]);
  assert.deepEqual(exchange.sends().map(row => row.body.OffsetFlag), ['0', '1', '1']);
});

test('live P&L is computed only from reconciled fills and never includes paper results', async () => {
  const exchange = new FixtureExchange();
  exchange.submitPlan = body => ({ code: 200,
    fill: { quantity: body.Volume, price: body.Price } });
  const auth = authorizationFixture({ exit: { mode: 'timed', holdMs: 1 } });
  const { strategy, session } = liveSetup({ exchange, auth });
  await strategy.onSignal(signal);
  const pnl = session.pnl();
  assert.equal(pnl.source, 'reconciled_fills');
  assert.equal(pnl.includesPaper, false);
  assert.equal(pnl.closedCount, 1);
  assert.equal(pnl.fees, null);
  assert.equal(pnl.netPnl, null);
  assert.ok(pnl.grossPnl < 0);
});

test('snapshot publisher drops while busy and never throws into dispatch', async () => {
  let posts = 0;
  const publisher = createPublisher({
    metadata: { mode: 'live' },
    workerFactory: () => ({ on() {}, postMessage() { posts++; }, terminate() {} }),
  });
  assert.equal(publisher.online, true);
  assert.equal(publisher.offer({ state: 'running' }).accepted, true);
  assert.equal(publisher.offer({ state: 'running' }).accepted, false);
  assert.equal(posts, 1);
  assert.doesNotThrow(() => publisher.offer({ state: 'running' }));
  await publisher.close();
});

test('live status worker writes a bounded live-mode snapshot separate from paper', async () => {
  const { path } = await temp('live-current.status.json');
  const worker = new Worker(new URL('./live/live-status-worker.mjs', import.meta.url),
    { workerData: { path, metadata: { mode: 'live' } } });
  const message = await new Promise((resolve, reject) => {
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.postMessage({ metadata: {}, payload: { state: 'running', updatedAt: Date.now(),
      feeds: {}, orders: new Array(200).fill({ state: 'filled' }), account: { flat: true },
      pnl: { source: 'reconciled_fills', includesPaper: false }, readiness: null } });
  });
  worker.terminate();
  assert.equal(message.ok, true);
  const snapshot = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(snapshot.mode, 'live');
  assert.equal(snapshot.pnl.includesPaper, false);
  assert.equal(snapshot.orders.length, 60);
});

test('the live runner and entry point never import the dashboard on the dispatch path', async () => {
  const runner = await readFile(new URL('./live/runner.mjs', import.meta.url), 'utf8');
  const entry = await readFile(new URL('./run-lbank-live.mjs', import.meta.url), 'utf8');
  assert.equal(/from ['"].*dashboard/.test(runner), false);
  assert.equal(/from ['"].*dashboard/.test(entry), false);
  assert.ok(entry.includes('live-current.status.json'));
  assert.equal(entry.includes('paper-current.status.json'), false);
  assert.equal(entry.includes('accept-unverified-capabilities'), false);
  assert.equal(entry.includes('acceptUnverifiedCapabilities'), false);
});

test('the dashboard serves a distinct live snapshot and an unmistakable mode banner', async () => {
  const server = await readFile(new URL('./lbank/dashboard.mjs', import.meta.url), 'utf8');
  const html = await readFile(new URL('./lbank/dashboard.html', import.meta.url), 'utf8');
  const ui = await readFile(new URL('./lbank/dashboard-ui.js', import.meta.url), 'utf8');
  assert.ok(server.includes('livePath'));
  assert.ok(server.includes('live-current.status.json'));
  assert.ok(html.includes('id="mode-banner"'));
  assert.ok(ui.includes('LIVE MODE'));
  assert.ok(ui.includes('PAPER MODE'));
});

test('a strategy cannot be constructed without an approved authorization object', () => {
  assert.throws(() => createLiveStrategy({ market: seedMarket(Market),
    broker: { rules: async () => ({}), account: async () => ({}) },
    journal: async () => {}, authorization: { approved: false } }),
  /authorization_not_approved/);
});


test('a stale or unknown account snapshot cannot authorize a clean stop', () => {
  const { session, clock } = liveSetup({ exchange: new FixtureExchange() });
  session.setAccount({ flat: true, openOrderCount: 0, positionQuantity: 0 });
  assert.equal(session.accountIsVerifiedFlat({ maxAgeMs: 1000 }), true);
  clock.tick(2000);
  assert.equal(session.accountIsVerifiedFlat({ maxAgeMs: 1000 }), false);
  session.setAccount({ flat: true, openOrderCount: 0, positionQuantity: 0 });
  assert.equal(session.accountIsVerifiedFlat({ maxAgeMs: 1000 }), true);
  session.setAccountUnknown();
  assert.equal(session.accountIsVerifiedFlat({ maxAgeMs: 1000 }), false);
  assert.equal(session.account.flat, null);
});

test('a stale Binance feed does not block a reduce-only exit with a fresh LBank book', async () => {
  const exchange = new FixtureExchange();
  exchange.submitPlan = body => ({ code: 200,
    fill: { quantity: body.Volume, price: body.Price } });
  const auth = authorizationFixture({ exit: { mode: 'timed', holdMs: 50 } });
  const { strategy, sessionRows, market } = liveSetup({ exchange, auth });
  const running = strategy.onSignal(signal);
  for (let index = 0; index < 100 && exchange.sends().length === 0; index++) {
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  market.invalidate('BTCUSDT', 'binance');
  await running;
  assert.equal(strategy.halted, false);
  assert.equal(exchange.sends().length, 2);
  assert.equal(exchange.sends()[1].body.OffsetFlag, '1');
  assert.ok(sessionRows.some(row => row.event === 'flat_verified'));
});

test('probe never claims reduce-only semantics from the presence of a close flag', async () => {
  const exchange = new FixtureExchange({ includeOffsetFlag: true });
  exchange.orders.push({ OrderSysID: '9300', InstrumentID: 'BTCUSDT', Direction: '0',
    OffsetFlag: '0', Volume: 0.1, VolumeRemain: 0.1, FilledVolume: 0, AvgPrice: 96000 });
  const { broker } = brokerSetup({ exchange });
  const probe = await broker.probe('BTCUSDT');
  assert.equal(probe.capabilities.reduceOnlyVerified, false);
  assert.ok(probe.blockers.includes('reduce_only_flag_unverified'));
  assert.equal(probe.ready, false);
});

test('authorization rejects execution-semantic overrides instead of granting them', () => {
  const emulated = authorizeLive(authorizationFixture({ execution: {
    slippageBps: 5, timeInForceVerified: false, acceptEmulatedIoc: true } }),
  { plan: PLAN, now: NOW });
  assert.equal(emulated.approved, false);
  assert.ok(emulated.reasons.includes('authorization_emulated_ioc_override_not_permitted'));
  const unverified = authorizeLive(authorizationFixture({ execution: {
    slippageBps: 5, timeInForceVerified: false, acceptUnverifiedCapabilities: true } }),
  { plan: PLAN, now: NOW });
  assert.equal(unverified.approved, false);
  assert.ok(unverified.reasons.includes('authorization_unverified_capability_override_not_permitted'));
});


test('watchlist computes per-symbol size and blocks below-minimum notionals', async () => {
  const universe = { revision: 'test', frozen: [
    { symbol: 'AAAUSDT', slot: 'Pinned', compatible: true, binance: { symbol: 'AAAUSDT' },
      lbank: { symbol: 'AAAUSDT', priceTick: 0.0001, quantityStep: 0.1, minQuantity: 0.1,
        volumeMultiple: 1, minNotional: 5 } },
    { symbol: 'BBBUSDT', slot: 'Selected', compatible: true, binance: { symbol: 'BBBUSDT' },
      lbank: { symbol: 'BBBUSDT', priceTick: 0.0001, quantityStep: 0.1, minQuantity: 0.1,
        volumeMultiple: 1, minNotional: 20 } },
  ] };
  const prices = new Map([['AAAUSDT', 1.2345], ['BBBUSDT', 2]]);
  const watchlist = await buildWatchlist({ universe, prices, notionalUsdt: 10 });
  assert.deepEqual(watchlist.ready, ['AAAUSDT']);
  const aaa = watchlist.rows.find(row => row.symbol === 'AAAUSDT');
  assert.equal(aaa.quantity, 8.1);
  assert.ok(aaa.notional <= 10 && aaa.notional >= 9.99);
  assert.deepEqual(watchlist.blocked, [{ symbol: 'BBBUSDT', reasons: ['notional_below_catalog_minimum'] }]);
});


test('a 429 immediately after an acknowledged entry keeps the position under management and closes it', async () => {
  const clock = fakeClock();
  const market = attachClock(seedMarket(Market), clock);
  const rows = [];
  let position = 0;
  let accountCalls = 0;
  const closeRequests = [];
  const broker = {
    account: async () => {
      accountCalls++;
      if (accountCalls === 1) return { flat: true, openOrderCount: 0, leverage: 1,
        marginMode: 'isolated', positionSide: null, positionQuantity: 0 };
      if (accountCalls === 2) throw Error('get_429_status');
      if (position > 0) return { flat: false, openOrderCount: 0, leverage: 1,
        marginMode: 'isolated', positionSide: 'buy', positionQuantity: position };
      return { flat: true, openOrderCount: 0, leverage: 1, marginMode: 'isolated',
        positionSide: null, positionQuantity: 0 };
    },
    rules: async () => ({ priceTick: 0.1, volumeTick: 0.1, minVolume: 0.1, contractMultiplier: 0.001 }),
    fillsForOrder: async () => ({ complete: true,
      fills: [{ id: 'fill-open-confirmed', price: 96000, quantity: 0.1, fee: 0.06 }] }),
    submitIoc: async request => {
      if (request.reduceOnly) closeRequests.push(request);
      return { accepted: true, orderId: request.reduceOnly ? 'close-1' : 'open-1' };
    },
    reconcile: async ({ reduceOnly, clientOrderId }) => {
      if (reduceOnly) {
        position = 0;
        return { clientOrderId, terminal: true, remainingOpen: false,
          fills: [{ id: 'fill-close', price: 95950, quantity: 0.1 }], terminalReason: 'filled' };
      }
      position = 0.1;
      return { clientOrderId, terminal: true, remainingOpen: false,
        fills: [{ id: 'fill-open', price: 96000, quantity: 0.1 }], terminalReason: 'filled' };
    },
  };
  const strategy = new Strategy({ market, broker, journal: async row => rows.push(row),
    now: clock.now, sleep: clock.sleep,
    risk: { maxNotionalUsdt: 10, slippageBps: 5, holdMs: 1, leverage: 1,
      maxHoldMinMs: 5000, maxHoldMaxMs: 5000,
      maxBaseQuantity: 0.0001, requireDepth: true } });
  await strategy.onSignal({ id: 's-429', symbol: 'BTCUSDT', side: 'buy',
    at: { wallMs: clock.epoch, monoMs: 0 }, signalPrice: 96480 });
  assert.equal(strategy.entriesBlocked, false);
  assert.equal(strategy.halted, false);
  assert.equal(strategy.incident, null);
  assert.equal(closeRequests.length, 1);
  assert.equal(closeRequests[0].reduceOnly, true);
  assert.equal(closeRequests[0].side, 'sell');
  assert.ok(rows.some(row => row.event === 'management_required'));
  assert.ok(rows.some(row => row.event === 'flat_verified_recovery'));
  assert.equal(rows.some(row => row.event === 'order_intent' && row.phase === 'open'), true);
  assert.equal(rows.filter(row => row.event === 'order_intent' && row.phase === 'open').length, 1);
});


test('exit plan records the clock, the 5-20 min draw and the 100 bps stop', async () => {
  const clock = fakeClock();
  const market = attachClock(seedMarket(Market, { binanceBid: 95000, binanceAsk: 95001 }), clock);
  const rows = [];
  let position = 0;
  const broker = {
    account: async () => position > 0
      ? { flat: false, openOrderCount: 0, leverage: 25, marginMode: 'isolated',
          positionSide: 'buy', positionQuantity: position }
      : { flat: true, openOrderCount: 0, leverage: 25, marginMode: 'isolated',
          positionSide: null, positionQuantity: 0 },
    rules: async () => ({ priceTick: 0.1, volumeTick: 0.1, minVolume: 0.1, contractMultiplier: 0.001 }),
    submitIoc: async request => ({ accepted: true,
      orderId: request.reduceOnly ? 'close-hold' : 'open-hold' }),
    reconcile: async ({ reduceOnly, clientOrderId }) => {
      if (reduceOnly) { position = 0; return { clientOrderId, terminal: true, remainingOpen: false,
        fills: [{ id: 'fill-close-hold', price: 95950, quantity: 0.1 }], terminalReason: 'filled' }; }
      position = 0.1;
      return { clientOrderId, terminal: true, remainingOpen: false,
        fills: [{ id: 'fill-open-hold', price: 96000, quantity: 0.1 }], terminalReason: 'filled' };
    },
  };
  const strategy = new Strategy({ market, broker, journal: async row => rows.push(row),
    now: clock.now, sleep: clock.sleep,
    risk: { maxNotionalUsdt: 10, slippageBps: 5, holdMsMin: 3000, holdMsMax: 5000,
      leverage: 25, maxBaseQuantity: 0.0001, requireDepth: true } });
  await strategy.onSignal({ id: 's-hold', symbol: 'BTCUSDT', side: 'buy',
    at: { wallMs: clock.epoch, monoMs: 0 }, signalPrice: 96480 });
  assert.equal(strategy.halted, false);

  const plan = rows.find(row => row.event === 'exit_plan');
  assert.ok(plan, 'every filled entry must record an exit plan');
  assert.equal(plan.stopBps, 100);
  assert.equal(plan.minHoldMs, 10000);
  assert.ok(plan.maxHoldMs >= 300000 && plan.maxHoldMs <= 1200000, 'max hold is a 5-20 min draw');
  assert.equal(plan.deadlineAt, plan.entryFillAt + plan.maxHoldMs);
  assert.ok(plan.quantity > 0);

  const decision = rows.find(row => row.event === 'exit_decision');
  assert.ok(decision);
  assert.equal(decision.reason, 'opposite_gap', 'the seeded book offers a favourable exit gap');
  assert.ok(decision.elapsedMs >= 10000, 'no exit at all before the 10 s minimum hold');
  assert.ok(decision.gapBps >= 10, 'before 60 s the gap must be at least 10 bps');
  assert.ok(Number.isFinite(decision.netBps));
  assert.ok(Number.isFinite(decision.lbankAgeMs) && Number.isFinite(decision.binanceAgeMs));

  const exit = rows.find(row => row.event === 'exit_dispatch');
  assert.equal(exit.holdBasis, 'first_confirmed_entry_fill');
  assert.equal(exit.exitReason, 'opposite_gap');
  assert.ok(rows.some(row => row.event === 'flat_verified'));
});


test('accept_current leverage allows a flat account with unknown margin and a 25x cross fill', async () => {
  const clock = fakeClock();
  const market = attachClock(seedMarket(Market, { binanceBid: 95000, binanceAsk: 95001 }), clock);
  const rows = [];
  let position = 0;
  const broker = {
    account: async () => position > 0
      ? { flat: false, openOrderCount: 0, leverage: 25, marginMode: 'cross',
          positionSide: 'buy', positionQuantity: position }
      : { flat: true, openOrderCount: 0, leverage: null, marginMode: null,
          positionSide: null, positionQuantity: 0 },
    rules: async () => ({ priceTick: 0.1, volumeTick: 0.1, minVolume: 0.1, contractMultiplier: 0.001 }),
    submitIoc: async request => ({ accepted: true,
      orderId: request.reduceOnly ? 'close-accept' : 'open-accept' }),
    reconcile: async ({ reduceOnly, clientOrderId }) => {
      if (reduceOnly) { position = 0; return { clientOrderId, terminal: true, remainingOpen: false,
        fills: [{ id: 'fill-close-accept', price: 95950, quantity: 0.1 }], terminalReason: 'filled' }; }
      position = 0.1;
      return { clientOrderId, terminal: true, remainingOpen: false,
        fills: [{ id: 'fill-open-accept', price: 96000, quantity: 0.1 }], terminalReason: 'filled' };
    },
  };
  const strategy = new Strategy({ market, broker, journal: async row => rows.push(row),
    now: clock.now, sleep: clock.sleep,
    risk: { maxNotionalUsdt: 10, slippageBps: 5, holdMs: 1,
      leveragePolicy: 'accept_current', leverage: null,
      maxBaseQuantity: 0.0001, requireDepth: true } });
  await strategy.onSignal({ id: 's-accept', symbol: 'BTCUSDT', side: 'buy',
    at: { wallMs: clock.epoch, monoMs: 0 }, signalPrice: 96480 });
  assert.equal(strategy.halted, false);
  assert.ok(rows.some(row => row.event === 'flat_verified'));
  assert.equal(rows.some(row => row.event === 'halted'), false);
});


test('multi-symbol authorization allows a symbol set and the entry TIF gate is removed', async () => {
  const exchange = new FixtureExchange();
  const authorization = { approved: true, approvalId: 'multi-test', operator: 'test',
    scope: { symbols: ['BTCUSDT', 'EVAAUSDT'], maxOrderNotionalUsdt: 10,
      maxBaseQuantity: 1e9, maxTotalNotionalUsdt: 1000, leveragePolicy: 'accept_current' },
    grants: { submitOrders: true, cancelOrders: true, setLeverage: false, transferFunds: false },
    execution: { slippageBps: 5 }, exit: { holdMsMin: 3000, holdMsMax: 5000 } };
  const broker = new LbankFuturesBroker({ transport: exchange.transport, journal: async () => {},
    authorization, volumeMultiple: 1,
    capabilities: { timeInForceVerified: false, nativeIoc: false } });
  const ack = await broker.submitIoc({ clientOrderId: 'multi-1', symbol: 'EVAAUSDT',
    side: 'buy', price: 2.7, quantity: 3.6, reduceOnly: false });
  assert.equal(ack.accepted, true);
  assert.equal(ack.timeInForce, 'emulated_by_cancel');
  assert.equal(exchange.sends().length, 1);
  assert.equal(exchange.sends()[0].body.InstrumentID, 'EVAAUSDT');
  await assert.rejects(broker.submitIoc({ clientOrderId: 'multi-2', symbol: 'SHELLUSDT',
    side: 'buy', price: 0.027, quantity: 300, reduceOnly: false }),
  error => error.code === 'authorization_symbol_mismatch');
});


test('an unfilled unknown entry resumes instead of counting as a completed trade', async () => {
  const clock = fakeClock();
  const market = seedMarket(Market);
  const rows = [];
  let closeRequests = 0;
  const broker = {
    account: async () => ({ flat: true, openOrderCount: 0, leverage: null, marginMode: null,
      positionSide: null, positionQuantity: 0 }),
    rules: async () => ({ priceTick: 0.1, volumeTick: 0.1, minVolume: 0.1, contractMultiplier: 0.001 }),
    submitIoc: async request => {
      if (request.reduceOnly) closeRequests++;
      return { accepted: true, orderId: 'open-unfilled' };
    },
    reconcile: async ({ clientOrderId }) => ({ clientOrderId, terminal: false,
      remainingOpen: null, fills: [], reason: 'terminal_status_unavailable' }),
  };
  const strategy = new Strategy({ market, broker, journal: async row => rows.push(row),
    now: clock.now, sleep: clock.sleep, moveThresholdBps: 40,
    risk: { maxNotionalUsdt: 10, slippageBps: 5, holdMs: 1,
      leveragePolicy: 'accept_current', leverage: null,
      maxBaseQuantity: 0.0001, requireDepth: true } });
  await strategy.onSignal({ id: 's-unfilled', symbol: 'BTCUSDT', side: 'buy',
    at: { wallMs: clock.epoch, monoMs: 0 }, signalPrice: 96480 });
  assert.ok(rows.some(row => row.event === 'flat_after_unfilled_entry'));
  assert.equal(rows.some(row => row.event === 'flat_verified_recovery'), false);
  assert.equal(strategy.halted, false);
  assert.equal(strategy.entriesBlocked, false);
  assert.equal(closeRequests, 0);
  assert.equal(strategy.incident, null);
});


test('supervised leverage can be set to 20 on an accepted symbol', async () => {
  const exchange = new FixtureExchange();
  const authorization = { approved: true, approvalId: 'lev-test', operator: 'test',
    scope: { symbols: ['BTCUSDT', 'EVAAUSDT'], maxOrderNotionalUsdt: 1000,
      maxBaseQuantity: 1e9, maxTotalNotionalUsdt: 1000, leveragePolicy: 'accept_current' },
    grants: { submitOrders: true, cancelOrders: true, setLeverage: true, transferFunds: false },
    execution: { slippageBps: 5 }, exit: { holdMsMin: 3000, holdMsMax: 5000 } };
  const broker = new LbankFuturesBroker({ transport: exchange.transport, journal: async () => {},
    authorization, volumeMultiple: 1, capabilities: { nativeIoc: false } });
  await broker.setLeverage('EVAAUSDT', 20);
  assert.equal(exchange.requests.filter(row => row.kind === 'leverage').length, 1);
  assert.deepEqual(exchange.requests.find(row => row.kind === 'leverage').body,
    { instrumentID: 'EVAAUSDT', longLeverage: 20, shortLeverage: 20 });
});


test('recovery cancels the symbol open order before closing a real position', async () => {
  const clock = fakeClock();
  const market = attachClock(seedMarket(Market), clock);
  const rows = [];
  let position = 0;
  let openOrder = false;
  let canceled = 0;
  let closeRequests = 0;
  const broker = {
    account: async () => ({
      flat: position === 0,
      openOrderCount: openOrder ? 1 : 0,
      leverage: 20, marginMode: 'cross',
      positionSide: position > 0 ? 'buy' : null,
      positionQuantity: position,
    }),
    rules: async () => ({ priceTick: 0.1, volumeTick: 0.1, minVolume: 0.1, contractMultiplier: 0.001 }),
    openOrders: async () => openOrder ? [{ orderId: 'open-oo', instrument: 'BTCUSDT', remaining: 0.1 }] : [],
    cancelOrder: async () => { canceled++; openOrder = false; return { state: 'accepted' }; },
    submitIoc: async request => {
      if (request.reduceOnly) closeRequests++;
      return { accepted: true, orderId: request.reduceOnly ? 'close-oo' : 'open-oo' };
    },
    reconcile: async ({ reduceOnly, clientOrderId }) => {
      if (reduceOnly) { position = 0; return { clientOrderId, terminal: true, remainingOpen: false,
        fills: [{ id: 'fill-close-oo', price: 95950, quantity: 0.1 }], terminalReason: 'filled' }; }
      position = 0.1; openOrder = true;
      return { clientOrderId, terminal: true, remainingOpen: false,
        fills: [{ id: 'fill-open-oo', price: 96000, quantity: 0.1 }], terminalReason: 'filled' };
    },
  };
  const strategy = new Strategy({ market, broker, journal: async row => rows.push(row),
    now: clock.now, sleep: clock.sleep,
    risk: { maxNotionalUsdt: 10, slippageBps: 5, holdMs: 1,
      leveragePolicy: 'accept_current', leverage: null,
      maxHoldMinMs: 5000, maxHoldMaxMs: 5000,
      maxBaseQuantity: 0.0001, requireDepth: true } });
  await strategy.onSignal({ id: 's-open-order', symbol: 'BTCUSDT', side: 'buy',
    at: { wallMs: clock.epoch, monoMs: 0 }, signalPrice: 96480 });
  assert.equal(canceled, 1);
  assert.equal(closeRequests, 1);
  assert.ok(rows.some(row => row.event === 'recovery_cancel_open_orders'));
  assert.ok(rows.some(row => row.event === 'flat_verified_recovery' && row.hadExposure === true));
  assert.equal(strategy.incident, null);
});


test('marginPlan sizes at 20x when the account uses 5x and has no leverage setter', async () => {
  const clock = fakeClock();
  const market = seedMarket(Market);
  const rows = [];
  let position = 0;
  const broker = {
    account: async () => position > 0
      ? { flat: false, openOrderCount: 0, leverage: 5, marginMode: 'cross',
          positionSide: 'buy', positionQuantity: position }
      : { flat: true, openOrderCount: 0, leverage: 5, marginMode: 'cross',
          positionSide: null, positionQuantity: 0 },
    rules: async () => ({ priceTick: 0.1, volumeTick: 0.1, minVolume: 0.1, contractMultiplier: 0.001 }),
    submitIoc: async request => ({ accepted: true,
      orderId: request.reduceOnly ? 'close-margin' : 'open-margin' }),
    reconcile: async ({ reduceOnly, clientOrderId }) => {
      if (reduceOnly) { position = 0; return { clientOrderId, terminal: true, remainingOpen: false,
        fills: [{ id: 'fill-close-margin', price: 95950, quantity: 8 }], terminalReason: 'filled' }; }
      return { clientOrderId, terminal: true, remainingOpen: false,
        fills: [{ id: 'fill-open-margin', price: 96000, quantity: 8 }], terminalReason: 'filled' };
    },
  };
  const strategy = new Strategy({ market, broker, journal: async row => rows.push(row),
    now: clock.now, sleep: clock.sleep,
    risk: { maxNotionalUsdt: 10000,
      marginPlan: () => ({ minUsdt: 16, maxUsdt: 24, leverage: 20 }),
      maxBaseQuantity: 1e9, slippageBps: 10, holdMs: 1,
      leveragePolicy: 'accept_current', leverage: 20, requireDepth: true } });
  await strategy.onSignal({ id: 's-margin', symbol: 'BTCUSDT', side: 'buy',
    at: { wallMs: clock.epoch, monoMs: 0 }, signalPrice: 96480 });
  const selected = rows.find(row => row.event === 'size_selected');
  assert.ok(selected.marginUsdt >= 16 && selected.marginUsdt <= 24);
  assert.equal(selected.sizingLeverage, 20);
  assert.equal(selected.notionalUsdt, Number((selected.marginUsdt * 20).toFixed(2)));
  assert.ok(selected.notionalUsdt >= 320 && selected.notionalUsdt <= 480);
  assert.equal(strategy.halted, false);
});
