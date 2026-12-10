import assert from 'node:assert/strict';
import test from 'node:test';
import { MinuteVolatility } from './minute-volatility.mjs';
import { decideExit } from '../strategy.mjs';

const minute = 60_000;

test('uses ten completed minute ranges and excludes the current minute', () => {
  const tracker = new MinuteVolatility(), symbol = 'BLESSUSDT';
  for (let i = 1; i <= 10; i++) {
    tracker.observe(symbol, 100, i * minute);
    tracker.observe(symbol, 103.55, i * minute + 400);
  }
  tracker.observe(symbol, 200, 11 * minute);
  const plan = tracker.plan(symbol, 11 * minute + 1);
  assert.equal(plan.volatilityMinutes, 10);
  assert.ok(Math.abs(plan.averageRangeBps - 355) < 1e-8);
  assert.equal(plan.stopBps, 360);
  assert.equal(tracker.plan('BTCUSDT', 11 * minute).stopBps, 100);
});

test('historical seed handles the floor, cap, and missing minutes', () => {
  const tracker = new MinuteVolatility();
  const candles = high => Array.from({ length: 10 }, (_, i) => [(i + 1) * minute, 100, high, 100]);
  tracker.seed('quiet', candles(100.4), 11 * minute);
  tracker.seed('fast', candles(110), 11 * minute);
  assert.equal(tracker.plan('quiet', 11 * minute).stopBps, 100);
  assert.equal(tracker.plan('fast', 11 * minute).stopBps, 400);
  assert.equal(tracker.plan('fast', 12 * minute).volatilityMinutes, 9);
  assert.equal(tracker.plan('fast', 12 * minute).averageRangeBps, null);
});

test('a wider stop changes both the real cutoff and the monitoring threshold', () => {
  const input = { side: 'buy', entryPrice: 100, quantity: 1, feeRate: 0, entryFees: 0,
    elapsedMs: 10, maxHoldMs: 60000, stopBps: 360 };
  assert.equal(decideExit({ ...input, exitPrice: 98.87 }), null);
  assert.equal(decideExit({ ...input, exitPrice: 98 }).reason, 'watch_180bps');
  assert.equal(decideExit({ ...input, exitPrice: 96.3 }).reason, 'stop_loss_360bps');
});
