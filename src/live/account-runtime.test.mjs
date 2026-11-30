import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm, lstat, symlink } from 'node:fs/promises';
import { tmpdir, hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { acquireAccountRuntime, accountRuntimePaths, defaultAccountStateDirectory } from './account-runtime.mjs';

async function temporary(t) {
  const directory = await mkdtemp(join(tmpdir(), 'lbank-account-runtime-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('account state paths are stable outside runtime directories and contain no raw account identity', () => {
  const options = { accountIdentity: 'account-123456789', env: {}, homeDirectory: '/example/home', platform: 'linux' };
  const first = accountRuntimePaths(options);
  const second = accountRuntimePaths({ ...options, runtimeDirectory: '/another/checkout/journals' });
  assert.deepEqual(first, second);
  assert.match(first.accountKey, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(first).includes(options.accountIdentity), false);
  assert.equal(first.baseDirectory, resolve(options.homeDirectory, '.local', 'state', 'cross-exchange-gap-trader', 'lbank'));
  assert.notEqual(accountRuntimePaths({ ...options, accountIdentity: 'account-987' }).accountKey, first.accountKey);
});

test('account identity and state location fail closed rather than choosing a per-run fallback', () => {
  for (const accountIdentity of [undefined, null, '', ' ', '../account', {}, 0, -1, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => accountRuntimePaths({ accountIdentity }), { code: 'account_identity_unavailable' });
  }
  assert.throws(() => accountRuntimePaths({ accountIdentity: 'valid', baseDirectory: './relative' }),
    { code: 'account_state_directory_must_be_absolute' });
  assert.throws(() => defaultAccountStateDirectory({ env: { LBANK_ACCOUNT_STATE_DIR: './relative' } }),
    { code: 'account_state_directory_must_be_absolute' });
});

test('one account is exclusive across runtime directories; different accounts remain independent', async t => {
  const baseDirectory = await temporary(t);
  const first = await acquireAccountRuntime({ accountIdentity: 'account-one', baseDirectory, runtimeDirectory: '/runtime/a' });
  await assert.rejects(acquireAccountRuntime({ accountIdentity: 'account-one', baseDirectory, runtimeDirectory: '/runtime/b', breakStale: true }),
    { code: 'account_writer_already_running_or_unverified' });
  const other = await acquireAccountRuntime({ accountIdentity: 'account-two', baseDirectory });
  assert.notEqual(first.directory, other.directory);
  assert.equal(await first.release(), true);
  assert.equal(await first.release(), false);
  const replacement = await acquireAccountRuntime({ accountIdentity: 'account-one', baseDirectory });
  await replacement.release();
  await other.release();
});

test('simultaneous account starts cannot both own the writer lock', async t => {
  const baseDirectory = await temporary(t);
  const attempts = await Promise.allSettled(Array.from({ length: 8 }, () =>
    acquireAccountRuntime({ accountIdentity: 'same-account', baseDirectory })));
  const successes = attempts.filter(value => value.status === 'fulfilled');
  assert.equal(successes.length, 1);
  await successes[0].value.release();
});

test('an independent process holding the account prevents another writer until release', async t => {
  const baseDirectory = await temporary(t);
  const moduleUrl = new URL('./account-runtime.mjs', import.meta.url).href;
  const code = `import { acquireAccountRuntime } from ${JSON.stringify(moduleUrl)};
    const runtime = await acquireAccountRuntime({ accountIdentity: 'process-account', baseDirectory: process.argv[1] });
    console.log('ready');
    process.stdin.once('data', async () => { await runtime.release(); process.exit(0); });`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code, baseDirectory],
    { stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => child.kill());
  const [output] = await once(child.stdout, 'data');
  assert.match(String(output), /ready/);
  await assert.rejects(acquireAccountRuntime({ accountIdentity: 'process-account', baseDirectory, breakStale: true }),
    { code: 'account_writer_already_running_or_unverified' });
  const ended = once(child, 'exit');
  child.stdin.end('release');
  const [exitCode] = await ended;
  assert.equal(exitCode, 0);
  const next = await acquireAccountRuntime({ accountIdentity: 'process-account', baseDirectory });
  await next.release();
});

test('release cannot remove a lock whose ownership token changed', async t => {
  const baseDirectory = await temporary(t);
  const current = await acquireAccountRuntime({ accountIdentity: 'token-account', baseDirectory });
  const replacement = { schema: 1, hostname: hostname(), pid: process.pid, token: 'different-owner' };
  await writeFile(current.lockPath, JSON.stringify(replacement));
  assert.equal(await current.release(), false);
  assert.equal(JSON.parse(await readFile(current.lockPath, 'utf8')).token, replacement.token);
});

test('only an explicitly approved, verified dead owner on this host can be replaced', async t => {
  const baseDirectory = await temporary(t);
  const paths = accountRuntimePaths({ accountIdentity: 'stale-account', baseDirectory });
  await mkdir(paths.directory, { recursive: true, mode: 0o700 });
  const stale = { schema: 1, hostname: hostname(), pid: 2147483647, token: 'old-token', startedAt: 1 };
  await writeFile(paths.lockPath, JSON.stringify(stale), { mode: 0o600 });
  await assert.rejects(acquireAccountRuntime({ accountIdentity: 'stale-account', baseDirectory }),
    { code: 'account_writer_stale_lock_requires_review' });
  const current = await acquireAccountRuntime({ accountIdentity: 'stale-account', baseDirectory, breakStale: true });
  assert.notEqual(current.lock.token, stale.token);
  await current.release();
});

test('unreadable locks and foreign-host owners are not treated as stale', async t => {
  const baseDirectory = await temporary(t);
  const paths = accountRuntimePaths({ accountIdentity: 'invalid-lock-account', baseDirectory });
  await mkdir(paths.directory, { recursive: true, mode: 0o700 });
  await writeFile(paths.lockPath, '{broken');
  await assert.rejects(acquireAccountRuntime({ accountIdentity: 'invalid-lock-account', baseDirectory, breakStale: true }),
    { code: 'account_lock_unreadable' });
  assert.equal(await readFile(paths.lockPath, 'utf8'), '{broken');
  await writeFile(paths.lockPath, JSON.stringify({ schema: 1, hostname: 'other-host', pid: 2147483647, token: 'foreign' }));
  await assert.rejects(acquireAccountRuntime({ accountIdentity: 'invalid-lock-account', baseDirectory, breakStale: true }),
    { code: 'account_lock_host_mismatch' });
});

test('a leftover acquisition guard requires review instead of unsafe stale-lock stealing', async t => {
  const baseDirectory = await temporary(t);
  const paths = accountRuntimePaths({ accountIdentity: 'guarded-account', baseDirectory });
  await mkdir(paths.directory, { recursive: true, mode: 0o700 });
  await writeFile(paths.acquireGuardPath, JSON.stringify({ schema: 1, hostname: hostname(), pid: 2147483647, token: 'dead-guard' }));
  await assert.rejects(acquireAccountRuntime({ accountIdentity: 'guarded-account', baseDirectory, breakStale: true }),
    { code: 'account_lock_acquisition_busy_or_requires_review' });
  assert.match(await readFile(paths.acquireGuardPath, 'utf8'), /dead-guard/);
});

test('account state is private and symlink state/owner paths are refused', async t => {
  const baseDirectory = await temporary(t);
  const current = await acquireAccountRuntime({ accountIdentity: 'private-account', baseDirectory });
  if (process.platform !== 'win32') {
    assert.equal((await lstat(current.directory)).mode & 0o777, 0o700);
    assert.equal((await lstat(current.lockPath)).mode & 0o777, 0o600);
  }
  await current.release();
  if (process.platform === 'win32') return;
  const outside = join(baseDirectory, 'outside.json');
  await writeFile(outside, 'keep');
  await symlink(outside, current.lockPath);
  await assert.rejects(acquireAccountRuntime({ accountIdentity: 'private-account', baseDirectory, breakStale: true }),
    { code: 'account_lock_unreadable' });
  assert.equal(await readFile(outside, 'utf8'), 'keep');
  const alias = join(baseDirectory, 'alias');
  await symlink(current.directory, alias);
  await assert.rejects(acquireAccountRuntime({ accountIdentity: 'different-account', baseDirectory: alias }),
    { code: 'account_state_directory_unsafe' });
});
