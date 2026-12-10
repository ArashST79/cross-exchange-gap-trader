import test from 'node:test';
import assert from 'node:assert/strict';
import { drawLbankExitPolicy } from './lbank-exit-policy.mjs';
import { decideExit, Strategy } from '../strategy.mjs';

const minute = 60_000;
function decision(mode, elapsedMs, gapBps, overrides = {}) {
  const plan = drawLbankExitPolicy(mode, () => 0.5);
  const side = overrides.side ?? 'buy';
  return decideExit({ ...plan, side, entryPrice: 100, quantity: 1, entryFees: 0,
    feeRate: 0, exitPrice: 100, elapsedMs,
    lbankBid: 100 * (1 + gapBps / 10000), lbankAsk: 100 * (1 - gapBps / 10000),
    binanceBid: 100, binanceAsk: 100, ...overrides });
}

test('both sides obey every fast and standard tier boundary', () => {
  for (const side of ['buy', 'sell']) {
    for (const [mode, times] of [['fast', [1, 3, 5]], ['standard', [3, 5, 10]]]) {
      assert.equal(decision(mode, times[0] * minute - 1, 500, { side }), null);
      for (const [i, threshold] of [60, 30, 15].entries()) {
        const time = times[i] * minute;
        assert.equal(decision(mode, time, threshold - 0.01, { side }), null);
        assert.equal(decision(mode, time, threshold + 0.01, { side }).reason, 'opposite_gap');
        if (i) assert.equal(decision(mode, time - 1, threshold + 0.01, { side }), null);
      }
    }
  }
});

test('stop wins before the gap gate, over gaps and at the deadline; watch cannot block exits', () => {
  for (const mode of ['fast', 'standard']) {
    const deadline = drawLbankExitPolicy(mode, () => 0.5).maxHoldMs;
    for (const elapsedMs of [0, minute / 2, 10 * minute, deadline]) {
      assert.equal(decision(mode, elapsedMs, 100, { exitPrice: 98 }).reason, 'stop_loss_100bps');
      assert.equal(decision(mode, elapsedMs, 100, { side: 'sell', exitPrice: 102 }).reason, 'stop_loss_100bps');
    }
    assert.equal(decision(mode, 10 * minute, 20, { exitPrice: 99.4 }).reason, 'opposite_gap');
    assert.equal(decision(mode, deadline - 1, 0), null);
    assert.equal(decision(mode, deadline, 0, { exitPrice: 99.4 }).reason, 'maximum_hold');
  }
});

test('uniform deadline endpoints and midpoint, plus the 50/50 mode boundary', () => {
  for (const [mode, min, max] of [['fast', 10, 30], ['standard', 30, 60]]) {
    for (const u of [0, 0.5, 1]) {
      assert.equal(drawLbankExitPolicy(mode, () => u).maxHoldMs, (min + u * (max - min)) * minute);
    }
  }
  assert.equal(drawLbankExitPolicy('random', () => 0.499).gapMode, 'fast');
  assert.equal(drawLbankExitPolicy('random', () => 0.5).gapMode, 'standard');
  const strategy = new Strategy({ market: {}, journal: async () => {},
    risk: { lbankStagedExits: true, exitGapMode: 'late' } });
  assert.equal(strategy.drawPositionPolicy().gapMode, 'fast');
});

test('live exit loop retains the plan and gives stop priority at its deadline', async () => {
  for (const [exitPrice, expected] of [[98, 'stop_loss_100bps'], [100, 'maximum_hold']]) {
    const plan = { ...drawLbankExitPolicy('fast', () => 0), clockStart: 0,
      entryPrice: 100, quantity: 1, entryFees: 0, feeRate: 0, stopBps: 100 };
    const original = JSON.stringify(plan);
    const context = {
      risk: {}, now: () => ({ wallMs: plan.maxHoldMs }), journal: async () => {},
      market: { snapshot: () => ({ lbankUsable: true,
        lbank: { bid: exitPrice, ask: exitPrice + 0.01, executablePrice: exitPrice } }) },
      blendedExitPrice: () => exitPrice,
      sleep: () => assert.fail('deadline or stop was suppressed'),
    };
    const result = await Strategy.prototype.runExitPolicy.call(context,
      { exitPlan: plan, side: 'buy', signal: { symbol: 'TEST' } });
    assert.equal(result.reason, expected);
    assert.equal(JSON.stringify(plan), original);
  }
});
