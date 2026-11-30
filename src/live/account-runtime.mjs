// Shared state for one LBank account on one host. This deliberately lives
// outside a checkout/runtime directory, so a second copy cannot bypass the
// writer lock by choosing another journal folder. It is not a distributed
// lock: all processes must use the same OS user and state directory.
import { createHash } from 'node:crypto';
import { mkdir, lstat, readFile, realpath } from 'node:fs/promises';
import { homedir, hostname as hostName } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { acquireLock } from './lock.mjs';

export class AccountRuntimeError extends Error {
  constructor(code) {
    super(code);
    this.name = 'AccountRuntimeError';
    this.code = code;
  }
}

export function defaultAccountStateDirectory({ env = process.env,
  homeDirectory = homedir(), platform = process.platform } = {}) {
  if (env.LBANK_ACCOUNT_STATE_DIR) {
    if (!isAbsolute(env.LBANK_ACCOUNT_STATE_DIR)) {
      throw new AccountRuntimeError('account_state_directory_must_be_absolute');
    }
    return resolve(env.LBANK_ACCOUNT_STATE_DIR);
  }
  const stateHome = platform === 'win32'
    ? (env.LOCALAPPDATA && isAbsolute(env.LOCALAPPDATA) ? env.LOCALAPPDATA : join(homeDirectory, 'AppData', 'Local'))
    : platform === 'darwin' ? join(homeDirectory, 'Library', 'Application Support')
      : (env.XDG_STATE_HOME && isAbsolute(env.XDG_STATE_HOME) ? env.XDG_STATE_HOME : join(homeDirectory, '.local', 'state'));
  return join(stateHome, 'cross-exchange-gap-trader', 'lbank');
}

export function accountRuntimePaths({ accountIdentity, baseDirectory,
  env = process.env, homeDirectory = homedir(), platform = process.platform } = {}) {
  // Identity comes from the authenticated transport. Never fall back to a
  // device ID, session token, random value or a caller's account nickname.
  const identity = typeof accountIdentity === 'number' && Number.isSafeInteger(accountIdentity) && accountIdentity > 0
    ? String(accountIdentity) : accountIdentity;
  if (typeof identity !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(identity)) {
    throw new AccountRuntimeError('account_identity_unavailable');
  }
  const base = baseDirectory ?? defaultAccountStateDirectory({ env, homeDirectory, platform });
  if (typeof base !== 'string' || !isAbsolute(base)) {
    throw new AccountRuntimeError('account_state_directory_must_be_absolute');
  }
  const accountKey = createHash('sha256').update('lbank:account:' + identity).digest('hex');
  const directory = join(resolve(base), 'accounts', accountKey);
  return {
    accountKey, baseDirectory: resolve(base), directory,
    lockPath: join(directory, 'writer.lock'),
    acquireGuardPath: join(directory, 'writer-acquire.lock'),
    restrictionPath: join(directory, 'venue-restrictions.json'),
    telemetryPath: join(directory, 'account-events.jsonl'),
  };
}

async function privateDirectory(path) {
  try {
    await mkdir(path, { recursive: true, mode: 0o700 });
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new AccountRuntimeError('account_state_directory_unsafe');
    }
    if (process.platform !== 'win32' &&
        ((typeof process.getuid === 'function' && info.uid !== process.getuid()) || (info.mode & 0o077) !== 0)) {
      throw new AccountRuntimeError('account_state_directory_not_private');
    }
  } catch (error) {
    if (error instanceof AccountRuntimeError) throw error;
    throw new AccountRuntimeError('account_state_directory_unavailable');
  }
}

async function ownerAt(path) {
  let info;
  try { info = await lstat(path); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new AccountRuntimeError('account_lock_unreadable');
  }
  if (!info.isFile() || info.isSymbolicLink() || info.size > 4096) {
    throw new AccountRuntimeError('account_lock_unreadable');
  }
  try {
    const owner = JSON.parse(await readFile(path, 'utf8'));
    if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0 ||
        typeof owner.hostname !== 'string' || !owner.hostname ||
        typeof owner.token !== 'string' || !owner.token ||
        owner.schema !== 1) throw new Error('invalid');
    return owner;
  } catch { throw new AccountRuntimeError('account_lock_unreadable'); }
}

function processStatus(pid) {
  try { process.kill(pid, 0); return 'alive'; }
  catch (error) { return error.code === 'ESRCH' ? 'dead' : 'unknown'; }
}

export async function acquireAccountRuntime({ accountIdentity, baseDirectory,
  env = process.env, homeDirectory = homedir(), platform = process.platform,
  breakStale = false, now = Date.now(), hostname = hostName() } = {}) {
  let paths = accountRuntimePaths({ accountIdentity, baseDirectory, env, homeDirectory, platform });
  await privateDirectory(paths.baseDirectory);
  // Canonicalize any OS-level parent aliases without accepting a symlink at
  // the chosen state directory itself.
  const canonicalBase = await realpath(paths.baseDirectory);
  paths = accountRuntimePaths({ accountIdentity, baseDirectory: canonicalBase });
  await privateDirectory(join(paths.baseDirectory, 'accounts'));
  await privateDirectory(paths.directory);
  const metadata = { schema: 1, hostname, purpose: 'lbank-account-writer' };
  let guard;
  try {
    guard = await acquireLock(paths.acquireGuardPath, { now,
      metadata: { ...metadata, purpose: 'lbank-account-lock-acquisition' } });
  } catch {
    // Never automatically remove an acquisition guard, even with breakStale.
    // It may be another process currently replacing a dead-owner lock. A guard
    // left by a crash requires manual review with all account writers stopped.
    throw new AccountRuntimeError('account_lock_acquisition_busy_or_requires_review');
  }
  let lock;
  try {
    const owner = await ownerAt(paths.lockPath);
    if (owner !== null) {
      if (owner.hostname !== hostname) throw new AccountRuntimeError('account_lock_host_mismatch');
      const status = processStatus(owner.pid);
      if (status !== 'dead') throw new AccountRuntimeError('account_writer_already_running_or_unverified');
      if (breakStale !== true) throw new AccountRuntimeError('account_writer_stale_lock_requires_review');
    }
    // Every cooperating writer holds the same acquisition guard. Therefore
    // verified stale removal + exclusive creation cannot race another start.
    lock = await acquireLock(paths.lockPath, { now, metadata, breakStale: owner !== null });
  } catch (error) {
    if (error instanceof AccountRuntimeError) throw error;
    throw new AccountRuntimeError('account_writer_lock_unavailable');
  } finally {
    await guard.release();
  }
  return { ...paths, lock, release: () => lock.release() };
}
