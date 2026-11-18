import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { drawScheduledTrade, openEntrySchedule, SCHEDULED_ENTRY } from './scheduled-entry.mjs';

test('UTC slot and intended trade survive reopening, and a claim can only happen once', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'entry-schedule-'));
  const path = new URL('state.json', pathToFileURL(directory + sep));
  const start = Date.parse('2026-11-18T06:00:00Z');
  let time = start;
  try {
    const scheduler = await openEntrySchedule(path, { now: () => time, rng: () => 0.5 });
    const { current } = await scheduler.refresh();
    assert.equal(current.dueAt, start + 3600000);
    assert.equal(await scheduler.claim(start), null);
    time = current.dueAt + 50;
    const plan = drawScheduledTrade(['ETHUSDT', 'OTHER'], () => 0.75);
    assert.equal(plan.symbol, 'ETHUSDT');
    assert.equal(plan.side, 'sell');
    assert.equal(plan.entryKind, 'ioc');
    await scheduler.prepare(start, plan);
    const resumed = await openEntrySchedule(path, { now: () => time, rng: () => 0.01 });
    assert.equal((await resumed.refresh()).current.dueAt, current.dueAt);
    assert.deepEqual((await resumed.refresh()).current.intent, plan);
    const claims = await Promise.all([resumed.claim(start), resumed.claim(start)]);
    assert.equal(claims.filter(Boolean).length, 1);
    const restarted = await openEntrySchedule(path, { now: () => time, rng: () => 0.8 });
    assert.equal(await restarted.claim(start), null);
    await restarted.finish(start, 'no_fill');
    assert.equal((await restarted.refresh()).current.outcome, 'no_fill');
    time += 11 * 3600000;
    const { current: later } = await restarted.refresh();
    time = later.end;
    const next = await restarted.refresh();
    assert.equal(next.current.start, later.end);
    assert.equal(next.changes[0].status, 'skipped');
    assert.equal(next.current.end - next.current.start, SCHEDULED_ENTRY.windowMs);
  } finally {
    await unlink(path).catch(() => {});
    await rmdir(directory);
  }
});
