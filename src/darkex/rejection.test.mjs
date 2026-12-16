import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { venueExpression, leverageExpression, connectLeverageSetup } from './venue.mjs';
import { rejectionDetails } from './rejection.mjs';
import { executeSignal } from './execution.mjs';
import { journalModel } from '../dashboard/journal-model.mjs';

const symbol = 'MOVRUSDT';
const input = () => ({ symbol, side: 2, price: .2499, quantity: 1060.51, leverage: 20,
  budget: 266, deadline: Date.now() + 10000 });
const flat = { positions: [], openOrders: [] };
const rejection = { code: 'E_TEST', message: 'Example rejection' };
const response = { success: false, messageList: [rejection] };
const plan = { ok: true, price: .2499, reference: .248, gapBps: 76 };
const eventsFor = (call, events, leverage = 20) => ({
  venue: { call }, rule: { step: .01, min: 5, max: 70000, minNotional: 5 }, plan,
  prepared: { step: .01, available: 14.72, leverage, tierLimit: 10000, defaultLeverage: 20 },
  signal: { id: 's', symbol, side: 'sell', at: { wallMs: Date.now() } },
  emit: row => events.push({ ...row, at: Date.now() }), refresh: () => plan,
  pause: async () => {},
});
function dashboard(events) {
  return journalModel([['test', { rows: [
    { event: 'startup', venue: 'Darkex', mode: 'live', at: 1 },
    ...events,
    { event: 'heartbeat', readiness: { entryLeverage: 20, ready: 1, total: 1 } },
  ] }]]);
}

// Exercise the exact script sent to Chrome with no network or connected venue.
function fakePage(reply) {
  const calls = [];
  const modules = {
    95583: { H: { createFutureOrder(...args) { calls.push(args); return reply(); } }, m: {} },
    43717: { qq: { Open: 1, Close: 2 }, Sl: { IOC: 2, GTC: 1 } },
    97927: { qm: { Cross: 1 } },
  };
  const page = {
    location: { origin: 'https://www.darkex.com', pathname: '/en/futures/ETHUSDT' },
    crypto: { randomUUID: () => 'fake' },
    window: { webpackChunk_N_E: { push: ([,,callback]) => callback(id => modules[id]) } },
  };
  return { calls, async send(action = 'enter', args = input()) {
    return structuredClone(await runInNewContext(venueExpression(action, args), page));
  } };
}

test('maintenance uses only the reviewed symbol and fixed leverage, never an order', async () => {
  const calls = [];
  const modules = {
    95583: { H: { updateLeverage(pair, target) {
      calls.push([pair, target]);
      return calls.length === 1 ? { success: true } : response;
    } } },
    43717: { qq: { Open: 1, Close: 2 }, Sl: { IOC: 2, GTC: 1 } },
    97927: { qm: { Cross: 1 } },
  };
  const page = {
    location: { origin: 'https://www.darkex.com', pathname: '/en/futures/ETHUSDT' },
    crypto: { randomUUID: () => 'fake' },
    window: { webpackChunk_N_E: { push: ([,,callback]) => callback(id => modules[id]) } },
  };
  const evaluate = async code => structuredClone(await runInNewContext(code, page));
  assert.deepEqual(await evaluate(leverageExpression('ONEUSDT')), { ok: true });
  assert.deepEqual(await evaluate(leverageExpression('CKBUSDT')), { rejected: true, rejection });
  await assert.rejects(evaluate(leverageExpression('BAD')), /Unexpected/);
  await assert.rejects(evaluate(venueExpression('set20', { symbol })), /Unsupported/);
  await assert.rejects(connectLeverageSetup(0, [symbol, symbol]), /Invalid settings scope/);
  await assert.rejects(connectLeverageSetup(0, []), /Invalid settings scope/);
  assert.deepEqual(calls, [['ONEUSDT', 20], ['CKBUSDT', 20]]);
});

test('the browser sends exactly one 20x order and returns an explicit exchange rejection', async () => {
  for (const reply of [() => response, () => { throw { response: { status: 400, data: response } }; }]) {
    const page = fakePage(reply);
    assert.deepEqual(await page.send(), { rejected: true, rejection });
    assert.deepEqual(page.calls, [[symbol, 2, 1, '1060.51', '0.2499', 1, 20, 1, 2]]);
  }
});

test('the browser accepts a valid ID and closes using the verified position settings', async () => {
  const page = fakePage(() => ({ success: true, data: { orderId: 7 } }));
  assert.deepEqual(await page.send(), { id: 7 });
  assert.deepEqual(await page.send('close', { ...input(), leverage: 50, margin: 2 }), { id: 7 });
  assert.deepEqual(page.calls[1], [symbol, 1, 2, '1060.51', '0', 2, 50, 2, 1]);
});

test('ambiguous errors never become a rejection or an automatic retry', async () => {
  for (const reply of [() => ({}), () => ({ success: true, data: {} }),
    () => ({ ...response, data: { orderId: 98 } }), () => { throw Error('timeout'); },
    ...[408, 500, undefined].map(status => () => { throw { response: { status, data: response } }; })]) {
    const page = fakePage(reply);
    await assert.rejects(page.send(), /unknown|Missing|Conflicting/);
    assert.equal(page.calls.length, 1);
  }
});

test('browser skips invalid leverage, expired entries and budget violations before sending', async () => {
  const page = fakePage(() => response);
  for (const [change, reason] of [[{ leverage: 50 }, 'leverage_20x_unverified'],
    [{ deadline: 1 }, 'browser_entry_expired'], [{ budget: 1 }, 'browser_budget_invalid']]) {
    assert.deepEqual(await page.send('enter', { ...input(), ...change }), { skipped: reason });
  }
  assert.equal(page.calls.length, 0);
});

test('extracts bounded, allowlisted fields without logging the response or credentials', () => {
  assert.deepEqual(rejectionDetails({ error: { errorCode: -103, messageList: [' Bad\n price ', 'Bad price'] },
    headers: { authorization: 'private' }, data: { userId: 12345 } }), { code: '-103', message: 'Bad price' });
  assert.deepEqual(rejectionDetails({ code: '123456789012345', messageList: [
    'Bearer xyz', 'token=private', '<html>', 'userId 132', 'https://example.com' ] }), {});
  assert.deepEqual(rejectionDetails({ data: { error: { messageCode: 'Sample', description: 'Bad order 1234567890' } } }),
    { code: 'Sample', message: 'Bad order [redacted]' });
  assert.ok(rejectionDetails({ message: 'sample '.repeat(100) }).message.length <= 180);
});

test('a rejected entry retains timing and reason and checks exposure once, with no reads before send', async () => {
  const page = fakePage(() => response), calls = [], events = [];
  await executeSignal(eventsFor(async (action, args) => {
    calls.push(action);
    if (action === 'account') return flat;
    return page.send(action, args);
  }, events));
  assert.deepEqual(calls, ['enter', 'account']);
  const view = dashboard(events);
  const a = view.attempts[0];
  assert.equal(view.sessions[0].readiness.entryLeverage, 20);
  assert.equal(a.status, 'rejected');
  assert.equal(a.leverage, 20);
  assert.equal(a.defaultLeverage, 20);
  assert.deepEqual(a.rejection, { phase: 'entry', ...rejection });
  assert.ok(a.httpMs >= 0);
  assert.equal(a.signalToAckMs, a.preSendMs + a.httpMs);
  assert.ok(a.reasons.some(v => v.includes('Example rejection')));
  const legacy = events.map(({ rejection, ...row }) => row);
  assert.match(dashboard(legacy).attempts[0].reasons.at(-1), /No exchange reason recorded/);
});

test('a stale saved leverage cannot dispatch even if order leverage is 20x', async () => {
  for (const value of [1, 25, 50, undefined]) {
    const calls = [], events = [];
    const args = eventsFor(action => { calls.push(action); return { skipped: 'unexpected' }; }, events);
    args.prepared.defaultLeverage = value;
    await executeSignal(args);
    assert.deepEqual(calls, []);
    assert.equal(events.at(-1).reason, 'saved_leverage_not_20x');
  }
});

test('a local guard is a skip, never a rejection or an unresolved submission', async () => {
  for (const leverage of [1, 20, 50]) {
    const calls = [], events = [];
    await executeSignal(eventsFor(action => {
      calls.push(action);
      return { skipped: 'browser_entry_expired' };
    }, events, leverage));
    assert.deepEqual(calls, leverage === 20 ? ['enter'] : []);
    if (leverage === 20) assert.equal(dashboard(events).attempts[0].status, 'skipped');
    else assert.equal(events.at(-1).reason, 'leverage_20x_unverified');
  }
});

test('exit rejection is visible, and unresolved exposure halts without duplicate orders', async () => {
  let order;
  const calls = [], events = [];
  const call = (action, args) => {
    calls.push(action);
    if (action === 'enter') { order = { ...args, id: 1, margin: 1 }; return { id: 1 }; }
    if (action === 'cancel') return true;
    if (action === 'history') return [{ ...order, direction: 1, filled: order.quantity, status: 3 }];
    if (action === 'account') return { positions: [order], openOrders: [] };
    if (action === 'close') return { rejected: true, rejection };
    throw Error('unexpected command');
  };
  await assert.rejects(executeSignal(eventsFor(call, events)), /did not verify flat/);
  assert.equal(calls.filter(a => a === 'close').length, 1);
  assert.deepEqual(dashboard(events).attempts[0].rejection, { phase: 'exit', ...rejection });
});
