// Persistent entry hours. This only decides whether a NEW entry may start;
// existing orders and positions remain managed by the runner.
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export const randomEntryHoursFile = 'random-entry-hours.json';
export const randomEntryTimeZone = 'Asia/Tokyo';
export const randomHourMs = 3_600_000;
export const randomCycleMs = 24 * randomHourMs;
export const initialActiveMs = 3 * randomHourMs;
const schema = 'lbank-random-entry-hours/v1';
const validated = new WeakSet();
const draws = new WeakMap();
// Signal observations can have fractional milliseconds. Saved schedule boundaries use whole milliseconds.
const validObservationTime = value => Number.isFinite(value) && value >= 0 && value <= 8.64e15;
const validTime = value => Number.isSafeInteger(value) && validObservationTime(value);

export function validateRandomEntryHours(raw) {
  if (raw && validated.has(raw)) return raw;
  if (!raw || raw.schema !== schema || typeof raw.enabled !== 'boolean' ||
      typeof raw.revision !== 'string' || !/^[a-zA-Z0-9-]{1,80}$/.test(raw.revision) ||
      typeof raw.seed !== 'string' || !/^[a-f0-9]{64}$/.test(raw.seed)) {
    throw new Error('invalid_random_entry_hours');
  }
  const times = [raw.startedAt, raw.boostStartedAt, raw.boostUntil, raw.cycleAnchorAt];
  const pending = times.every(value => value === null);
  if (!pending && (!times.every(validTime) || raw.startedAt > raw.boostStartedAt ||
      raw.boostUntil - raw.boostStartedAt !== initialActiveMs || raw.cycleAnchorAt !== raw.boostUntil)) {
    throw new Error('invalid_random_entry_hours');
  }
  const state = Object.freeze({ schema, enabled: raw.enabled, revision: raw.revision, seed: raw.seed,
    startedAt: raw.startedAt, boostStartedAt: raw.boostStartedAt,
    boostUntil: raw.boostUntil, cycleAnchorAt: raw.cycleAnchorAt });
  validated.add(state);
  return state;
}

// Saving an enabled plan does not consume its initial active hours. activate is
// reserved for the actual ready live runner, after the operator's Start action.
export function prepareRandomEntryHours(previous, at = Date.now(), {
  activate = false, boost = false, enabled = true,
  makeSeed = () => randomBytes(32).toString('hex'), makeRevision = randomUUID,
} = {}) {
  if (!validTime(at) || at + initialActiveMs > 8.64e15 || typeof enabled !== 'boolean') {
    throw new Error('invalid_random_entry_hours_time');
  }
  const old = previous == null ? null : validateRandomEntryHours(previous);
  let next = old ? { ...old } : { schema, enabled, revision: makeRevision(), seed: makeSeed(),
    startedAt: null, boostStartedAt: null, boostUntil: null, cycleAnchorAt: null };
  let changed = old === null || next.enabled !== enabled;
  next.enabled = enabled;
  if (enabled && boost) {
    // An explicit boost begins a new plan. If the bot is stopped, its clock
    // remains pending until the next actual ready Start.
    next.seed = makeSeed();
    next.startedAt = null;
    next.boostStartedAt = null;
    next.boostUntil = null;
    next.cycleAnchorAt = null;
    changed = true;
  }
  if (enabled && activate && next.startedAt === null) {
    next.startedAt = at;
    next.boostStartedAt = at;
    next.boostUntil = at + initialActiveMs;
    next.cycleAnchorAt = next.boostUntil;
    changed = true;
  }
  if (changed) next.revision = makeRevision();
  return !changed ? old : validateRandomEntryHours(next);
}

export async function readRandomEntryHours(path) {
  try { return validateRandomEntryHours(JSON.parse(await readFile(path, 'utf8'))); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export async function saveRandomEntryHours(path, state) {
  const next = validateRandomEntryHours(state);
  await mkdir(dirname(path), { recursive: true });
  const temporary = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, JSON.stringify(next) + '\n', { flag: 'wx', mode: 0o600, flush: true });
    await rename(temporary, path);
  } finally { await unlink(temporary).catch(() => {}); }
  return next;
}

function slotsFor(state, cycleIndex) {
  let cached = draws.get(state);
  if (!cached) { cached = new Map(); draws.set(state, cached); }
  if (cached.has(cycleIndex)) return cached.get(cycleIndex);
  // HMAC supplies a different cryptographic stream for each 24-hour cycle.
  // Persisting its seed means previews and restarts cannot redraw a cycle.
  let block = Buffer.alloc(0), offset = 0, counter = 0;
  const nextWord = () => {
    if (offset + 4 > block.length) {
      block = createHmac('sha256', Buffer.from(state.seed, 'hex'))
        .update(`entry-hours:${state.cycleAnchorAt}:${cycleIndex}:${counter++}`).digest();
      offset = 0;
    }
    const value = block.readUInt32BE(offset); offset += 4; return value;
  };
  const uniform = maximum => {
    const limit = Math.floor(0x100000000 / maximum) * maximum;
    let value; do { value = nextWord(); } while (value >= limit);
    return value % maximum;
  };
  const hours = Array.from({ length: 24 }, (_, index) => index);
  for (let index = 0; index < 4; index++) {
    const picked = index + uniform(24 - index);
    [hours[index], hours[picked]] = [hours[picked], hours[index]];
  }
  const idle = new Set(hours.slice(0, 4));
  const result = Object.freeze(Array.from({ length: 24 }, (_, index) => !idle.has(index)));
  cached.set(cycleIndex, result);
  if (cached.size > 4) cached.delete(cached.keys().next().value);
  return result;
}

function activeAt(at, state) {
  if (!state.enabled || state.startedAt === null || at < state.startedAt) return false;
  if (at < state.boostUntil) return true;
  const elapsed = at - state.cycleAnchorAt;
  const cycleIndex = Math.floor(elapsed / randomCycleMs);
  const hourIndex = Math.floor((elapsed % randomCycleMs) / randomHourMs);
  return slotsFor(state, cycleIndex)[hourIndex];
}

export function randomEntriesActive(at = Date.now(), state = null) {
  if (!validObservationTime(at)) throw new Error('invalid_random_entry_hours_time');
  return state === null ? false : activeAt(at, validateRandomEntryHours(state));
}

function cycleWindows(start, slots) {
  const windows = [];
  slots.forEach((active, index) => {
    const at = start + index * randomHourMs;
    const previous = windows.at(-1);
    if (previous && previous.active === active) previous.end = at + randomHourMs;
    else windows.push({ start: at, end: at + randomHourMs, active });
  });
  return windows;
}

// Public projection: never expose the private draw seed in HTTP or journals.
export function randomEntryHoursStatus(at = Date.now(), state = null) {
  if (!validObservationTime(at)) throw new Error('invalid_random_entry_hours_time');
  if (state !== null) state = validateRandomEntryHours(state);
  const enabled = state?.enabled !== false;
  const started = state?.startedAt != null;
  const common = { mode: 'random-20-4', enabled, started, active: false, nextAt: null,
    timeZone: randomEntryTimeZone, overridden: false, initialActiveHours: 3,
    activeHours: 20, idleHours: 4, revision: state?.revision ?? null,
    startedAt: state?.startedAt ?? null, boostUntil: state?.boostUntil ?? null,
    boostActive: false, cycleStart: null, cycleEnd: null, cycleIndex: null, windows: [] };
  if (!enabled || !started) return { ...common, state: enabled ? 'pending_start' : 'disabled' };
  if (at < state.startedAt) return { ...common, state: 'pending_start', nextAt: state.startedAt };
  const active = activeAt(at, state);
  const boosting = at < state.boostUntil;
  const cycleIndex = boosting ? 0 : Math.floor((at - state.cycleAnchorAt) / randomCycleMs);
  const cycleStart = state.cycleAnchorAt + cycleIndex * randomCycleMs;
  const slots = slotsFor(state, cycleIndex);
  let candidate = boosting ? state.boostUntil
    : state.cycleAnchorAt + (Math.floor((at - state.cycleAnchorAt) / randomHourMs) + 1) * randomHourMs;
  let nextAt = null;
  // Every full cycle has both states; this bounded scan reaches a transition
  // even when equally active/idle blocks join across a cycle boundary.
  for (let count = 0; count < 49; count++, candidate += randomHourMs) {
    if (activeAt(candidate, state) !== active) { nextAt = candidate; break; }
  }
  return { ...common, active, nextAt, state: boosting ? 'initial_active' : 'scheduled',
    boostActive: boosting, cycleStart, cycleEnd: cycleStart + randomCycleMs, cycleIndex,
    windows: cycleWindows(cycleStart, slots) };
}
