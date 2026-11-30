import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { attachAccountSafety } from './account-safety.mjs';

const versionInfo = { version: 'offline-test', codeHash: 'b'.repeat(64) };
class FakeTransport {
  constructor(identity = 'test-account-123') { this.identity = identity; this.observer = null; }
  async accountIdentity() {
    if (!this.identity) throw Error('account_identity_unavailable');
    return this.identity;
  }
  setObserver(observer) { this.observer = observer; }
  async respond(event) { await this.observer?.(event); return event; }
}
async function fixture(t, options = {}) {
  const baseDirectory = await mkdtemp(join(tmpdir(), 'lbank-safety-integration-'));
  t.after(() => rm(baseDirectory, { recursive: true, force: true }));
  const transport = new FakeTransport();
  const start = (newTransport = transport, extra = {}) => attachAccountSafety({ transport: newTransport,
    runtimeOptions: { baseDirectory }, versionInfo, ...options, ...extra });
  return { baseDirectory, transport, start };
}

test('account restriction is durable before the transport returns and remains blocked on restart', async t => {
  let releaseJournal, reachedJournal;
  const journalReady = new Promise(resolve => { reachedJournal = resolve; });
  const journalWait = new Promise(resolve => { releaseJournal = resolve; });
  const { transport, start } = await fixture(t, { journal: async row => {
    if (row.event === 'venue_response_diagnostic') { reachedJournal(); await journalWait; }
  } });
  const safety = await start();
  let completed = false;
  const request = transport.respond({ path: '/cfd/cff/v1/SendOrderInsert', method: 'POST', status: 200,
    code: 123, message: 'Your account is restricted due to risk control.', at: Date.now() })
    .then(() => { completed = true; });
  assert.equal(safety.guard.canEnter(), false);
  await journalReady;
  assert.equal(completed, false);
  assert.equal(JSON.parse(await readFile(safety.runtime.restrictionPath, 'utf8')).blocked, true);
  releaseJournal(); await request;
  await safety.close();
  const second = await start(new FakeTransport(), { journal: async () => {} });
  assert.equal(second.guard.canEnter(), false);
  assert.equal(second.guard.reason, 'venue_account_restricted');
  await second.close();
});

test('concurrent attachment for the same account has a single writer, and cleanup releases observer and lock', async t => {
  const { transport, start } = await fixture(t);
  const otherTransport = new FakeTransport();
  const attempts = await Promise.allSettled([start(transport), start(otherTransport)]);
  const success = attempts.find(item => item.status === 'fulfilled');
  assert.equal(attempts.filter(item => item.status === 'fulfilled').length, 1);
  const winner = success.value;
  const winnerTransport = attempts[0].status === 'fulfilled' ? transport : otherTransport;
  await winner.close();
  assert.equal(winnerTransport.observer, null);
  await assert.rejects(readFile(winner.runtime.lockPath), error => error.code === 'ENOENT');
  const restarted = await start(new FakeTransport());
  await restarted.close();
});

test('diagnostic snapshots and journal rows retain useful reasons without raw bodies, tokens or query strings', async t => {
  const rows = [];
  const { transport, start } = await fixture(t, { journal: async row => rows.push(row),
    settings: { jumpThresholdBps: 100, token: 'setting-secret' } });
  const safety = await start();
  await transport.respond({ path: '/cfd/query/v1.0/Order?token=query-secret', method: 'GET', status: 403,
    message: 'Forbidden token=message-secret', requestId: 'token=request-secret',
    body: 'body-secret', data: { token: 'data-secret' }, headers: { cookie: 'cookie-secret' } });
  await safety.flush();
  const output = JSON.stringify(rows) + await readFile(safety.snapshotPath, 'utf8') +
    await readFile(safety.runtime.restrictionPath, 'utf8');
  for (const secret of ['setting-secret', 'query-secret', 'message-secret', 'request-secret', 'body-secret', 'data-secret', 'cookie-secret']) {
    assert.equal(output.includes(secret), false, secret);
  }
  assert.match(output, /Forbidden/);
  assert.match(output, /venue_access_denied/);
  await safety.close();
});

test('rate limits are observed but do not create a persistent permission block', async t => {
  const { transport, start } = await fixture(t);
  const safety = await start();
  await transport.respond({ path: '/cfd/query/v1.0/Order', method: 'GET', status: 429,
    code: 429, message: 'Too many requests', retryAfterMs: 1000 });
  assert.equal(safety.guard.canEnter(), true);
  assert.equal(safety.snapshot().requests.byCategory.rate_limit, 1);
  await safety.close();
  const again = await start(new FakeTransport());
  assert.equal(again.guard.canEnter(), true);
  await again.close();
});

test('missing identity fails closed before attaching observers or creating account state', async t => {
  const { baseDirectory, start } = await fixture(t);
  const transport = new FakeTransport(null);
  await assert.rejects(start(transport), /account_identity_unavailable/);
  assert.equal(transport.observer, null);
  assert.deepEqual(await readdir(baseDirectory), []);
});

test('startup journal failure detaches the observer and does not leak the account writer lock', async t => {
  const { transport, start } = await fixture(t);
  await assert.rejects(start(transport, { journal: async () => { throw Error('test_journal_failed'); } }), /test_journal_failed/);
  assert.equal(transport.observer, null);
  const again = await start(new FakeTransport());
  await again.close();
});

test('snapshot write failure during close still detaches observers and releases the account lock', async t => {
  const { transport, start } = await fixture(t);
  const safety = await start();
  await rm(safety.snapshotPath);
  await mkdir(safety.snapshotPath);
  await assert.rejects(safety.close());
  assert.equal(transport.observer, null);
  await assert.rejects(readFile(safety.runtime.lockPath), error => error.code === 'ENOENT');
  await rm(safety.snapshotPath, { recursive: true });
  const again = await start(new FakeTransport());
  await again.close();
});

test('close waits for an entered response observer before releasing the account writer lock', async t => {
  let releaseJournal, reachedJournal;
  const journalReady = new Promise(resolve => { reachedJournal = resolve; });
  const journalWait = new Promise(resolve => { releaseJournal = resolve; });
  t.after(() => releaseJournal());
  const { transport, start } = await fixture(t, { journal: async row => {
    if (row.event === 'venue_response_diagnostic') { reachedJournal(); await journalWait; }
  } });
  const safety = await start();
  const request = transport.respond({ path: '/cfd/query/v1.0/Order', method: 'GET',
    status: 429, message: 'Too many requests' });
  await journalReady;
  const closing = safety.close();
  assert.equal(safety.close(), closing);
  await assert.rejects(start(new FakeTransport()));
  assert.equal(typeof transport.observer, 'function');
  releaseJournal();
  await request;
  await closing;
  assert.equal(transport.observer, null);
  const again = await start(new FakeTransport(), { journal: async () => {} });
  await again.close();
});

test('confirmed account identity is enforced before observer setup and releases a mismatched writer lock', async t => {
  const { transport, start } = await fixture(t);
  await assert.rejects(start(transport, { expectedAccountKey: '0'.repeat(64) }), /account_login_confirmation_mismatch/);
  assert.equal(transport.observer, null);
  const correct = await start(new FakeTransport());
  const key = correct.runtime.accountKey;
  await correct.close();
  const matching = await start(new FakeTransport(), { expectedAccountKey: key });
  await matching.close();
  await assert.rejects(start(new FakeTransport(), { expectedAccountKey: 'invalid' }), /account_login_confirmation_mismatch/);
});
