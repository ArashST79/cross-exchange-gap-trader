// Account-scoped coordination and observations. This does not approve a trading
// strategy, change its parameters, or remove any exchange-side restriction.
import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { acquireAccountRuntime } from './account-runtime.mjs';
import { openVenueRestrictionGuard } from './venue-restrictions.mjs';
import { OperationalDiagnostics } from './operational-diagnostics.mjs';

async function sourceVersion() {
  const packageInfo = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
  const hash = createHash('sha256');
  for (const path of ['../strategy.mjs', '../run-lbank-cycle.mjs', '../run-lbank-live.mjs', './shutdown-coordinator.mjs', './lbank-broker.mjs',
    '../lbank/lbank-lib.mjs', './entry-hours.mjs', './random-entry-hours.mjs',
    './lbank-transport.mjs', './request-scheduler.mjs', './venue-restrictions.mjs',
    './account-runtime.mjs', './operational-diagnostics.mjs', './account-safety.mjs']) {
    hash.update(path).update(await readFile(new URL(path, import.meta.url)));
  }
  return { version: packageInfo.version, codeHash: hash.digest('hex') };
}

export async function attachAccountSafety({ transport, journal = async () => {},
  runtimeOptions = {}, settings = {}, now = Date.now, versionInfo = null,
  expectedAccountKey = process.env.LBANK_EXPECTED_ACCOUNT_KEY || null } = {}) {
  const accountIdentity = await transport.accountIdentity();
  const runtime = await acquireAccountRuntime({ ...runtimeOptions, accountIdentity });
  let flushChain = Promise.resolve();
  let closePromise = null;
  const pendingObservations = new Set();
  try {
    if (expectedAccountKey !== null && (!/^[a-f0-9]{64}$/.test(expectedAccountKey) ||
        expectedAccountKey !== runtime.accountKey)) throw Error('account_login_confirmation_mismatch');
    const guard = await openVenueRestrictionGuard({ path: runtime.restrictionPath,
      accountKey: runtime.accountKey, now,
      journal: row => journal({ ...row, accountKey: runtime.accountKey }) });
    const version = versionInfo ?? await sourceVersion();
    const diagnostics = new OperationalDiagnostics({ ...version, accountKey: runtime.accountKey, settings, now });
    const snapshotPath = join(runtime.directory, 'operational-status.json');
    const observeResponse = async event => {
      // Explicit refusals are latched before recovery sees the response.
      const classification = await guard.observe(event, { path: event.path, method: event.method });
      diagnostics.observeVenue(event);
      if (classification.category !== 'success') {
        const path = typeof event.path === 'string' ? event.path.split(/[?#]/)[0] : null;
        await journal({ event: 'venue_response_diagnostic', accountKey: runtime.accountKey,
          path: path && /^\/[A-Za-z0-9_./-]{1,160}$/.test(path) ? path : null,
          method: ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH'].includes(event.method) ? event.method : null,
          attempt: Number.isInteger(event.attempt) && event.attempt > 0 ? event.attempt : null,
          status: classification.status, code: classification.code, category: classification.category,
          message: classification.message,
          requestId: typeof event.requestId === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(event.requestId) ? event.requestId : null,
          retryAfterMs: Number.isFinite(event.retryAfterMs) && event.retryAfterMs >= 0 ? event.retryAfterMs : null, at: now() });
      }
    };
    transport.setObserver(event => {
      const work = observeResponse(event);
      pendingObservations.add(work);
      const settled = () => pendingObservations.delete(work);
      work.then(settled, settled);
      return work;
    });
    const snapshot = () => ({ ...diagnostics.snapshot(), permission: guard.snapshot() });
    const flush = () => {
      const data = JSON.stringify(snapshot(), null, 2) + '\n';
      flushChain = flushChain.catch(() => {}).then(async () => {
        const temporary = snapshotPath + '.' + randomUUID() + '.tmp';
        try {
          await writeFile(temporary, data, { flag: 'wx', mode: 0o600 });
          await rename(temporary, snapshotPath);
        } finally { await unlink(temporary).catch(() => {}); }
      });
      return flushChain;
    };
    await journal({ event: 'account_safety_started', accountKey: runtime.accountKey, ...version,
      permission: guard.snapshot(), accountLockScope: 'same_host_shared_state_directory', at: now() });
    await flush();
    return { runtime, guard, diagnostics, snapshotPath, snapshot, flush,
      close() {
        if (!closePromise) closePromise = (async () => {
          // Callers stop/drain the transport first. Keep the account lock until
          // already-entered observation callbacks and the last snapshot finish.
          try {
            await Promise.allSettled([...pendingObservations]);
            await flush();
          } finally {
            try { transport.setObserver(null); }
            finally { await runtime.release(); }
          }
        })();
        return closePromise;
      } };
  } catch (error) {
    try { transport.setObserver(null); }
    finally { await runtime.release(); }
    throw error;
  }
}
