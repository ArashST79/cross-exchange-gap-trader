import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openAccountSwitch } from './account-switch.mjs';

const oldKey = 'a'.repeat(64), newKey = 'b'.repeat(64);
async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'account-switch-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'account-switch.json');
  const calls = [];
  const config = { path, drainRunner: async () => { calls.push('drain'); },
    runHelper: async (mode, input) => {
      calls.push(mode);
      if (mode === 'prepare') {
        await input.onProgress({ phase: 'awaiting_logout', oldAccountKey: oldKey });
        return { phase: 'awaiting_login', oldAccountKey: oldKey };
      }
      assert.equal(input.oldAccountKey, oldKey);
      return { accountKey: newKey };
    }, ...options };
  return { path, config, calls, controller: await openAccountSwitch(config) };
}

test('switch drains first, keeps entries disabled through login, then pins a different confirmed account', async t => {
  let releaseDrain;
  const draining = new Promise(resolve => { releaseDrain = resolve; });
  const { controller, calls, path, config } = await fixture(t, { drainRunner: () => draining });
  await controller.begin();
  assert.equal(controller.snapshot().phase, 'stopping');
  assert.equal(controller.allowsStart(), false);
  assert.deepEqual(calls, []);
  releaseDrain();
  await controller.settled();
  assert.deepEqual(calls, ['prepare']);
  assert.equal(controller.snapshot().canConfirm, true);
  assert.equal(controller.allowsStart(), false);
  await controller.confirm();
  await controller.settled();
  assert.equal(controller.allowsStart(), true);
  assert.equal(controller.expectedAccountKey(), newKey);
  assert.equal(JSON.parse(await readFile(path, 'utf8')).accountKey, newKey);
  const restarted = await openAccountSwitch(config);
  assert.equal(restarted.expectedAccountKey(), newKey);
  assert.equal(restarted.allowsStart(), true);
});

test('concurrent begin and confirm requests start only one helper each', async t => {
  const { controller, calls } = await fixture(t);
  const first = controller.begin();
  await assert.rejects(controller.begin(), /account_switch_busy/);
  assert.equal(controller.snapshot().busy, true);
  assert.equal(controller.snapshot().canStart, false);
  await first;
  await controller.settled();
  const confirmation = controller.confirm();
  await assert.rejects(controller.confirm(), /account_switch_busy/);
  await confirmation;
  await controller.settled();
  assert.deepEqual(calls, ['drain', 'prepare', 'confirm']);
});

test('failed old-account verification cannot be skipped by confirming a new login', async t => {
  const { controller } = await fixture(t, { runHelper: async () => { throw Error('account_not_flat'); } });
  await controller.begin(); await controller.settled();
  assert.equal(controller.snapshot().phase, 'failed');
  assert.equal(controller.snapshot().canConfirm, false);
  assert.equal(controller.allowsStart(), false);
  await assert.rejects(controller.confirm(), /account_switch_not_pending/);
});

test('confirming the original identity stays blocked and preserves the prior account key', async t => {
  const { controller } = await fixture(t, { runHelper: async (mode, input) => mode === 'prepare'
    ? { phase: 'awaiting_login', oldAccountKey: oldKey } : { accountKey: oldKey } });
  await controller.begin(); await controller.settled();
  await controller.confirm(); await controller.settled();
  assert.equal(controller.snapshot().error, 'account_switch_same_account');
  assert.equal(controller.snapshot().oldAccountKey, oldKey);
  assert.equal(controller.allowsStart(), false);
});

test('a restarted unfinished switch stays blocked and corrupt state cannot be confirmed', async t => {
  const { path, config } = await fixture(t);
  await writeFile(path, JSON.stringify({ schema: 1, phase: 'checking_login', oldAccountKey: oldKey,
    accountKey: null, loginReady: true, updatedAt: Date.now() }));
  const interrupted = await openAccountSwitch(config);
  assert.equal(interrupted.allowsStart(), false);
  assert.equal(interrupted.snapshot().error, 'account_switch_interrupted');
  await writeFile(path, '{bad-json');
  const corrupt = await openAccountSwitch(config);
  assert.equal(corrupt.allowsStart(), false);
  assert.equal(corrupt.snapshot().canConfirm, false);
  await assert.rejects(corrupt.confirm());
});

test('an unknown helper failure exposes only a fixed safe message', async t => {
  const { controller, path } = await fixture(t, { runHelper: async () => {
    throw Error('token=private-secret uid=12345678');
  } });
  await controller.begin(); await controller.settled();
  assert.equal(controller.snapshot().error, 'account_switch_failed');
  assert.ok(!JSON.stringify(controller.snapshot()).includes('private-secret'));
  assert.ok(!(await readFile(path, 'utf8')).includes('private-secret'));
});

test('a persisted confirmed state requires a verified different account key', async t => {
  const { path, config } = await fixture(t);
  for (const accountKey of [null, oldKey, 'invalid']) {
    await writeFile(path, JSON.stringify({ schema: 1, phase: 'confirmed', oldAccountKey: oldKey,
      accountKey, loginReady: true, updatedAt: Date.now() }));
    const corrupt = await openAccountSwitch(config);
    assert.equal(corrupt.allowsStart(), false);
    assert.equal(corrupt.expectedAccountKey(), null);
    assert.equal(corrupt.snapshot().canConfirm, false);
    assert.equal(corrupt.snapshot().error, 'account_switch_state_invalid');
  }
});
