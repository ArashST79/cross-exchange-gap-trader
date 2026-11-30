import { readFile } from 'node:fs/promises';
import { dailyMinuteStates, defaultDailySchedule, validateDailySchedule } from './daily-entry-schedule.mjs';
import { randomEntriesActive, randomEntryHoursStatus } from './random-entry-hours.mjs';

export const entryTimeZone = 'America/Toronto';
export const entryOverrideFile = 'entry-hours-override.json';
export const entryScheduleFile = 'entry-hours-schedule.json';
const hourMs = 60 * 60_000;
const minuteMs = 60_000;
const legacySchedule = defaultDailySchedule();
const compiled = new WeakMap();
function plan(schedule) {
  schedule ??= legacySchedule;
  if (!compiled.has(schedule)) compiled.set(schedule, {
    minutes: dailyMinuteStates(schedule),
    formatter: new Intl.DateTimeFormat('en-GB', { timeZone: schedule.timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }),
    cachedMinute: null,
  });
  return compiled.get(schedule);
}
function scheduledState(at, schedule) {
  const p = plan(schedule), minute = Math.floor(at / minuteMs);
  if (p.cachedMinute !== minute) {
    const [hour, min] = p.formatter.format(at).split(':').map(Number);
    p.current = p.minutes[hour * 60 + min];
    p.cachedMinute = minute;
  }
  return p.current;
}
// The fourth argument is opt-in: other venues retain the existing daily hours.
// Explicit null means LBank's new random plan has not been started yet.
const usesRandom = randomSchedule => randomSchedule !== undefined && randomSchedule?.enabled !== false;
const overrideApplies = (at, override, schedule, randomSchedule) => Boolean(override && at < override.until &&
  (usesRandom(randomSchedule)
    ? typeof randomSchedule?.revision === 'string' && override.scheduleRevision === randomSchedule.revision
    : override.scheduleRevision === schedule?.revision));

export function entriesActive(at = Date.now(), override = null, schedule = null, randomSchedule = undefined) {
  return overrideApplies(at, override, schedule, randomSchedule) ? override.active :
    usesRandom(randomSchedule) ? randomEntriesActive(at, randomSchedule) : scheduledState(at, schedule).active;
}

export function entryScheduleStatus(at = Date.now(), override = null, schedule = null, randomSchedule = undefined) {
  const overridden = overrideApplies(at, override, schedule, randomSchedule);
  const active = entriesActive(at, override, schedule, randomSchedule);
  if (usesRandom(randomSchedule)) {
    const status = randomEntryHoursStatus(at, randomSchedule);
    return { ...status, active, overridden, nextAt: overridden ? override.until : status.nextAt };
  }
  const p = plan(schedule), minute = Math.floor(at / minuteMs);
  let nextAt = overridden ? override.until : null;
  if (!overridden) {
    if (p.statusMinute !== minute) {
      p.nextAt = null;
      // Bounded search also covers DST days and schedules with no active minutes.
      for (let candidate = (minute + 1) * minuteMs; candidate <= at + 49 * hourMs; candidate += minuteMs) {
        if (scheduledState(candidate, schedule).active !== active) { p.nextAt = candidate; break; }
      }
      p.statusMinute = minute;
    }
    nextAt = p.nextAt;
  }
  return { active, nextAt, timeZone: schedule?.timeZone ?? entryTimeZone, overridden };
}

export function makeEntryOverride(active, at = Date.now(), dailySchedule = null, randomSchedule = undefined) {
  if (usesRandom(randomSchedule) && randomSchedule?.startedAt == null) return null;
  const status = entryScheduleStatus(at, null, dailySchedule, randomSchedule);
  if (active === status.active) return null;
  const matchingBlock = status.nextAt === null ? null : entryScheduleStatus(status.nextAt, null, dailySchedule, randomSchedule);
  const revision = usesRandom(randomSchedule) ? randomSchedule?.revision : dailySchedule?.revision;
  return { active, until: matchingBlock?.nextAt ?? at + 24 * hourMs,
    ...(revision ? { scheduleRevision: revision } : {}) };
}

export async function readEntrySchedule(path) {
  try { return validateDailySchedule(JSON.parse(await readFile(path, 'utf8'))); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export async function readEntryOverride(path) {
  let override;
  try { override = JSON.parse(await readFile(path, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (override === null) return null;
  if (typeof override?.active !== 'boolean' || !Number.isSafeInteger(override.until)) {
    throw new Error('Invalid entry-hours override');
  }
  return override;
}
