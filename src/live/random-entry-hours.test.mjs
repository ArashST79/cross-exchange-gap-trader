import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { entriesActive, entryScheduleStatus, makeEntryOverride } from './entry-hours.mjs';
import { initialActiveMs, prepareRandomEntryHours, randomCycleMs, randomEntriesActive,
  randomEntryHoursStatus, randomHourMs, readRandomEntryHours, saveRandomEntryHours,
  validateRandomEntryHours } from './random-entry-hours.mjs';

const epoch = Date.parse('2026-11-29T00:12:00Z');
const fixtureOptions = { makeSeed: () => 'a'.repeat(64), makeRevision: () => 'fixture-revision' };
const started = (at = epoch) => prepareRandomEntryHours(null, at, { ...fixtureOptions, activate: true });

test('saving a plan stays pending and first active three hours begin at the actual ready Start', () => {
  const pending = prepareRandomEntryHours(null, epoch, fixtureOptions);
  assert.equal(randomEntryHoursStatus(epoch, pending).state, 'pending_start');
  assert.equal(randomEntriesActive(epoch, pending), false);
  assert.equal(randomEntryHoursStatus(epoch, null).state, 'pending_start');
  const startAt = epoch + 10 * randomHourMs;
  const state = prepareRandomEntryHours(pending, startAt, { activate: true });
  assert.equal(state.startedAt, startAt);
  assert.equal(state.boostUntil, startAt + initialActiveMs);
  assert.equal(randomEntriesActive(startAt, state), true);
  assert.equal(randomEntriesActive(state.boostUntil - 1, state), true);
  assert.equal(randomEntryHoursStatus(state.boostUntil, state).state, 'scheduled');
  assert.equal(prepareRandomEntryHours(state, startAt + randomHourMs, { activate: true }), state);
});

test('the live signal clock can query the schedule between whole milliseconds', () => {
  const state = started();
  const idle = randomEntryHoursStatus(state.cycleAnchorAt, state).windows.find(window => !window.active);
  for (const [at, expected] of [
    [epoch - 0.25, false], [epoch + 0.25, true], [state.boostUntil - 0.25, true],
    [idle.start - 0.25, true], [idle.start + 0.25, false],
  ]) {
    assert.equal(entriesActive(at, null, null, state), expected);
    assert.equal(entryScheduleStatus(at, null, null, state).active, expected);
  }
  for (const at of [NaN, Infinity, -0.25, String(epoch)]) {
    assert.throws(() => randomEntriesActive(at, state), /invalid_random_entry_hours_time/);
    assert.throws(() => randomEntryHoursStatus(at, state), /invalid_random_entry_hours_time/);
  }
  assert.throws(() => started(epoch + 0.25), /invalid_random_entry_hours_time/);
});

test('every anchored 24-hour cycle has exactly twenty active and four idle hourly slots', () => {
  const state = started();
  const patterns = new Set();
  for (let cycle = 0; cycle < 100; cycle++) {
    const start = state.cycleAnchorAt + cycle * randomCycleMs;
    const hours = Array.from({ length: 24 }, (_, hour) => randomEntriesActive(start + hour * randomHourMs, state));
    assert.equal(hours.filter(Boolean).length, 20);
    assert.equal(hours.filter(active => !active).length, 4);
    patterns.add(hours.map(Number).join(''));
    const snapshot = randomEntryHoursStatus(start, state);
    assert.equal(snapshot.cycleStart, start);
    assert.equal(snapshot.cycleEnd, start + randomCycleMs);
    assert.equal(snapshot.windows.reduce((sum, window) => sum + window.end - window.start, 0), randomCycleMs);
    assert.equal(snapshot.windows.filter(window => window.active)
      .reduce((sum, window) => sum + window.end - window.start, 0), 20 * randomHourMs);
  }
  assert.ok(patterns.size > 90, 'separate cycle streams produce fresh draws, not one repeated daily schedule');
});

test('persisted restarts and future previews retain the same draw and never modify the saved file', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lbank-random-hours-'));
  try {
    const path = join(directory, 'random-entry-hours.json');
    const first = started();
    await saveRandomEntryHours(path, first);
    const original = await readFile(path, 'utf8');
    const restored = await readRandomEntryHours(path);
    for (const cycle of [0, 1, 10, 42, 1, 0]) {
      const at = first.cycleAnchorAt + cycle * randomCycleMs + 7 * randomHourMs;
      assert.deepEqual(randomEntryHoursStatus(at, restored), randomEntryHoursStatus(at, first));
    }
    assert.equal(prepareRandomEntryHours(restored, epoch + 6 * randomHourMs, { activate: true }), restored);
    assert.equal(await readFile(path, 'utf8'), original);
    if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('nextAt is the actual state transition across boost and cycle boundaries', () => {
  const state = started();
  for (const at of [epoch, state.boostUntil - 1, state.boostUntil,
    state.boostUntil + randomCycleMs - 1, state.boostUntil + randomCycleMs,
    state.boostUntil + 2 * randomCycleMs + 9 * randomHourMs]) {
    const status = randomEntryHoursStatus(at, state);
    assert.ok(status.nextAt > at);
    assert.equal(randomEntriesActive(status.nextAt - 1, state), status.active);
    assert.notEqual(randomEntriesActive(status.nextAt, state), status.active);
  }
  const status = randomEntryHoursStatus(epoch, state);
  const firstIdle = status.windows.find(window => !window.active);
  assert.equal(status.nextAt, firstIdle.start);
  if (status.windows[0].active) assert.ok(status.nextAt > state.boostUntil);
});

test('manual Idle overrides the active boost and expires at a real random-plan transition', () => {
  const state = started();
  const override = makeEntryOverride(false, epoch + randomHourMs, null, state);
  assert.equal(override.scheduleRevision, state.revision);
  assert.equal(entriesActive(epoch + randomHourMs, override, null, state), false);
  assert.equal(entryScheduleStatus(epoch + randomHourMs, override, null, state).overridden, true);
  assert.equal(entryScheduleStatus(epoch + randomHourMs, override, null, state).nextAt, override.until);
  assert.equal(entriesActive(override.until, override, null, state), true);
  assert.equal(entryScheduleStatus(override.until, override, null, state).overridden, false);
});

test('manual Active follows random hours rather than the legacy Toronto pattern', () => {
  const state = started();
  const idle = randomEntryHoursStatus(state.cycleAnchorAt, state).windows.find(window => !window.active);
  const at = idle.start + 100;
  const override = makeEntryOverride(true, at, null, state);
  assert.equal(entriesActive(at, null, null, state), false);
  assert.equal(entriesActive(at, override, null, state), true);
  assert.equal(randomEntriesActive(override.until - 1, state), true);
  assert.equal(randomEntriesActive(override.until, state), false);
});

test('an explicit active-next-three-hours command resets the clock; a stopped command waits for Start', () => {
  const initial = started();
  const at = initial.cycleAnchorAt + 8 * randomHourMs;
  const liveBoost = prepareRandomEntryHours(initial, at, { activate: true, boost: true });
  assert.equal(liveBoost.boostUntil, at + initialActiveMs);
  assert.notEqual(liveBoost.revision, initial.revision);
  assert.notEqual(liveBoost.seed, initial.seed);
  assert.equal(randomEntriesActive(at, liveBoost), true);
  const stoppedBoost = prepareRandomEntryHours(liveBoost, at + randomHourMs, { boost: true });
  assert.equal(stoppedBoost.startedAt, null);
  const startAt = at + 48 * randomHourMs;
  const resumed = prepareRandomEntryHours(stoppedBoost, startAt, { activate: true });
  assert.equal(resumed.boostUntil, startAt + initialActiveMs);
  const oldOverride = { active: false, until: startAt + 10 * randomHourMs, scheduleRevision: initial.revision };
  assert.equal(entriesActive(startAt, oldOverride, null, resumed), true);
});

test('disabling random hours restores daily hours; unrelated three-argument callers retain their behavior', () => {
  const disabled = prepareRandomEntryHours(started(), epoch, { enabled: false });
  for (let hour = 0; hour < 48; hour++) {
    const at = epoch + hour * randomHourMs;
    assert.equal(entriesActive(at, null, null, disabled), entriesActive(at));
  }
  assert.equal(randomEntryHoursStatus(epoch, disabled).state, 'disabled');
  assert.equal(entryScheduleStatus(epoch, null, null, disabled).timeZone, 'America/Toronto');
  assert.equal(entryScheduleStatus(epoch, null, null, null).state, 'pending_start');
  assert.equal(makeEntryOverride(true, epoch, null, null), null);
});

test('clock movement and leap-day windows retain exact durations and fail closed before the recorded start', () => {
  const at = Date.parse('2028-02-28T21:12:00Z');
  const state = started(at);
  assert.equal(randomEntriesActive(at - 1, state), false);
  assert.equal(randomEntryHoursStatus(at - 1, state).nextAt, at);
  assert.equal(state.boostUntil, Date.parse('2028-02-29T00:12:00Z'));
  const first = randomEntryHoursStatus(state.boostUntil, state);
  assert.equal(first.cycleEnd, Date.parse('2028-03-01T00:12:00Z'));
  assert.equal(first.timeZone, 'Asia/Tokyo');
});

test('missing plans are pending, while malformed persisted plans reject and public status does not expose the seed', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lbank-random-hours-'));
  try {
    const path = join(directory, 'plan.json');
    assert.equal(await readRandomEntryHours(path), null);
    const state = started();
    assert.ok(!JSON.stringify(randomEntryHoursStatus(epoch, state)).includes(state.seed));
    assert.ok(!JSON.stringify(entryScheduleStatus(epoch, null, null, state)).includes('seed'));
    for (const invalid of [null, {}, { ...state, seed: '' }, { ...state, enabled: 'yes' },
      { ...state, boostUntil: state.boostUntil + 1 }, { ...state, startedAt: null },
      { ...state, cycleAnchorAt: state.cycleAnchorAt + 1 }]) {
      assert.throws(() => validateRandomEntryHours(invalid));
      await writeFile(path, JSON.stringify(invalid));
      await assert.rejects(readRandomEntryHours(path));
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('the actual runner pre-send hook refuses a new entry when its active hour ends', async () => {
  const source = await readFile(new URL('../run-lbank-cycle.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('function assertEntryBeforeSend()');
  const end = source.indexOf('\nfunction trackActiveWork', start);
  assert.ok(start >= 0 && end > start);
  const state = started();
  const idle = randomEntryHoursStatus(state.cycleAnchorAt, state).windows.find(window => !window.active);
  let now = idle.start - 1;
  const context = vm.createContext({ Date: { now: () => now }, Error,
    shutdownPending: () => false, entriesActive, entryOverride: null,
    dailyEntrySchedule: null, randomEntryHours: state });
  vm.runInContext(source.slice(start, end), context);
  assert.doesNotThrow(() => context.assertEntryBeforeSend());
  now = idle.start;
  assert.throws(() => context.assertEntryBeforeSend(), error =>
    error.code === 'entry_hours_idle' && error.entryNotSent === true && error.definitive === true);
});
