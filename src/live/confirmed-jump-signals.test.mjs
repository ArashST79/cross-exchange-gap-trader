import assert from 'node:assert/strict';
import test from 'node:test';
import { ConfirmedJumpSignals } from './confirmed-jump-signals.mjs';

const symbol = 'PIPPINUSDT';
const clock = ms => ({ wallMs: ms, monoMs: ms });
const push = (signals, id, ms, price) =>
  signals.observe(symbol, { id, exchangeMs: ms, at: clock(ms), price });

test('two distinct Binance timestamps confirm a jump without a timed hold', () => {
  const signals = new ConfirmedJumpSignals();
  push(signals, 1, 1000, 100);
  push(signals, 2, 1100, 101);
  push(signals, 3, 1100, 101.1);
  assert.equal(signals.take(symbol, clock(1100), () => true), null);
  push(signals, 4, 1101, 100.9);
  assert.equal(signals.take(symbol, clock(1101), () => false), null);
  const signal = signals.take(symbol, clock(1101), side => side === 'buy');
  assert.equal(signal.confirmationCount, 2);
  assert.equal(signal.confirmationSpanMs, 1);
  assert.equal(signal.baseline, 100);
  assert.equal(signal.triggerMode, 'confirmed_binance_jump');
  assert.equal(signals.take(symbol, clock(1102), () => true), null);
  assert.equal(signals.canDispatch(signal, clock(1102)), true);
  push(signals, 5, 1130, 100.1);
  assert.equal(signals.canDispatch(signal, clock(1130)), false);
});

test('immediate mode emits on the first qualifying trade with no second observation', () => {
  const signals = new ConfirmedJumpSignals({ confirmations: 1 });
  push(signals, 1, 1000, 100);
  push(signals, 2, 1040, 100.5);
  assert.equal(signals.take(symbol, clock(1040), () => true), null);
  push(signals, 3, 1050, 100.9);
  const signal = signals.take(symbol, clock(1050), side => side === 'buy');
  assert.equal(signal.confirmationCount, 1);
  assert.equal(signal.confirmationSpanMs, 0);
  assert.equal(signals.canDispatch(signal, clock(1051)), true);
  assert.equal(signals.take(symbol, clock(1051), () => true), null);
});

test('a retrace resets confirmations and a confirmed candidate expires', () => {
  const signals = new ConfirmedJumpSignals();
  push(signals, 1, 1000, 100);
  push(signals, 2, 1100, 99);
  push(signals, 3, 1110, 100);
  push(signals, 4, 1120, 99);
  assert.equal(signals.take(symbol, clock(1120), () => true), null);
  push(signals, 5, 1130, 99);
  assert.equal(signals.take(symbol, clock(1301), () => true), null);
  assert.equal(signals.take(symbol, clock(1140), side => side === 'sell').side, 'sell');
});

test('changing the threshold invalidates old confirmations and applies to new trades', () => {
  const signals = new ConfirmedJumpSignals();
  push(signals, 1, 1000, 100);
  push(signals, 2, 1010, 101);
  push(signals, 3, 1011, 101);
  const old = signals.take(symbol, clock(1011), () => true);
  signals.setThreshold(120.5);
  assert.equal(signals.canDispatch(old, clock(1012)), false);
  push(signals, 4, 1012, 100);
  push(signals, 5, 1013, 101);
  push(signals, 6, 1014, 101);
  assert.equal(signals.take(symbol, clock(1014), () => true), null);
  push(signals, 7, 1015, 101.3);
  push(signals, 8, 1016, 101.3);
  assert.equal(signals.take(symbol, clock(1016), () => true).thresholdBps, 120.5);
});
