import test from 'node:test';
import assert from 'node:assert/strict';
import { Strategy } from '../strategy.mjs';
import { LbankFuturesBroker } from './lbank-broker.mjs';
import { journalModel } from '../dashboard/journal-model.mjs';

const flat = { flat: true, accountPositionCount: 0, openOrderCount: 0, positionQuantity: 0 };
const entry = { signal: { id: 'X', symbol: 'XUSDT' }, quantity: 10 };

function setup() {
  let time = 1000;
  const rows = [];
  const broker = { account: async () => { throw Error('unavailable'); } };
  const strategy = new Strategy({ broker, journal: async row => rows.push(row),
    now: () => ({ wallMs: time, monoMs: time }), sleep: async () => {},
    risk: { holdMs: 1000, slippageBps: 1, leverage: 1, maxNotionalUsdt: 10 } });
  const tick = async (guard = () => true) => {
    time += 5000;
    await strategy.recheckFlatConfirmation(guard);
  };
  const dashboard = () => journalModel([['live-multi-orders-test.jsonl', { rows }]]).sessions[0].entryGate;
  return { rows, broker, strategy, tick, dashboard };
}

test('a failed account read blocks entries and the dashboard until two consecutive complete flat checks', async () => {
  const { strategy, broker, tick, rows, dashboard } = setup();
  await strategy.manageExposure(entry, 'status_unavailable');
  assert.equal(strategy.entriesBlocked, true);
  assert.equal(dashboard().retryable, true);
  for (const [account, result] of [
    [null, 'unavailable'], [flat, 'first_flat'], [{ flat: true, openOrderCount: 0 }, 'unavailable'],
    [{ ...flat, flat: false, accountPositionCount: 1 }, 'exposure_present'],
    [{ ...flat, openOrderCount: 1 }, 'exposure_present'], [flat, 'first_flat'],
  ]) {
    broker.account = async () => { if (!account) throw Error('timeout'); return account; };
    await tick();
    assert.equal(dashboard().result, result);
    assert.equal(strategy.halted, true);
  }
  await strategy.recheckFlatConfirmation(() => true);
  assert.equal(strategy.entriesBlocked, true);
  await tick();
  await tick();
  assert.equal(strategy.entriesBlocked, false);
  assert.equal(strategy.hasFreshExposure(), true);
  assert.equal(dashboard().blocked, false);
  assert.equal(rows.filter(r => r.event === 'flat_check_cleared').length, 1);
  assert.equal(rows.some(r => r.event === 'flat_verified_recovery'), false);
});

test('a verified position gets one recovery close and cooldown, with fresh evidence after a feed reset', async () => {
  const { strategy, broker, tick, rows } = setup();
  const held = { flat: false, accountPositionCount: 1, positionSide: 'buy', positionQuantity: 10, openOrderCount: 0 };
  let reads = 0;
  broker.account = async () => { if (++reads === 1) return held; throw Error('account_unavailable'); };
  strategy.runExitPolicy = async () => ({ reason: 'maximum_hold', flatAccount: held });
  await strategy.manageExposure({ ...entry, side: 'buy', exitSide: 'sell', rules: {}, exitPlan: {} }, 'unknown_close');
  assert.equal(strategy.incident.reason, 'recovery_close_unverified');
  assert.equal(strategy.entryGate().retryable, true);
  broker.account = async () => flat;
  await tick();
  strategy.markExposureUnknown('feed_disconnected');
  await tick();
  assert.equal(strategy.entriesBlocked, true);
  await tick();
  await tick();
  assert.equal(rows.filter(r => r.event === 'flat_verified_recovery').length, 1);
  assert.ok(strategy.pairCooldownUntil.get('XUSDT') > strategy.now().wallMs);
});

test('a pending read cannot clear an operator hold, resume during drain, or overlap another read', async () => {
  for (const action of ['operator_hold', 'drain']) {
    const { strategy, broker, tick, rows } = setup();
    await strategy.manageExposure(entry, 'unknown');
    broker.account = async () => flat;
    await tick();
    let resolveRead, reads = 0, running = true;
    broker.account = () => { reads++; return new Promise(resolve => { resolveRead = resolve; }); };
    const pending = tick(() => running);
    await tick();
    if (action === 'operator_hold') strategy.blockNewEntries('operator_stop');
    else running = false;
    resolveRead(flat);
    await pending;
    assert.equal(reads, 1);
    assert.equal(strategy.entriesBlocked, true);
    assert.equal(rows.some(r => r.event === 'flat_check_cleared'), false);
  }
});

test('account proof counts every symbol and treats malformed or tiny quantities conservatively', async () => {
  let positions = [], orders = [];
  const broker = new LbankFuturesBroker({ volumeMultiple: 1, journal: async () => {},
    transport: { request: async ({ path }) => ({ code: 200, data: path.includes('Position') ? positions : orders }) } });
  for (const quantity of [null, '', ' ', false, 'bad']) {
    positions = [{ InstrumentID: 'OTHER', Position: quantity }];
    await assert.rejects(broker.account('XUSDT'), /position_quantity_unverified/);
  }
  positions = [{ InstrumentID: 'OTHER', Position: '0.0000000000001' }];
  assert.equal((await broker.account('XUSDT')).flat, false);
  positions = [];
  for (const remaining of [null, '', ' ', false, 'bad', -2, 1e-14]) {
    orders = [{ InstrumentID: 'OTHER', VolumeRemain: remaining }];
    assert.equal((await broker.account('XUSDT')).openOrderCount, 1);
  }
  orders = [];
  const account = await broker.account('XUSDT');
  assert.equal(account.flat, true);
  assert.equal(account.accountPositionCount, 0);
  assert.equal(account.openOrderCount, 0);
});
