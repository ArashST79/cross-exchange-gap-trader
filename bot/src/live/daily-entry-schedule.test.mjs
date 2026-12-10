import test from 'node:test';
import assert from 'node:assert/strict';
import { validateDailySchedule, dailyMinuteStates } from './daily-entry-schedule.mjs';
import { entriesActive, entryScheduleStatus, makeEntryOverride } from './entry-hours.mjs';
const schedule = ranges => validateDailySchedule({ version: 1, timeZone: 'UTC', ranges, revision: 'one' });
const range = (start, end, mode) => ({ start, end, mode });
const at = time => Date.parse(`2026-11-23T${time}:00Z`);

test('nine semi-active hours permit only hours 1, 4 and 7 relative to the range start', () => {
  const s = schedule([range('09:00', '18:00', 'semi-active')]);
  const active = Array.from({ length: 9 }, (_, i) => i + 1).filter(i => entriesActive(at('09:00') + (i - 1) * 3600000, null, s));
  assert.deepEqual(active, [1, 4, 7]);
  assert.equal(entriesActive(at('18:00'), null, s), false);
  assert.equal(entryScheduleStatus(at('09:30'), null, s).nextAt, at('10:00'));
});
test('active ranges use two on, one off and reset at each range start', () => {
  const s = schedule([range('02:30', '08:30', 'active'), range('08:30', '09:30', 'active')]);
  for (const [time, expected] of [['02:29', false], ['02:30', true], ['04:29', true], ['04:30', false], ['05:30', true], ['07:30', false], ['08:30', true], ['09:30', false]])
    assert.equal(entriesActive(at(time), null, s), expected, time);
});
test('overnight ranges keep their cycle across midnight', () => {
  const s = schedule([range('22:30', '07:30', 'semi-active')]);
  for (const [time, expected] of [['22:30', true], ['23:30', false], ['00:30', false], ['01:30', true], ['04:30', true], ['07:30', false]])
    assert.equal(entriesActive(at(time), null, s), expected, time);
});
test('inactive and uncovered time block entries; all-day idle has no next transition', () => {
  for (const ranges of [[], [range('00:00', '00:00', 'inactive')]]) {
    const s = schedule(ranges);
    assert.equal(entriesActive(at('09:30'), null, s), false);
    assert.equal(entryScheduleStatus(at('09:30'), null, s).nextAt, null);
    const override = makeEntryOverride(true, at('09:30'), s);
    assert.equal(override.until, at('09:30') + 86400000);
    assert.equal(entriesActive(at('10:00'), override, s), true);
    assert.equal(entriesActive(at('10:00'), override, { ...s, revision: 'two' }), false);
  }
});
test('all-day ranges run from their chosen start, and reject overlaps including overnight', () => {
  assert.equal(dailyMinuteStates(schedule([range('00:00', '00:00', 'active')])).filter(x => x.active).length, 960);
  for (const ranges of [
    [range('22:00', '02:00', 'active'), range('01:00', '03:00', 'inactive')],
    [range('00:00', '00:00', 'active'), range('09:00', '10:00', 'semi-active')],
    [range('24:00', '01:00', 'active')], [range('01:00', '02:00', 'wrong')],
  ]) assert.throws(() => schedule(ranges));
  assert.throws(() => validateDailySchedule({ version: 1, timeZone: 'wrong', ranges: [] }));
});
test('custom schedule uses its timezone and repeated daylight-saving hour', () => {
  const s = validateDailySchedule({ version: 1, timeZone: 'America/Toronto', ranges: [range('01:00', '02:00', 'semi-active')] });
  assert.equal(entriesActive(Date.parse('2026-11-01T05:30:00Z'), null, s), true);
  assert.equal(entriesActive(Date.parse('2026-11-01T06:30:00Z'), null, s), true);
  assert.equal(entryScheduleStatus(Date.parse('2026-11-01T05:30:00Z'), null, s).nextAt, Date.parse('2026-11-01T07:00:00Z'));
});
