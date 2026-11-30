import test from 'node:test';
import assert from 'node:assert/strict';
import { journalModel } from './journal-model.mjs';

const model = rows => journalModel([['live-multi-orders-test.jsonl', { rows }]]).sessions[0];
const permission = (blocked, updatedAt) => ({ blocked, updatedAt,
  reason: blocked ? 'venue_account_restricted' : null });

test('dashboard shows a persisted startup restriction separately from fatal/exposure status', () => {
  const session = model([
    { event: 'account_safety_started', permission: permission(true, 100), at: 110 },
    { event: 'heartbeat', tradingState: 'managing', bookUpdates: 5, at: 120 },
    { event: 'flat_verified_recovery', hadExposure: true, at: 130 },
  ]);
  assert.equal(session.entryPermission.blocked, true);
  assert.equal(session.entryPermission.reason, 'venue_account_restricted');
  assert.equal(session.fatal, undefined);
  assert.equal(session.ended, false);
  assert.equal(session.heartbeat.state, 'managing');
});

test('dashboard sanitizes restriction evidence and does not clear it on ordinary feed updates', () => {
  const session = model([
    { event: 'venue_entry_restriction', ...permission(true, 200),
      details: { message: 'Account restricted token=secret-value' }, at: 200 },
    { event: 'feed_health', at: 220 },
  ]);
  assert.equal(session.entryPermission.blocked, true);
  assert.ok(!session.entryPermission.message.includes('secret-value'));
  assert.equal(session.heartbeat.at, 220);
  assert.equal(session.fatal, undefined);
});

test('an older allowed snapshot cannot erase a newer restriction in the dashboard', () => {
  const session = model([
    { event: 'venue_entry_restriction', ...permission(true, 200), at: 200 },
    { event: 'feed_health', venuePermission: permission(false, 100), at: 250 },
  ]);
  assert.equal(session.entryPermission.blocked, true);
  assert.equal(session.entryPermission.updatedAt, 200);
});

test('explicit reviewed and cleared events remove the displayed restriction', () => {
  for (const event of ['venue_entry_restriction_reviewed', 'venue_entry_restriction_cleared']) {
    const session = model([
      { event: 'venue_entry_restriction', ...permission(true, 200), at: 200 },
      { event, clearedAt: 300, at: 300 },
    ]);
    assert.equal(session.entryPermission.blocked, false);
    assert.equal(session.entryPermission.reason, null);
    assert.equal(session.entryPermission.message, null);
    assert.equal(session.fatal, undefined);
  }
});

test('a newer authoritative permission snapshot clears the displayed block', () => {
  const session = model([
    { event: 'venue_entry_restriction', ...permission(true, 200), at: 200 },
    { event: 'feed_health', venuePermission: permission(false, 350), at: 360 },
  ]);
  assert.equal(session.entryPermission.blocked, false);
  assert.equal(session.entryPermission.updatedAt, 350);
  assert.equal(session.heartbeat.at, 360);
});

test('invalid permission fields cannot imply that entries have become allowed', () => {
  const session = model([
    { event: 'venue_entry_restriction', ...permission(true, 200), at: 200 },
    { event: 'feed_health', venuePermission: { blocked: 'false', updatedAt: 400 }, at: 410 },
  ]);
  assert.equal(session.entryPermission.blocked, true);
});
