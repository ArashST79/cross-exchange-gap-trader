import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import vm from 'node:vm';
import { createLbankTransport, retryAfterMilliseconds, sanitizeVenueMessage } from './lbank-transport.mjs';
import { RequestScheduler, beforeSendError } from './request-scheduler.mjs';

const path = '/cfd/cff/v1/SendOrderInsert';

test('a late order acknowledgement survives the normal transport deadline', async () => {
  let calls = 0;
  const library = {
    async pageApi() {
      calls++;
      await wait(25);
      return { status: 200, body: '{"code":200,"data":{"orderId":"123"}}' };
    },
    takeNetworkTiming: () => null,
  };
  const transport = await createLbankTransport({ library, requestTimeoutMs: 5, orderAckTimeoutMs: 500 });
  const result = await transport.request({ path, method: 'POST' });
  assert.equal(result.data.orderId, '123');
  assert.equal(calls, 1);
});

test('an order with no response still expires without resubmitting', async () => {
  let calls = 0;
  const library = { pageApi() { calls++; return new Promise(() => {}); } };
  const transport = await createLbankTransport({ library, requestTimeoutMs: 5, orderAckTimeoutMs: 15 });
  await assert.rejects(transport.request({ path, method: 'POST' }), /transport_request_timeout/);
  assert.equal(calls, 1);
});

const ok = data => ({ status: 200, body: JSON.stringify({ code: 200, data }) });

test('gapMs zero cannot bypass shared read pacing', async () => {
  const times = [];
  const library = { async pageApi() { times.push(performance.now()); return ok([]); } };
  const transport = await createLbankTransport({ library, queryMinGapMs: 15 });
  await Promise.all([1, 2, 3].map(i => transport.request({ path: '/cfd/query/' + i, gapMs: 0 })));
  assert.equal(times.length, 3);
  for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] >= 13);
});

test('a synchronous pause between reads cannot bunch their actual dispatches', async () => {
  let now = 0;
  const times = [];
  const scheduler = new RequestScheduler({ queryMinGapMs: 15, now: () => now });
  const library = { async pageApi() { times.push(now); return ok([]); } };
  const transport = await createLbankTransport({ library, scheduler });
  // Advance the scheduler clock without yielding to Promise continuations,
  // deterministically modeling a stall while concurrent reads are submitted.
  const first = transport.request({ path: '/cfd/query/1', gapMs: 0 });
  now = 30;
  const second = transport.request({ path: '/cfd/query/2', gapMs: 0 });
  await Promise.all([first, second]);
  assert.deepEqual(times, [0, 30]);
  scheduler.close();
});

test('a synchronous before-send refusal is not replayed and later reads can dispatch', async () => {
  const calls = [];
  const library = { pageApi(requestPath) {
    calls.push(requestPath);
    if (requestPath === '/cfd/query/refused') throw beforeSendError('account_authentication_missing_before_send');
    return Promise.resolve(ok([]));
  } };
  const transport = await createLbankTransport({ library, queryMinGapMs: 0 });
  const failed = transport.request({ path: '/cfd/query/refused' });
  const following = transport.request({ path: '/cfd/query/following' });
  await assert.rejects(failed, {
    message: 'account_authentication_missing_before_send', entryNotSent: true, definitive: true,
  });
  assert.equal((await following).status, 200);
  assert.deepEqual(calls, ['/cfd/query/refused', '/cfd/query/following']);
});

test('transports using the same library share request reservations', async () => {
  const times = [];
  const library = { async pageApi() { times.push(performance.now()); return ok([]); } };
  const one = await createLbankTransport({ library, queryMinGapMs: 15 });
  const two = await createLbankTransport({ library, queryMinGapMs: 15 });
  await Promise.all([one.request({ path: '/cfd/query/Position' }), two.request({ path: '/cfd/query/Order' })]);
  assert.equal(times.length, 2);
  assert.ok(times[1] - times[0] >= 13);
});

test('identical pending reads coalesce but a completed read is never cached', async () => {
  let calls = 0;
  const library = { async pageApi() { calls++; await wait(10); return ok({ revision: calls }); } };
  const transport = await createLbankTransport({ library, queryMinGapMs: 0 });
  const first = transport.request({ path: '/cfd/query/Position' });
  const second = transport.request({ path: '/cfd/query/Position' });
  assert.equal(first, second);
  await Promise.all([first, second]);
  assert.equal(calls, 1);
  await transport.request({ path: '/cfd/query/Position' });
  assert.equal(calls, 2);
});

test('reads started before or during a mutation are not reused after it settles', async () => {
  const pending = [];
  let finishWrite;
  const library = { pageApi(_path, method) {
    if (method === 'POST') return new Promise(resolve => { finishWrite = () => resolve(ok({ orderId: '1' })); });
    return new Promise(resolve => pending.push(resolve));
  } };
  const transport = await createLbankTransport({ library, queryMinGapMs: 0 });
  const before = transport.request({ path: '/cfd/query/Position' });
  await wait(1);
  const mutation = transport.request({ path, method: 'POST' });
  const during = transport.request({ path: '/cfd/query/Position' });
  assert.notEqual(before, during);
  await wait(1);
  finishWrite();
  await mutation;
  const after = transport.request({ path: '/cfd/query/Position' });
  assert.notEqual(during, after);
  await wait(1);
  assert.equal(pending.length, 3);
  for (const resolve of pending) resolve(ok([]));
  await Promise.all([before, during, after]);
});

test('a mutation on another transport invalidates reads sharing its browser library', async () => {
  const pending = [];
  const library = { pageApi(_path, method) {
    if (method === 'POST') return Promise.resolve(ok({ orderId: '1' }));
    return new Promise(resolve => pending.push(resolve));
  } };
  const one = await createLbankTransport({ library, queryMinGapMs: 0 });
  const two = await createLbankTransport({ library, queryMinGapMs: 0 });
  const before = one.request({ path: '/cfd/query/Position' });
  await wait(1);
  await two.request({ path, method: 'POST' });
  const after = one.request({ path: '/cfd/query/Position' });
  assert.notEqual(before, after);
  await wait(1);
  assert.equal(pending.length, 2);
  for (const resolve of pending) resolve(ok([]));
  await Promise.all([before, after]);
});

test('Retry-After delays the next read attempt and emits each throttled attempt', async () => {
  const times = [], events = [];
  const library = { async pageApi() {
    times.push(performance.now());
    return times.length === 1
      ? { status: 429, headers: { 'Retry-After': '0.04' }, body: '<html>rate limited</html>' }
      : ok([]);
  } };
  const transport = await createLbankTransport({ library, queryMinGapMs: 0, observer: event => events.push(event) });
  await transport.request({ path: '/cfd/query/Position' });
  assert.equal(times.length, 2);
  assert.ok(times[1] - times[0] >= 38);
  assert.equal(events[0].status, 429);
  assert.equal(events[0].retryAfterMs, 40);
  assert.equal(events[0].message, null);
});

test('a long Retry-After bounds read waiting and prevents a write before sending', async () => {
  let calls = 0;
  const library = { async pageApi() {
    calls++;
    return { status: 429, headers: { 'retry-after': '3600' }, body: '{"code":429,"message":"Too many requests"}' };
  } };
  const transport = await createLbankTransport({ library, queryMinGapMs: 0, maxQueueWaitMs: 10 });
  await assert.rejects(transport.request({ path: '/cfd/query/Position' }), /query_queue_timeout/);
  await assert.rejects(transport.request({ path, method: 'POST' }), {
    message: 'request_budget_unavailable', entryNotSent: true, definitive: true,
  });
  assert.equal(calls, 1);
});

test('business errors preserve sanitized diagnostics without raw response data in observations', async () => {
  const events = [];
  const library = { async pageApi() { return {
    status: 200, headers: { 'x-request-id': 'trace-123', 'set-cookie': 'secret-cookie' },
    body: JSON.stringify({ code: 900, message: 'Trading banned; token=secret-value; email=user@example.com', data: { token: 'never-log' } }),
  }; } };
  const transport = await createLbankTransport({ library, observer: event => events.push(event) });
  const response = await transport.request({ path, method: 'POST' });
  assert.equal(response.code, 900);
  assert.match(response.message, /Trading banned/);
  assert.equal(response.requestId, 'trace-123');
  const log = JSON.stringify(events);
  for (const secret of ['secret-value', 'user@example.com', 'secret-cookie', 'never-log']) assert.ok(!log.includes(secret));
  assert.equal(events.length, 1);
});

test('non-JSON access errors invoke and await the observer without retrying', async () => {
  let calls = 0, persisted = false;
  const library = { async pageApi() { calls++; return { status: 403, body: '<html>denied</html>' }; } };
  const transport = await createLbankTransport({ library, queryMinGapMs: 0 });
  transport.setObserver(async event => { assert.equal(event.status, 403); await wait(10); persisted = true; });
  const response = await transport.request({ path: '/cfd/query/Position' });
  assert.equal(response.status, 403);
  assert.equal(persisted, true);
  assert.equal(calls, 1);
});

test('a failed restriction observer propagates without retrying the operation', async () => {
  let calls = 0;
  const library = { async pageApi() { calls++; return { status: 200, body: '{"code":900,"message":"Trading banned"}' }; } };
  const transport = await createLbankTransport({ library, observer: async () => { throw Error('restriction_persistence_failed'); } });
  await assert.rejects(transport.request({ path, method: 'POST' }), /restriction_persistence_failed/);
  assert.equal(calls, 1);
});

test('mutation refusals and server errors are never automatically resubmitted', async () => {
  for (const status of [429, 500]) {
    let calls = 0;
    const library = { async pageApi() { calls++; return { status, body: JSON.stringify({ code: status }) }; } };
    const transport = await createLbankTransport({ library });
    assert.equal((await transport.request({ path, method: 'POST' })).status, status);
    assert.equal(calls, 1);
  }
});

test('account identity requires a stable UID and never returns token/device data', async () => {
  const transport = await createLbankTransport({ library: { async accountIdentity() { return 'account_123'; } } });
  assert.equal(await transport.accountIdentity(), 'account_123');
  const missing = await createLbankTransport({ library: { async accountIdentity() { return null; } } });
  await assert.rejects(missing.accountIdentity(), /account_identity_unavailable/);
});

test('a pinned browser UID mismatch is refused inside the page before fetch', async () => {
  const previousKey = process.env.LBANK_WEB_SIGNING_KEY_B64;
  process.env.LBANK_WEB_SIGNING_KEY_B64 = Buffer.from('offline-fixture-only').toString('base64');
  const { pagePrelude, pinAccountIdentity } = await import('../lbank/lbank-lib.mjs?identity-pin-test');
  if (previousKey === undefined) delete process.env.LBANK_WEB_SIGNING_KEY_B64;
  else process.env.LBANK_WEB_SIGNING_KEY_B64 = previousKey;
  pinAccountIdentity('first-account');
  let fetches = 0;
  const context = { TextEncoder, atob, btoa, performance,
    localStorage: { getItem: key => key === 'persist:root'
      ? JSON.stringify({ state: { auth: { token: 'offline-token' } } })
      : key === 'userInfo' ? JSON.stringify({ openId: 'different-account' }) : null },
    fetch: async () => { fetches++; throw Error('must not fetch'); },
  };
  await assert.rejects(vm.runInNewContext(`(async () => { ${pagePrelude()}
    return api('/cfd/cff/v1/SendOrderInsert', 'POST', {}); })()`, context), /account_identity_changed_before_send/);
  assert.equal(fetches, 0);
  assert.throws(() => pinAccountIdentity('different-account'), /account_identity_changed_before_send/);
});

test('identity changes are observed once as definitive before-send refusals without identifiers', async () => {
  const events = [];
  let calls = 0, pinned;
  const library = {
    async accountIdentity() { return 'first-account'; },
    pinAccountIdentity(uid) { pinned = uid; },
    async pageApi() {
      calls++;
      const error = new Error('account_identity_changed_before_send');
      error.entryNotSent = true; error.definitive = true;
      throw error;
    },
  };
  const transport = await createLbankTransport({ library, observer: event => events.push(event) });
  await transport.accountIdentity();
  assert.equal(pinned, 'first-account');
  await assert.rejects(transport.request({ path, method: 'POST' }), {
    message: 'account_identity_changed_before_send', entryNotSent: true, definitive: true,
  });
  assert.equal(calls, 1);
  assert.equal(events[0].reason, 'account_identity_changed_before_send');
  assert.ok(!JSON.stringify(events).includes('first-account'));
});

test('missing browser authentication is a definitive observed failure, not a replay', async () => {
  const events = [];
  let calls = 0;
  const library = { async pageApi() {
    calls++;
    const error = new Error('account_authentication_missing_before_send');
    error.entryNotSent = true; error.definitive = true;
    throw error;
  } };
  const transport = await createLbankTransport({ library, observer: event => events.push(event) });
  await assert.rejects(transport.request({ path: '/cfd/query/Position' }), {
    message: 'account_authentication_missing_before_send', entryNotSent: true, definitive: true,
  });
  assert.equal(calls, 1);
  assert.equal(events[0].reason, 'account_authentication_missing_before_send');
});

test('diagnostic parsing retains reason words and supports HTTP-date Retry-After', () => {
  assert.equal(sanitizeVenueMessage('token is invalid'), 'token is invalid');
  assert.equal(sanitizeVenueMessage('token=abcdefgh'), 'token=[redacted]');
  assert.equal(retryAfterMilliseconds('2'), 2000);
  assert.equal(retryAfterMilliseconds('Sat, 28 Nov 2026 23:00:02 GMT', Date.parse('2026-11-28T23:00:00Z')), 2000);
  assert.equal(retryAfterMilliseconds('invalid'), null);
});
