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
  catch (error) { return error?.code !== 'ESRCH'; }
}

export async function acquireLock(path, { pid = process.pid, now = Date.now(),
  breakStale = false, token = randomUUID() } = {}) {
  const body = JSON.stringify({ pid, token, startedAt: now });
  const create = async () => {
    const handle = await open(path, 'wx');
    try {
      await handle.writeFile(body);
      await handle.sync();
    } finally { await handle.close(); }
  };
  try {
    await create();
  } catch (error) {
    if (error?.code !== 'EEXIST') throw new LockError('lock_unavailable', error?.code ?? null);
    if (!breakStale) {
      const existing = await readFile(path, 'utf8').then(JSON.parse).catch(() => null);
      throw new LockError('lock_held', existing?.pid ?? null);
    }
    // Serialize stale recovery so another recovering caller cannot unlink a new lock.
    const recoveryPath = path + '.recovering';
    let recovery;
    try { recovery = await open(recoveryPath, 'wx'); }
    catch (error) { throw new LockError(error.code === 'EEXIST' ? 'lock_held' : 'lock_unavailable'); }
    try {
      const missing = Symbol('missing lock');
      const existing = await readFile(path, 'utf8').then(JSON.parse).catch(error => {
        if (error.code === 'ENOENT') return missing;
        throw new LockError('lock_held');
      });
      if (existing !== missing) {
        if (!Number.isInteger(existing?.pid) || existing.pid <= 0 ||
            typeof existing.token !== 'string' || !existing.token || alive(existing.pid)) {
          throw new LockError('lock_held', existing?.pid ?? null);
        }
        try { await unlink(path); }
        catch (error) { if (error.code !== 'ENOENT') throw new LockError('lock_unavailable', error.code); }
      }
      try { await create(); }
      catch (error) { throw new LockError(error.code === 'EEXIST' ? 'lock_held' : 'lock_unavailable'); }
    } finally {
      await recovery.close();
      await unlink(recoveryPath);
    }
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
