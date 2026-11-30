import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Market, Strategy } from '../strategy.mjs';
import { fakeClock, seedMarket } from './fixtures.mjs';
import { openVenueRestrictionGuard } from './venue-restrictions.mjs';

const flat = { flat: true, openOrderCount: 0, positionQuantity: 0 };
async function setup(t, { restricted = true, journalHook } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'strategy-permission-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'restriction.json'), clock = fakeClock(), rows = [], sent = [];
  let guard = await openVenueRestrictionGuard({ path, accountKey: 'anonymous-account', now: () => clock.now().wallMs });
  if (restricted) {
    await guard.observe({ status: 200, code: 19, message: 'Trading banned by risk control' });
    guard = await openVenueRestrictionGuard({ path, accountKey: 'anonymous-account', now: () => clock.now().wallMs });
  }
  const broker = {
    timeInForce: 'IOC',
    account: async () => flat,
    submitIoc: async request => { sent.push(request); return { accepted: true, orderId: 'order-1' }; },
    reconcile: async request => ({ clientOrderId: request.clientOrderId, terminal: true,
      remainingOpen: false, fills: [], noExposure: true }),
  };
  const strategy = new Strategy({ market: seedMarket(Market), broker, entryGuard: guard,
    journal: async row => { rows.push(row); await journalHook?.(row, guard); }, now: clock.now, sleep: clock.sleep,
    risk: { maxNotionalUsdt: 10, maxBaseQuantity: 1, slippageBps: 5, holdMs: 3000, leverage: 1 } });
  strategy.markExposureReady('test');
  const signal = { id: 'test-signal', symbol: 'BTCUSDT', side: 'buy', at: clock.now(), moveBps: 150 };
  return { strategy, guard, sent, rows, signal, clock };
}

test('persisted permission block prevents gap and random entries even after flat-account recovery', async t => {
  const { strategy, guard, sent, rows, signal } = await setup(t);
  strategy.entriesBlocked = true;
  strategy.halted = true;
  await strategy.manageExposure({ signal, side: 'buy', quantity: 0.1,
    rules: { contractMultiplier: 1 }, exitSide: 'sell' }, 'venue_rejected');
  assert.equal(strategy.entriesBlocked, false, 'exposure state can recover independently');
  assert.equal(guard.canEnter(), false);
  await strategy.onSignal(signal);
  assert.equal((await strategy.randomEntry({ symbol: 'BTCUSDT' })).skipped, 'venue_account_restricted');
  await assert.rejects(strategy.order(signal, 'open', { side: 'buy', price: 96000,
    quantity: 0.1, contractMultiplier: 1, reduceOnly: false, orderKind: 'ioc' }),
  error => error.entryNotSent === true && error.definitive === true);
  assert.equal(sent.length, 0);
  assert.ok(rows.some(row => row.event === 'signal' && row.disposition === 'venue_account_restricted'));
});

test('entry permission restriction does not block a protective reduce-only close', async t => {
  const { strategy, sent, signal } = await setup(t);
  const outcome = await strategy.order(signal, 'close_stop', { side: 'sell', price: 95950,
    quantity: 0.1, contractMultiplier: 1, reduceOnly: true, orderKind: 'market', stopLoss: true });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].reduceOnly, true);
  assert.equal(outcome.noExposure, true);
});

test('permission lost during order preparation is checked again before submission', async t => {
  const { strategy, sent, signal } = await setup(t, { restricted: false,
    journalHook: async (row, guard) => {
      if (row.event === 'order_intent') await guard.observe({ status: 403, message: 'Forbidden' });
    } });
  await assert.rejects(strategy.order(signal, 'open', { side: 'buy', price: 96000,
    quantity: 0.1, contractMultiplier: 1, reduceOnly: false, orderKind: 'ioc' }),
  error => error.entryNotSent === true && error.message === 'venue_access_denied');
  assert.equal(sent.length, 0);
});

test('an unavailable configured entry guard fails closed without blocking close orders', async t => {
  const { strategy, sent, signal } = await setup(t, { restricted: false });
  strategy.entryGuard = { canEnter() { throw Error('storage unavailable'); } };
  await assert.rejects(strategy.order(signal, 'open', { reduceOnly: false }), /venue_entry_guard_unavailable/);
  await strategy.order(signal, 'close_stop', { side: 'sell', price: 95950,
    quantity: 0.1, contractMultiplier: 1, reduceOnly: true, orderKind: 'market', stopLoss: true });
  assert.equal(sent.length, 1);
});
