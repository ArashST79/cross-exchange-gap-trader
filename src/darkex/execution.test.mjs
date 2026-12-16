import test from 'node:test';
import assert from 'node:assert/strict';
import { executeSignal, sizeOrder } from './execution.mjs';

const rule = { step: .001, min: .001, max: 100, minNotional: 5 };
const plan = { ok: true, price: 1400, touch: 1400, reference: 1410, gapBps: 71 };
const symbol = 'ETHUSDT';
const empty = { positions: [], openOrders: [], step: .001, leverage: 20, defaultLeverage: 20, available: .32, tierLimit: 100000 };

test('uses only fixed 20x with the margin policy and venue limits', () => {
  assert.equal(sizeOrder(rule, 1400, 20, 20, 100000), .257);
  assert.equal(sizeOrder(rule, 1400, 20, 1, 100000), null);
  assert.equal(sizeOrder(rule, 1400, 20, 20, 100), .064);
  assert.equal(sizeOrder(rule, 1400, .1, 20, 100000), null);
  assert.equal(sizeOrder(rule, 1400, 20, 20, undefined), null);
});

for (const side of ['buy', 'sell']) {
  for (const filled of [0, .002, .004]) {
    test(side + ' reconciles a lost acknowledgment with fill ' + filled, async () => {
      const events = [], calls = [];
      let entry, closed = false;
      const venue = { async call(action, input) {
        calls.push(action);
        if (action === 'account') return entry && filled && !closed ? { ...empty,
          positions: [{ symbol, side: entry.side, quantity: filled, leverage: 20, margin: 1 }] } : empty;
        if (action === 'open') return [];
        if (action === 'history') return entry ? [entry] : [];
        if (action === 'enter') {
          assert.equal(input.leverage, 20);
          entry = { ...input, id: 123, createdAt: Date.now(), average: 1400, filled, direction: 1, leverage: 20, margin: 1,
            canceled: filled < input.quantity, status: filled === input.quantity ? 3 : 1 };
          throw Error('lost acknowledgment');
        }
        if (action === 'close') {
          assert.equal(input.quantity, filled);
          assert.equal(input.side, side === 'buy' ? 1 : 2);
          closed = true;
          return { id: 124 };
        }
        throw Error('unexpected command');
      } };
      await executeSignal({ venue, rule, plan, prepared: empty, refresh: () => plan, emit: e => events.push(e.event),
        signal: { id: 'one', symbol, side, at: { wallMs: Date.now() } }, pause: async () => {} });
      assert.equal(calls[0], 'enter');
      assert.equal(calls.filter(action => action === 'enter').length, 1);
      assert.equal(closed, filled > 0);
      assert.equal(events.at(-1), filled ? 'flat_verified' : 'order_unfilled_confirmed');
    });
  }
}
test('expired signals cannot enter', async () => {
  const events = [];
  await executeSignal({ venue: { call(action) {
    assert.ok(['account', 'history', 'open'].includes(action));
    return action === 'account' ? empty : [];
  } }, rule, plan, prepared: empty, refresh: () => plan, emit: row => events.push(row),
  signal: { id: 'stale', symbol, side: 'sell', at: { wallMs: Date.now() - 500 } } });
  assert.equal(events.at(-1).event, 'signal_skipped');
});

test('cancels on ack and retries a successful cancel if the order is still open', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let order, canceled = false, polls = 0;
  const events = [];
  const calls = [];
  const venue = { async call(action, input) {
    calls.push(action);
    if (action === 'enter') { order = input; return { id: 38 }; }
    if (action === 'openDetails') return canceled ? [] : [{ ...order, id: 38, direction: 1 }];
    if (action === 'cancel') {
      assert.equal(input.orderId, 38);
      canceled = calls.filter(action => action === 'cancel').length === 2;
      return true;
    }
    if (action === 'history') {
      if (++polls < 3) return [];
      return [{ ...order, id: 38, direction: 1, filled: 0, canceled }];
    }
    if (action === 'account') return empty;
    throw Error('unexpected command');
  } };
  await executeSignal({ venue, rule, plan, prepared: empty, refresh: () => plan,
    emit: row => events.push(row.event), pause: async () => t.mock.timers.tick(350),
    signal: { id: 'late-history', symbol, side: 'sell', at: { wallMs: Date.now() } } });
  assert.equal(events.at(-1), 'order_unfilled_confirmed');
  assert.deepEqual(calls.slice(0, 3), ['enter', 'cancel', 'history']);
  assert.equal(calls.filter(action => action === 'cancel').length, 2);
});

test('closes the identified fill with its actual leverage before halting on a margin mode mismatch', async () => {
  let entered = false, closed = false;
  const position = { symbol, quantity: .004, side: 1, leverage: 50, margin: 2 };
  const venue = { async call(action, input) {
    if (action === 'enter') { entered = true; return { id: 8 }; }
    if (action === 'open') return [];
    if (action === 'history') return entered ? [{ ...position, id: 8, filled: .004, price: 1400,
      average: 1400, status: 3, direction: 1 }] : [];
    if (action === 'account') return closed ? empty : { ...empty, positions: [position] };
    if (action === 'close') {
      assert.equal(input.leverage, 50); assert.equal(input.margin, 2);
      assert.equal(input.quantity, .004); closed = true; return { id: 9 };
    }
    throw Error('unexpected command');
  } };
  await assert.rejects(executeSignal({ venue, rule, plan, prepared: empty, refresh: () => plan,
    emit: () => {}, pause: async () => {}, signal: { id: 'mismatch', symbol, side: 'buy',
      at: { wallMs: Date.now() } } }), /position closed and flat verified/);
  assert.ok(closed);
});
