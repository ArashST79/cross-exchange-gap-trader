import test from 'node:test';
import assert from 'node:assert/strict';
import { RequestScheduler, beforeSendError } from './request-scheduler.mjs';

test('concurrent read reservations cannot occupy the same pacing slot', async () => {
  const scheduler = new RequestScheduler({ queryMinGapMs: 15 });
  const slots = await Promise.all([1, 2, 3, 4].map(() => scheduler.acquireQuery({ minGapMs: 0 })));
  for (let i = 1; i < slots.length; i++) assert.ok(slots[i].dispatchedAt - slots[i - 1].dispatchedAt >= 15);
  scheduler.close();
});

test('a throwing dispatch rejects only its task and queued reads continue', async () => {
  let now = 0;
  const calls = [];
  const scheduler = new RequestScheduler({ queryMinGapMs: 0, now: () => now });
  scheduler.defer(10);
  const failed = scheduler.acquireQuery({ dispatch() {
    calls.push('refused');
    throw beforeSendError('account_authentication_missing_before_send');
  } });
  const following = scheduler.acquireQuery({ dispatch() { calls.push('following'); return 'ok'; } });
  now = 10;
  await assert.rejects(failed, {
    message: 'account_authentication_missing_before_send', entryNotSent: true, definitive: true,
  });
  assert.equal(await following, 'ok');
  assert.deepEqual(calls, ['refused', 'following']);
  scheduler.close();
});

test('critical reads take the next available slot before background work', async () => {
  const scheduler = new RequestScheduler({ queryMinGapMs: 20 });
  await scheduler.acquireQuery();
  const order = [];
  await Promise.all([
    scheduler.acquireQuery({ priority: 'background' }).then(() => order.push('background')),
    scheduler.acquireQuery({ priority: 'critical' }).then(() => order.push('critical')),
  ]);
  assert.deepEqual(order, ['critical', 'background']);
  scheduler.close();
});

test('queue size and wait duration are bounded during a throttle', async () => {
  const scheduler = new RequestScheduler({ queryMinGapMs: 0, maxQueue: 1, maxQueueWaitMs: 10 });
  scheduler.defer(1000);
  const queued = scheduler.acquireQuery();
  await assert.rejects(scheduler.acquireQuery(), { message: 'query_queue_full', entryNotSent: true });
  await assert.rejects(queued, { message: 'query_queue_timeout', definitive: true });
  scheduler.close();
});

test('background backlog leaves reserved queue capacity for critical reconciliation', async () => {
  const scheduler = new RequestScheduler({ queryMinGapMs: 0, maxQueue: 4, criticalReserve: 1 });
  scheduler.defer(30);
  const order = [];
  const background = [1, 2, 3].map(i => scheduler.acquireQuery({ priority: 'background' }).then(() => order.push(i)));
  await assert.rejects(scheduler.acquireQuery({ priority: 'background' }), /query_queue_full/);
  const critical = scheduler.acquireQuery({ priority: 'critical' }).then(() => order.push('critical'));
  await assert.rejects(scheduler.acquireQuery({ priority: 'critical' }), /query_queue_full/);
  await Promise.all([...background, critical]);
  assert.deepEqual(order, ['critical', 1, 2, 3]);
  scheduler.close();
});

test('writes never wait in a quota queue and report that nothing was sent', async () => {
  const scheduler = new RequestScheduler({ queryMinGapMs: 0, allRequestMinGapMs: 1000 });
  scheduler.acquireMutation();
  assert.throws(() => scheduler.acquireMutation(), {
    message: 'request_budget_unavailable', entryNotSent: true, definitive: true,
  });
  scheduler.close();
});

test('a mutation reservation never dispatches queued reads before its caller can send', async () => {
  let now = 0;
  const order = [];
  const scheduler = new RequestScheduler({ queryMinGapMs: 15, now: () => now });
  await scheduler.acquireQuery();
  const queued = scheduler.acquireQuery({ dispatch() { order.push('read'); } });
  now = 30;
  scheduler.acquireMutation();
  order.push('mutation');
  await queued;
  assert.deepEqual(order, ['mutation', 'read']);
  scheduler.close();
});

test('default query pacing does not introduce a new write interval', async () => {
  const scheduler = new RequestScheduler({ queryMinGapMs: 130 });
  await scheduler.acquireQuery();
  assert.equal(scheduler.acquireMutation().waitMs, 0);
  assert.equal(scheduler.acquireMutation().waitMs, 0);
  scheduler.defer(1000);
  assert.throws(() => scheduler.acquireMutation(), /request_budget_unavailable/);
  scheduler.close();
});
