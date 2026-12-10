import test from 'node:test';
import assert from 'node:assert/strict';
import { createLeveragePlanner, leveragePlan } from './leverage-planner.mjs';

const power = { symbol: 'power_usdt', minQty: 1, contractSize: 100, minNotional: 5,
  maxNotional: 55968, defaultLeverage: 20 };
const other = { ...power, symbol: 'other_usdt' };
const tiers = [[25, 3000], [20, 5000], [15, 10000], [10, 20000], [5, 100000]]
  .map(([maxLeverage, maxNotional]) => ({ minLeverage: 1, maxLeverage, maxNotional }));

test('select the maximum trade value, lowering leverage as balances grow', () => {
  for (const [balance, leverage, capacity] of [[100,25,2250], [200,20,3600], [500,15,6750],
    [160,20,2880], [1000,15,9000], [2500,10,18000]]) {
    assert.deepEqual(leveragePlan(power, tiers.toReversed(), balance), { leverage, capacity });
  }
  assert.deepEqual(leveragePlan({ ...power, maxNotional: 2000 }, tiers, 500), { leverage: 25, capacity: 1800 });
  assert.equal(leveragePlan(power, [], 500), null);
  assert.equal(leveragePlan(power, tiers, 0), null);
  assert.equal(leveragePlan({ ...power, openSwitch: false }, tiers, 500), null);
});

function fixture(t, adjustLeverage, mode = 2) {
  let at = 1000;
  const planner = createLeveragePlanner({ adjustLeverage },
    new Map([power, other].map(m => [m.symbol, m])), () => at);
  const account = (availableMargin, settings = [], accountUid = '123') => ({
    positions: 0, openOrders: 0, availableMargin,
    leverageSnapshot: { at, accountUid, mode, availableMargin, settings },
  });
  planner.updateBrackets([[power.symbol, tiers], [other.symbol, tiers]]);
  planner.updateAccount(account(100));
  t.after(() => planner.stop());
  return { planner, account, advance: ms => { at += ms; } };
}

test('pending upgrades use the verified current size and never hold up another pair', async t => {
  let requests = 0, release;
  const { planner, account } = fixture(t, async change => {
    requests++;
    assert.equal(change.positionSide, 'BOTH');
    assert.equal(change.leverage, 25);
    return new Promise(resolve => { release = resolve; });
  });
  await planner.tick();
  assert.equal(requests, 0, 'paper mode cannot change leverage');
  planner.start(account(100), () => true, assert.fail);
  const previous = planner.size(power, 'buy', 0.1);
  assert.equal(previous.targetLeverage, 25);
  assert.equal(previous.leverage, 20);
  assert.equal(previous.size.quantity, 180);
  const running = planner.tick();
  assert.equal(planner.tick(), running);
  assert.equal(planner.size(power, 'sell', 0.1), null);
  assert.equal(planner.size(other, 'sell', 0.1).size.quantity, 180);
  release('verified');
  await running;
  assert.equal(requests, 1);
  assert.equal(planner.size(power, 'sell', 0.1).size.quantity, 225);
  assert.equal(planner.valid({ ...previous, symbol: power.symbol, side: 'buy' }), false);
  await planner.stop();
  await planner.tick();
  assert.equal(requests, 1);
});

test('queued leverage changes size at the current buffered cap and recheck it before dispatch', async t => {
  const changes = [];
  const { planner, account } = fixture(t, async change => { changes.push(change); return 'verified'; });
  planner.start(account(160, [{ symbol: power.symbol, positionSide: 'BOTH', leverage: 25 }]), () => true, assert.fail);
  const entry = { ...planner.size(power, 'buy', 0.1), symbol: power.symbol, side: 'buy' };
  assert.equal(entry.leverage, 25);
  assert.equal(entry.targetLeverage, 20);
  assert.equal(entry.size.notional, 2700);
  assert.equal(entry.size.estimatedMargin, 108);
  assert.equal(planner.valid(entry), true);
  assert.equal(changes.length, 0);
  planner.updateBrackets([[power.symbol, [{ ...tiers[0], maxNotional: 2900 }, ...tiers.slice(1)]]]);
  assert.equal(planner.valid(entry), false);
  await planner.tick();
  assert.equal(changes[0].leverage, 20);
  assert.equal(planner.size(power, 'buy', 0.1).size.notional, 2880);
});

test('queue skips capacity ties and prioritizes recently signalled pairs over larger gains', async t => {
  const changes = [];
  const { planner, account } = fixture(t, async change => { changes.push(change); return 'verified'; });
  const settings = [{ symbol: other.symbol, positionSide: 'BOTH', leverage: 5 }];
  planner.start(account(100, settings), () => true, assert.fail);
  planner.size(power, 'sell', 0.1);
  await planner.tick();
  assert.equal(changes[0].symbol, power.symbol);
  await planner.tick();
  assert.equal(changes[1].symbol, other.symbol);
  planner.updateAccount(account(100));
  planner.updateBrackets([power, other].map(m => [m.symbol, [
    { minLeverage: 1, maxLeverage: 25, maxNotional: 1500 },
  ]]));
  await planner.tick();
  assert.equal(changes.length, 2);
  assert.equal(planner.state.ready, 2);
});

test('without signals the largest capacity gain comes first, including decreases in leverage', async t => {
  const changes = [];
  const { planner, account } = fixture(t, async change => { changes.push(change); return 'verified'; });
  planner.start(account(500, [{ symbol: other.symbol, positionSide: 'BOTH', leverage: 25 }]), () => true, assert.fail);
  await planner.tick();
  assert.equal(changes[0].symbol, other.symbol);
  assert.equal(changes[0].leverage, 15);
});

test('account settings override initial leverage and a stale or switched account cannot enter', async t => {
  const { planner, account, advance } = fixture(t, assert.fail);
  const current = account(500, [{ symbol: power.symbol, positionSide: 'LONG', leverage: 10 }]);
  let blocked;
  planner.start(current, () => false, reason => { blocked = reason; });
  await planner.tick();
  const size = planner.size(power, 'buy', 0.1);
  assert.equal(size.leverage, 10);
  assert.equal(size.targetLeverage, 15);
  assert.equal(size.size.quantity, 450);
  assert.equal(planner.size(power, 'sell', 0.1).size.quantity, 450);
  advance(16000);
  assert.equal(planner.size(power, 'sell', 0.1), null);
  planner.updateAccount(account(100));
  assert.equal(planner.size(power, 'buy', 0.1).targetLeverage, 25);
  advance(91000);
  planner.updateAccount(account(100));
  assert.equal(planner.size(power, 'buy', 0.1), null);
  planner.updateBrackets([[power.symbol, tiers]]);
  planner.updateAccount(account(500, [], '456'));
  assert.equal(blocked, 'account_changed');
  assert.equal(planner.size(power, 'buy', 0.1), null);
  planner.updateAccount(account(100));
  assert.equal(planner.size(power, 'buy', 0.1), null);
});

test('an ambiguous adjustment invalidates the previous value until refreshed', async t => {
  const { planner, account } = fixture(t, async () => 'unverified');
  planner.start(account(100), () => true, assert.fail);
  await planner.tick();
  assert.equal(planner.size(power, 'buy', 0.1), null);
  planner.updateAccount(account(100));
  assert.equal(planner.size(power, 'buy', 0.1).leverage, 20);
});

test('do not adjust while busy, at the optimum or after an exchange restriction', async t => {
  let idle = false, blocked, calls = 0;
  const { planner, account } = fixture(t, async () => { calls++; return 'venue_risk_control'; });
  planner.start(account(100), () => idle, reason => { blocked = reason; });
  await planner.tick();
  idle = true;
  planner.updateAccount(account(200));
  await planner.tick();
  assert.equal(calls, 0);
  planner.updateAccount(account(100));
  await planner.tick();
  await planner.tick();
  assert.equal(planner.size(power, 'buy', 0.1), null);
  assert.equal(calls, 1);
  assert.equal(blocked, 'venue_risk_control');
});
