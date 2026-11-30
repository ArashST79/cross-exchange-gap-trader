// Exclusive process lock for the live dispatcher.
// A stale lock is only broken when the caller explicitly asks for it.
import { open, readFile, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

export class LockError extends Error {
  constructor(code, detail = null) {
    super(code);
    this.name = 'LockError';
    this.code = code;
    this.detail = detail;
  }
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code === 'EPERM'; }
}

export async function acquireLock(path, { pid = process.pid, now = Date.now(),
  breakStale = false, token = randomUUID(), metadata = null } = {}) {
  // Extra non-secret owner metadata is used by the account-scoped lock. Core
  // ownership fields cannot be overridden by callers' metadata.
  const body = JSON.stringify({ ...metadata, pid, token, startedAt: now });
  const create = async () => {
    const handle = await open(path, 'wx', 0o600);
    try {
      await handle.writeFile(body);
      await handle.sync();
    } finally { await handle.close(); }
  };
  try {
    await create();
  } catch (error) {
    if (error?.code !== 'EEXIST') throw new LockError('lock_unavailable', error?.code ?? null);
    let existing = null;
    try { existing = JSON.parse(await readFile(path, 'utf8')); } catch { /* unreadable lock is still a lock */ }
    const heldBy = existing && alive(Number(existing.pid));
    if (!breakStale || heldBy) throw new LockError('lock_held', existing?.pid ?? null);
    // Only break a lock whose recorded owner is not running.
    try { await unlink(path); } catch (unlinkError) { throw new LockError('lock_unavailable', unlinkError?.code ?? null); }
    try { await create(); }
    catch (retryError) { throw new LockError(retryError?.code === 'EEXIST' ? 'lock_held' : 'lock_unavailable'); }
  }
  let released = false;
  return {
    path, token, pid,
    async release() {
      if (released) return false;
      released = true;
      let existing = null;
      try { existing = JSON.parse(await readFile(path, 'utf8')); } catch { return false; }
      if (existing?.token !== token) return false;
      try { await unlink(path); return true; } catch { return false; }
    },
  };
}
