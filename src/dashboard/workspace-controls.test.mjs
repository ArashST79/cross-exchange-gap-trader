import test from 'node:test';
import assert from 'node:assert/strict';
import { hourlyPreview, latestMarginReading, paperStartPayload } from './workspace-controls.js';
import { currentAccountDay, journalModel, tokyoDayStart } from './journal-model.mjs';
import { prepareRandomEntryHours, randomEntryHoursStatus } from '../live/random-entry-hours.mjs';

test('today shows only the verified account and rolls over at Tokyo midnight', () => {
  const key = 'b'.repeat(64), old = 'a'.repeat(64);
  const midnight = Date.parse('2026-11-28T15:00:00Z');
  const now = midnight + 80_000;
  const session = (id, accountKey, lastAt, props) => ({ id, accountKey, lastAt, venue: 'LBank', mode: 'live', ...props });
  const sessions = [session('before', key, midnight - 1), session('other', old, now), session('unknown', null, now),
    session('mixed', key, now, { mixedAccounts: true }), session('paper', key, now, { mode: 'paper' }),
    session('overnight', key, midnight + 10), session('current', key, now)];
  const signals = sessions.map(s => ({ session: s.id, at: s.lastAt }));
  signals.push({ session: 'overnight', at: midnight - 1 });
  const attempts = [...signals, { session: 'overnight', at: midnight - 10, timeline: [{ at: midnight + 25 }] }];
  const data = { sessions, signals, attempts };
  assert.equal(tokyoDayStart(midnight - 1), midnight - 86_400_000);
  assert.equal(tokyoDayStart(now), midnight);
  const view = currentAccountDay(data, key, now);
  assert.deepEqual(view.sessions.map(s => s.id), ['current', 'overnight']);
  assert.deepEqual(view.signals.map(s => s.at), [now, midnight + 10]);
  assert.deepEqual(view.attempts.map(a => a.activityAt), [now, midnight + 25, midnight + 10]);
  assert.equal(currentAccountDay(data, null, now).attempts.length, 0);
  assert.equal(currentAccountDay(data, key, midnight + 86_400_000).sessions.length, 0);
  assert.equal(currentAccountDay(data, old, now).sessions[0].id, 'other');
  assert.equal(data.attempts.length, 9);
});

test('paper form uses the same fixed notional and converts the displayed percentage exactly once', () => {
  assert.deepEqual(paperStartPayload(100, 0.06), {
    action: 'start', notionalUsdt: 100, feeRate: 0.0006, durationHours: 3,
  });
  for (const [size, fee] of [[NaN, 0.06], [0, 0.06], [100001, 0.06], [100, NaN], [100, -0.1], [100, 1.01]]) {
    assert.throws(() => paperStartPayload(size, fee));
  }
});

test('dashboard preview expands the actual persisted schedule into exactly20 active and4 idle hourly cells', () => {
  const at = Date.UTC(2026, 10, 29, 0, 12);
  const state = prepareRandomEntryHours(null, at, { activate: true });
  for (const time of [at, at + 3 * 3600000, at + 7 * 86400000]) {
    const status = randomEntryHoursStatus(time, state);
    const cells = hourlyPreview(status);
    assert.equal(cells.length, 24);
    assert.equal(cells.filter(cell => cell.active).length, 20);
    assert.equal(cells.filter(cell => !cell.active).length, 4);
    assert.equal(cells[0].start, status.cycleStart);
    assert.equal(cells.at(-1).end, status.cycleEnd);
  }
});

test('unavailable, incomplete or overlapping windows never display a fabricated schedule', () => {
  assert.deepEqual(hourlyPreview(null), []);
  assert.deepEqual(hourlyPreview({ cycleStart: 0, cycleEnd: 86400000, windows: [] }), []);
  const full = { start: 0, end: 86400000, active: true };
  assert.deepEqual(hourlyPreview({ cycleStart: 0, cycleEnd: 86400000, windows: [full, full] }), []);
});

test('a new account never inherits the previous account futures balance display', () => {
  const oldKey = 'a'.repeat(64), newKey = 'b'.repeat(64);
  const files = new Map([
    ['live-multi-orders-old.jsonl', { rows: [
      { event: 'account_safety_started', accountKey: oldKey, at: 1000 },
      { event: 'margin_balance_refreshed', balance: 180, at: 2000 },
    ] }],
    ['live-multi-orders-new.jsonl', { rows: [
      { event: 'account_safety_started', accountKey: newKey, at: 3000 },
      { event: 'margin_balance_refreshed', balance: 40, at: 4000 },
    ] }],
  ]);
  const sessions = journalModel(files).sessions;
  assert.equal(latestMarginReading(sessions, { accountKey: newKey }).usdt, 40);
  assert.equal(latestMarginReading(sessions, { accountKey: oldKey }).usdt, 180);
  assert.equal(latestMarginReading(sessions, { accountKey: 'c'.repeat(64) }), null);
  assert.equal(latestMarginReading(sessions, { switching: true }), null);
  assert.equal(latestMarginReading([{ accountKey: newKey, mixedAccounts: true, marginBalance: { usdt: 180, at: 1000 } }], { accountKey: newKey }), null);
});
