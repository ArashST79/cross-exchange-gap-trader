import { randomUUID } from 'node:crypto';
import { open, readFile, rename, unlink } from 'node:fs/promises';

export const SCHEDULED_ENTRY = Object.freeze({
  windowMs: 2 * 60 * 60 * 1000,
  symbols: Object.freeze(['BTCUSDT', 'ETHUSDT', 'SOLUSDT']),
  leverage: 20, minMarginShare: 0.60, maxMarginShare: 0.90, limitOffsetBps: 50,
  minHoldMs: 600000, maxHoldMs: 1200000, stopBps: 100,
});

export function drawScheduledTrade(eligible, rng = Math.random) {
  const candidates = SCHEDULED_ENTRY.symbols.filter(symbol => eligible.includes(symbol));
  if (!candidates.length) return null;
  return {
    symbol: candidates[Math.floor(rng() * candidates.length)],
    side: rng() < 0.5 ? 'buy' : 'sell',
    entryKind: rng() < 0.5 ? 'market' : 'ioc',
    marginShare: SCHEDULED_ENTRY.minMarginShare + rng() *
      (SCHEDULED_ENTRY.maxMarginShare - SCHEDULED_ENTRY.minMarginShare),
    holdMs: SCHEDULED_ENTRY.minHoldMs + Math.floor(rng() *
      (SCHEDULED_ENTRY.maxHoldMs - SCHEDULED_ENTRY.minHoldMs + 1)),
  };
}

const startOfSlot = time => Math.floor(time / SCHEDULED_ENTRY.windowMs) * SCHEDULED_ENTRY.windowMs;

function validIntent(intent) {
  return Boolean(intent && SCHEDULED_ENTRY.symbols.includes(intent.symbol) && ['buy', 'sell'].includes(intent.side) &&
    ['market', 'ioc'].includes(intent.entryKind) && intent.marginShare >= SCHEDULED_ENTRY.minMarginShare &&
    intent.marginShare <= SCHEDULED_ENTRY.maxMarginShare && Number.isSafeInteger(intent.holdMs) &&
    intent.holdMs >= SCHEDULED_ENTRY.minHoldMs && intent.holdMs <= SCHEDULED_ENTRY.maxHoldMs);
}

function validate(state) {
  if (!state || state.version !== 1 || !Array.isArray(state.slots) || state.slots.some(slot =>
    !Number.isSafeInteger(slot.start) || startOfSlot(slot.start) !== slot.start ||
    slot.end !== slot.start + SCHEDULED_ENTRY.windowMs || !Number.isSafeInteger(slot.dueAt) ||
    slot.dueAt < slot.start || slot.dueAt >= slot.end ||
    !['waiting', 'skipped', 'claimed', 'finished'].includes(slot.status) ||
    (slot.intent != null || ['claimed', 'finished'].includes(slot.status)) && !validIntent(slot.intent)) ||
    new Set(state.slots.map(slot => slot.start)).size !== state.slots.length) {
    throw Error('scheduled_entry_state_invalid');
  }
  return state.slots;
}

export async function openEntrySchedule(path, { now = Date.now, rng = Math.random } = {}) {
  let slots;
  try { slots = validate(JSON.parse(await readFile(path, 'utf8'))); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    slots = [];
  }
  let queue = Promise.resolve();
  const serial = fn => {
    const result = queue.then(fn);
    queue = result.catch(() => {});
    return result;
  };
  async function save(next) {
    const output = next.slice(-12);
    const temp = new URL('.schedule-' + randomUUID() + '.tmp', path);
    try {
      const handle = await open(temp, 'wx');
      try {
        await handle.writeFile(JSON.stringify({ version: 1, slots: output }) + '\n');
        await handle.sync();
      } finally { await handle.close(); }
      await rename(temp, path);
      slots = output;
    } finally { await unlink(temp).catch(() => {}); }
  }
  function refresh() {
    return serial(async () => {
      const time = now();
      const start = startOfSlot(time);
      if (slots.at(-1)?.start > start) return { current: null, changes: [] };
      const expired = slots.filter(slot => slot.status === 'waiting' && slot.end <= time)
        .map(slot => ({ ...slot, status: 'skipped', outcome: 'window_expired' }));
      const expiredByStart = new Map(expired.map(slot => [slot.start, slot]));
      const known = slots.find(slot => slot.start === start);
      if (known && !expired.length) return { current: { ...known }, changes: [] };
      const current = known ?? { start, end: start + SCHEDULED_ENTRY.windowMs,
        dueAt: start + Math.floor(rng() * SCHEDULED_ENTRY.windowMs), status: 'waiting' };
      const next = slots.map(slot => expiredByStart.get(slot.start) ?? slot);
      if (!known) next.push(current);
      await save(next);
      return { current: { ...current }, changes: [...expired, ...(!known ? [current] : [])] };
    });
  }
  return {
    refresh,
    prepare(start, intent) {
      return serial(async () => {
        if (!validIntent(intent)) throw Error('scheduled_entry_intent_invalid');
        const time = now();
        const slot = slots.find(row => row.start === start);
        if (!slot || slot.status !== 'waiting' || time < slot.dueAt || time >= slot.end) return null;
        if (slot.intent) return slot;
        const prepared = { ...slot, intent };
        await save(slots.map(row => row.start === start ? prepared : row));
        return prepared;
      });
    },
    claim(start) {
      return serial(async () => {
        const time = now();
        const slot = slots.find(row => row.start === start);
        if (!slot?.intent || slot.status !== 'waiting' || time < slot.dueAt || time >= slot.end) return null;
        const claimed = { ...slot, status: 'claimed', claimedAt: time };
        await save(slots.map(row => row.start === start ? claimed : row));
        return claimed;
      });
    },
    finish(start, outcome) {
      return serial(async () => {
        const slot = slots.find(row => row.start === start);
        if (slot?.status !== 'claimed') return null;
        const finished = { ...slot, status: 'finished', finishedAt: now(), outcome };
        await save(slots.map(row => row.start === start ? finished : row));
        return finished;
      });
    },
  };
}
