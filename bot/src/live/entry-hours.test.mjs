import assert from 'node:assert/strict';
import test from 'node:test';
import { entriesActive, entryScheduleStatus, makeEntryOverride } from './entry-hours.mjs';

test('the agreed Toronto pattern allows exactly eleven local hours on a normal day', () => {
  const midnight = Date.parse('2026-11-20T05:00:00Z');
  const active = Array.from({ length: 24 }, (_, hour) => hour)
    .filter(hour => entriesActive(midnight + hour * 3_600_000));
  assert.deepEqual(active, [0, 1, 3, 4, 12, 13, 15, 16, 18, 20, 22]);
  assert.equal(entryScheduleStatus(midnight + 6 * 3_600_000).nextAt, midnight + 12 * 3_600_000);
  assert.equal(entryScheduleStatus(midnight + 18 * 3_600_000).nextAt, midnight + 19 * 3_600_000);
});

test('manual Active extends through the next active block, manual Idle through the next idle block', () => {
  const utc = time => Date.parse('2026-11-20T' + time + 'Z');
  const active = makeEntryOverride(true, utc('00:30:00')); // 7:30 PM Toronto
  assert.deepEqual(active, { active: true, until: utc('02:00:00') }); // 9 PM Toronto
  assert.equal(entriesActive(utc('01:30:00'), active), true);
  assert.equal(entriesActive(utc('02:00:00'), active), false);
  assert.equal(entryScheduleStatus(utc('00:30:00'), active).nextAt, utc('02:00:00'));
  const idle = makeEntryOverride(false, utc('01:30:00')); // 8:30 PM Toronto
  assert.deepEqual(idle, { active: false, until: utc('03:00:00') }); // 10 PM Toronto
  assert.equal(entriesActive(utc('02:30:00'), idle), false);
  assert.equal(entriesActive(utc('03:00:00'), idle), true);
  assert.equal(makeEntryOverride(true, utc('01:30:00')), null);
});

test('the repeated 1 AM hour stays active on the Toronto fall DST transition', () => {
  const status = entryScheduleStatus(Date.parse('2026-11-01T05:30:00Z'));
  assert.equal(status.active, true);
  assert.equal(status.nextAt, Date.parse('2026-11-01T07:00:00Z'));
});
