import { readFile } from 'node:fs/promises';

export const entryTimeZone = 'America/Toronto';
export const entryOverrideFile = 'entry-hours-override.json';
const hourMs = 60 * 60_000;
const hourInToronto = new Intl.DateTimeFormat('en-CA', {
  timeZone: entryTimeZone, hour: '2-digit', hourCycle: 'h23',
});
const activeHours = new Set([0, 1, 3, 4, 12, 13, 15, 16, 18, 20, 22]);

const scheduledActive = at => activeHours.has(Number(hourInToronto.format(at)));

export function entriesActive(at = Date.now(), override = null) {
  return override && at < override.until ? override.active : scheduledActive(at);
}

export function entryScheduleStatus(at = Date.now(), override = null) {
  const overridden = Boolean(override && at < override.until);
  const active = entriesActive(at, override);
  let nextAt = Math.floor(at / hourMs) * hourMs + hourMs;
  if (overridden) nextAt = override.until;
  else while (scheduledActive(nextAt) === active) nextAt += hourMs;
  return { active, nextAt, timeZone: entryTimeZone, overridden };
}

export function makeEntryOverride(active, at = Date.now()) {
  const schedule = entryScheduleStatus(at);
  if (active === schedule.active) return null;
  const matchingBlock = entryScheduleStatus(schedule.nextAt);
  return { active, until: matchingBlock.nextAt };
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
