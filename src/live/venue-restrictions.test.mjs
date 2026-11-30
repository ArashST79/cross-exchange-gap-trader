import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { classifyVenueResponse, openVenueRestrictionGuard, sanitizeVenueMessage } from './venue-restrictions.mjs';

const restricted = { status: 200, code: 1234, message: 'Your account is restricted due to risk control.' };
const flat = { flat: true, openOrderCount: 0, positionQuantity: 0 };
const accountKey = 'anonymous-account-a';
async function temporary(t) {
  const dir = await mkdtemp(join(tmpdir(), 'venue-permission-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'restriction.json');
}

test('restriction classification distinguishes throttling, account restrictions, authentication and ordinary refusals', () => {
  for (const [response, category, blocked] of [
    [{ status: 200, code: 200, message: 'Success' }, 'success', false],
    [{ status: 429, code: 429, message: 'Too many requests' }, 'rate_limit', false],
    [{ status: 200, code: 12, message: 'API rate limit exceeded' }, 'rate_limit', false],
    [{ status: 503, message: 'Service unavailable' }, 'temporary', false],
    [restricted, 'account_restriction', true],
    [{ status: 200, code: 200, message: 'Account restricted for risk control' }, 'account_restriction', true],
    [{ status: 200, code: 200, message: 'Session expired' }, 'authentication', true],
    [{ status: 403, code: 200, message: 'Forbidden' }, 'access', true],
    [{ status: 401, message: 'Authentication required' }, 'authentication', true],
    [{ reason: 'account_identity_changed_before_send' }, 'authentication', true],
    [{ reason: 'account_authentication_missing_before_send' }, 'authentication', true],
    [{ status: 200, code: 18, message: 'Session expired' }, 'authentication', true],
    [{ status: 200, code: 18, message: 'token: expired' }, 'authentication', true],
    [{ status: 403, message: 'Forbidden' }, 'access', true],
    [{ status: 200, code: 18, message: 'Insufficient trading permission' }, 'permission', true],
    [{ status: 200, code: 18, message: 'Contract is close-only' }, 'permission', true],
    [{ status: 200, code: 18, message: 'Risk limit exceeded; quantity too large' }, 'order_rejection', false],
    [{ status: 200, code: 2020024 }, 'order_rejection', false], // Do not import V3 codes into the browser adapter.
    [{ status: 200, code: 18, message: 'Invalid quantity' }, 'order_rejection', false],
  ]) {
    const classified = classifyVenueResponse(response);
    assert.equal(classified.category, category, JSON.stringify(response));
    assert.equal(classified.blocksEntries, blocked, JSON.stringify(response));
  }
});

test('message evidence is sanitized without retaining raw response bodies', () => {
  const message = 'Account restricted token=secret123 "password":"secret456" ' +
    'Authorization: Bearer abcdefghijklmnopqrstuvwxyz user@example.com 127.0.0.1 UID=123456789';
  const safe = sanitizeVenueMessage(message);
  for (const value of ['secret123', 'secret456', 'abcdefghijklmnopqrstuvwxyz', 'user@example.com', '127.0.0.1', '123456789']) {
    assert.ok(!safe.includes(value), value);
  }
  assert.match(safe, /Account restricted/);
  assert.equal(classifyVenueResponse({ status: 400, code: 99, data: { token: 'private' } }).message, null);
});

test('restrictions latch immediately, persist across restarts and do not clear on successful responses', async t => {
  const path = await temporary(t), journal = [];
  const guard = await openVenueRestrictionGuard({ path, accountKey, journal: async row => journal.push(row) });
  assert.equal(guard.canEnter(), true);
  const observing = guard.observe(restricted, { path: '/cfd/orders?token=not-stored', method: 'POST', token: 'not-stored' });
  assert.equal(guard.canEnter(), false);
  assert.throws(() => guard.assertCanOpen(), error => error.definitive === true && error.entryNotSent === true);
  await observing;
  await guard.observe({ status: 200, code: 200, data: flat });
  await guard.observe(restricted);
  assert.equal(guard.canEnter(), false);
  assert.equal(journal.length, 1, 'repeat refusals do not repeatedly write/journal the same latch');
  const saved = await readFile(path, 'utf8');
  assert.ok(!saved.includes('not-stored'));
  assert.equal(JSON.parse(saved).details.path, '/cfd/orders');
  const reopened = await openVenueRestrictionGuard({ path, accountKey });
  assert.equal(reopened.canEnter(), false);
  assert.equal(reopened.reason, 'venue_account_restricted');
});

test('rate limits and ordinary business refusals do not create a persistent permission block', async t => {
  const guard = await openVenueRestrictionGuard({ path: await temporary(t), accountKey });
  await guard.observe({ status: 429, code: 429 });
  await guard.observe({ status: 200, code: 100, message: 'Invalid quantity' });
  assert.equal(guard.canEnter(), true);
});

test('corrupt state and account mismatch fail closed for entries', async t => {
  const path = await temporary(t);
  await writeFile(path, '{incomplete');
  const corrupt = await openVenueRestrictionGuard({ path, accountKey });
  assert.equal(corrupt.canEnter(), false);
  assert.equal(corrupt.reason, 'venue_restriction_storage_unreadable');
  await corrupt.clear({ reviewed: true, account: flat, verifiedAt: Date.now() });
  const otherAccount = await openVenueRestrictionGuard({ path, accountKey: 'anonymous-account-b' });
  assert.equal(otherAccount.canEnter(), false);
  assert.equal(otherAccount.reason, 'venue_restriction_account_mismatch');
});

test('clear requires explicit review and fresh zero-exposure verification', async t => {
  const path = await temporary(t), now = 10_000;
  const guard = await openVenueRestrictionGuard({ path, accountKey, now: () => now });
  await guard.observe(restricted);
  await assert.rejects(guard.clear({ account: flat, verifiedAt: now }), /review_required/);
  await assert.rejects(guard.clear({ reviewed: true, account: { ...flat, openOrderCount: 1 }, verifiedAt: now }), /requires_flat/);
  await assert.rejects(guard.clear({ reviewed: true, account: { ...flat, positionQuantity: 1 }, verifiedAt: now }), /requires_flat/);
  await assert.rejects(guard.clear({ reviewed: true, account: flat }), /fresh_verification/);
  await assert.rejects(guard.clear({ reviewed: true, account: flat, verifiedAt: now + 1 }), /fresh_verification/);
  await assert.rejects(guard.clear({ reviewed: true, account: flat, verifiedAt: now - 10_001 }), /fresh_verification/);
  assert.equal(guard.canEnter(), false);
  await guard.clear({ reviewed: true, account: flat, verifiedAt: now, note: 'Reviewed with support' });
  assert.equal(guard.canEnter(), true);
  assert.equal((await openVenueRestrictionGuard({ path, accountKey })).canEnter(), true);
});

test('a fresh restriction racing an operator clearance leaves entries blocked', async t => {
  const path = await temporary(t);
  const guard = await openVenueRestrictionGuard({ path, accountKey });
  await guard.observe(restricted);
  let release;
  guard.pendingWrite = new Promise(resolve => { release = resolve; });
  const clearing = guard.clear({ reviewed: true, account: flat, verifiedAt: Date.now() });
  assert.equal(guard.canEnter(), false);
  const observation = guard.observe({ status: 401, message: 'Authentication required' });
  release();
  await assert.rejects(clearing, /changed_during_clear/);
  await observation;
  assert.equal(guard.canEnter(), false);
  assert.equal((await openVenueRestrictionGuard({ path, accountKey })).canEnter(), false);
});

test('persistence failure keeps the in-memory entry block in force', async t => {
  const path = await temporary(t);
  await writeFile(path, 'parent-is-file');
  const guard = await openVenueRestrictionGuard({ path: join(path, 'restriction.json'), accountKey });
  assert.equal(guard.canEnter(), false);
  await assert.rejects(guard.clear({ reviewed: true, account: flat, verifiedAt: Date.now() }), /storage_failed/);
  assert.equal(guard.canEnter(), false);
});
