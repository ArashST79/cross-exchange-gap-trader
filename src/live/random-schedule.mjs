import { randomInt } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';

export const windowMs = 2 * 60 * 60 * 1000;

export function scheduledSlot(previous, now, draw = randomInt) {
  const start = Math.floor(now / windowMs) * windowMs;
  if (previous?.windowStart === start) return previous;
  const end = start + windowMs;
  return { windowStart: start, at: draw(now, end), attempted: false };
}

export async function readSchedule(path) {
  let state;
  try { state = JSON.parse(await readFile(path, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (!Number.isSafeInteger(state?.windowStart) || state.windowStart % windowMs !== 0 ||
      !Number.isSafeInteger(state.at) || state.at < state.windowStart ||
      state.at >= state.windowStart + windowMs || typeof state.attempted !== 'boolean') {
    throw new Error('invalid scheduled-trade state');
  }
  return state;
}

export async function saveSchedule(path, state) {
  const pending = path + '.tmp';
  await writeFile(pending, JSON.stringify(state) + '\n', { flush: true });
  await rename(pending, path);
}
