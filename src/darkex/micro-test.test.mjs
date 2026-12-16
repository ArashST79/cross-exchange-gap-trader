import test from 'node:test';
import assert from 'node:assert/strict';
import { executeMicroTest } from './micro-test.mjs';

const flat = { positions: 0, openOrders: 0 };
const resting = { positions: 0, openOrders: 1 };
const position = { positions: 1, openOrders: 0 };
const setup = (observed, starting = flat) => {
  const calls = [];
  let state = starting;
  return { calls, browser: {
    account: async () => state,
    ready: async () => true,
    tabs: async () => state,
    submit: async () => { calls.push('submit'); state = observed; },
    cancel: async () => { calls.push('cancel'); state = flat; },
    closeLong: async () => { calls.push('close'); state = flat; },
  } };
};
const options = { price: 1470, quantity: 0.005, pause: async () => {} };

test('cancels the resting order and verifies flat', async () => {
  const { browser, calls } = setup(resting);
  await executeMicroTest(browser, { ...options, mode: 'cancel' });
  assert.deepEqual(calls, ['submit', 'cancel']);
});

test('closes the filled position and verifies flat', async () => {
  const { browser, calls } = setup(position);
  assert.deepEqual(await executeMicroTest(browser, { ...options, mode: 'round-trip' }), { result: 'closed' });
  assert.deepEqual(calls, ['submit', 'close']);
});

test('cancels an unfilled round-trip entry', async () => {
  const { browser, calls } = setup(resting);
  assert.deepEqual(await executeMicroTest(browser, { ...options, mode: 'round-trip' }), { result: 'unfilled_canceled' });
  assert.deepEqual(calls, ['submit', 'cancel']);
});

test('rejects pre-existing exposure and orders above the cap', async () => {
  const { browser, calls } = setup(flat, position);
  await assert.rejects(executeMicroTest(browser, { ...options, mode: 'cancel' }), /already has exposure/);
  await assert.rejects(executeMicroTest(browser, { ...options, mode: 'cancel', price: 4000.01 }), /Invalid/);
  assert.deepEqual(calls, []);
});

test('an uncertain submission is never retried', async () => {
  const { browser, calls } = setup(flat);
  browser.submit = async () => { calls.push('submit'); throw Error('connection lost'); };
  await assert.rejects(executeMicroTest(browser, { ...options, mode: 'round-trip' }), /needs reconciliation/);
  assert.deepEqual(calls, ['submit']);
});
