import test from 'node:test';
import assert from 'node:assert/strict';
import { ShutdownCoordinator } from './shutdown-coordinator.mjs';

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

test('shutdown blocks new sends immediately and keeps feeds, transport and writer lock until active work finishes', async () => {
  const request = deferred();
  const accountRefresh = deferred();
  const events = [];
  const lifecycle = new ShutdownCoordinator({
    stop: () => events.push('stop'),
    cleanup: ['feeds', 'transport', 'account_lock', 'journal', 'runtime_lock']
      .map(name => ({ name, run: () => events.push(name) })),
  });
  lifecycle.track(request.promise);
  lifecycle.track(accountRefresh.promise);
  const done = lifecycle.shutdown({ code: 0, reason: 'verified_flat' });
  assert.equal(lifecycle.stopping, true);
  assert.equal(lifecycle.shutdown({ code: 1, reason: 'second_stop' }), done);
  await Promise.resolve();
  assert.deepEqual(events, ['stop']);
  request.resolve(); await request.promise;
  assert.deepEqual(events, ['stop']);
  accountRefresh.resolve();
  const result = await done;
  assert.deepEqual(events, ['stop', 'feeds', 'transport', 'account_lock', 'journal', 'runtime_lock']);
  assert.equal(result.code, 0);
  assert.equal(result.reason, 'verified_flat');
  assert.equal(lifecycle.finished, true);
});

test('work scheduled by a finishing request is drained before resource cleanup', async () => {
  const request = deferred();
  const reconciliation = deferred();
  let closed = false;
  const lifecycle = new ShutdownCoordinator({ cleanup: [{ name: 'transport', run: () => { closed = true; } }] });
  lifecycle.track(request.promise.then(() => lifecycle.track(reconciliation.promise)));
  const done = lifecycle.shutdown();
  request.resolve(); await Promise.resolve();
  assert.equal(closed, false);
  reconciliation.resolve(); await done;
  assert.equal(closed, true);
});

test('stop and cleanup failures still drain work and release all remaining resources exactly once', async () => {
  const request = deferred();
  const events = [];
  const lifecycle = new ShutdownCoordinator({
    stop: () => { events.push('stop'); throw Error('journal_write_failed'); },
    cleanup: [
      { name: 'publisher', run: () => { events.push('publisher'); throw Error('publisher_failed'); } },
      { name: 'transport', run: () => events.push('transport') },
      { name: 'account_safety', run: () => { events.push('account_safety'); throw Error('snapshot_failed'); } },
      { name: 'journal', run: () => events.push('journal') },
      { name: 'runtime_lock', run: () => events.push('runtime_lock') },
    ],
  });
  lifecycle.track(request.promise);
  const done = lifecycle.shutdown();
  await Promise.resolve();
  assert.deepEqual(events, ['stop']);
  request.reject(Error('request_failed'));
  const result = await done;
  assert.equal(result.code, 1);
  assert.deepEqual(result.failures.map(item => item.phase), ['stop', 'publisher', 'account_safety']);
  assert.deepEqual(events, ['stop', 'publisher', 'transport', 'account_safety', 'journal', 'runtime_lock']);
  assert.equal(lifecycle.shutdown(), done);
  await done;
  assert.equal(events.length, 6);
});
