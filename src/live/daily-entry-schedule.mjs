const modes = new Set(['active', 'semi-active', 'inactive']);
export function timeMinutes(value) {
  if (typeof value !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) throw Error('Use times in HH:MM format, from 00:00 to 23:59.');
  return Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
}

export function validateDailySchedule(value) {
  if (value?.version !== 1 || typeof value.timeZone !== 'string') throw Error('Choose a valid schedule timezone.');
  try { new Intl.DateTimeFormat('en', { timeZone: value.timeZone }); } catch { throw Error('Choose a valid schedule timezone.'); }
  if (!Array.isArray(value.ranges) || value.ranges.length > 64) throw Error('Use at most 64 daily ranges.');
  const occupied = new Uint8Array(1440);
  const ranges = value.ranges.map(range => {
    const start = timeMinutes(range?.start), end = timeMinutes(range?.end);
    if (!modes.has(range.mode)) throw Error('Choose Active, Semi-active, or Inactive for every range.');
    const length = (end - start + 1440) % 1440 || 1440;
    for (let offset = 0; offset < length; offset++) {
      const minute = (start + offset) % 1440;
      if (occupied[minute]) throw Error('Time ranges overlap. Give each minute only one mode.');
      occupied[minute] = 1;
    }
    return { start: range.start, end: range.end, mode: range.mode };
  });
  if (value.revision !== undefined && (typeof value.revision !== 'string' || value.revision.length > 100)) throw Error('Invalid schedule revision.');
  return { version: 1, timeZone: value.timeZone, ranges, ...(value.revision ? { revision: value.revision } : {}) };
}

export function dailyMinuteStates(schedule) {
  const result = Array.from({ length: 1440 }, () => ({ active: false, mode: 'inactive' }));
  for (const range of schedule.ranges) {
    const start = timeMinutes(range.start), end = timeMinutes(range.end);
    const length = (end - start + 1440) % 1440 || 1440;
    for (let offset = 0; offset < length; offset++) {
      const phase = Math.floor(offset / 60) % 3;
      result[(start + offset) % 1440] = {
        mode: range.mode,
        active: range.mode === 'active' ? phase < 2 : range.mode === 'semi-active' && phase === 0,
      };
    }
  }
  return result;
}

// Editable equivalent of the existing Toronto schedule; no migration changes trading hours.
export const defaultDailySchedule = () => ({ version: 1, timeZone: 'America/Toronto', ranges: [
  { start: '00:00', end: '06:00', mode: 'active' },
  { start: '12:00', end: '18:00', mode: 'active' },
  { start: '18:00', end: '19:00', mode: 'active' },
  { start: '20:00', end: '21:00', mode: 'active' },
  { start: '22:00', end: '23:00', mode: 'active' },
] });

export function toggleDailyHour(schedule, hour) {
  const minutes = dailyMinuteStates(schedule).map(state => state.active);
  const startOfHour = hour * 60;
  const endOfHour = startOfHour + 60;
  minutes.fill(!minutes.slice(startOfHour, endOfHour).every(Boolean), startOfHour, endOfHour);
  const label = minute => [Math.floor(minute % 1440 / 60), minute % 60]
    .map(part => String(part).padStart(2, '0')).join(':');
  const ranges = [];
  for (let start = 0; start < minutes.length;) {
    if (!minutes[start]) { start++; continue; }
    let end = start + 1;
    // Split long runs before the Active range's hourly cycle switches off.
    while (end < minutes.length && end - start < 120 && minutes[end]) end++;
    ranges.push({ start: label(start), end: label(end), mode: 'active' });
    start = end;
  }
  return validateDailySchedule({ version: 1, timeZone: schedule.timeZone, ranges });
}
