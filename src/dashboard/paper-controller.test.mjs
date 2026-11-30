import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPaperController, paperStartOptions } from './paper-controller.mjs';

test('paper settings default to three hours with equal 100-USDT notional and explicit fees', () => {
  assert.deepEqual(paperStartOptions(), { durationMs: 10_800_000, notionalUsdt: 100, feeRate: 0.0006 });
  for (const body of [{ durationHours: 0 }, { durationHours: 30 }, { notionalUsdt: -10 }, { notionalUsdt: 1e6 + 1 },
    { feeRate: -0.01 }, { feeRate: '0.0006' }]) assert.throws(() => paperStartOptions(body));
});

test('paper process is isolated from credentials and stop never controls the live runner', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'paper-controller-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const worker = new EventEmitter(); worker.pid = 123; worker.connected = true;
  const sent = [], spawned = [];
  worker.send = (message, callback) => { sent.push(message); callback?.(); };
  const controller = await createPaperController({ directory,
    env: { PATH: '/usr/bin', LBANK_WEB_SIGNING_KEY_B64: 'secret', CDP_PORT: '18800', MY_API_KEY: 'secret2' },
    spawnProcess: (...args) => { spawned.push(args); return worker; } });
  assert.equal((await controller.snapshot()).canStart, true);
  assert.equal(spawned.length, 0);
  const first = controller.start({});
  await assert.rejects(controller.start({}), /already running/);
  await first;
  assert.equal(spawned.length, 1);
  assert.deepEqual(spawned[0][2].env, { PATH: '/usr/bin' });
  assert.ok(spawned[0][1].includes('10800000'));
  assert.ok(spawned[0][1].includes('100'));
  worker.emit('message', { type: 'paper-status', status: { state: 'collecting' } });
  assert.equal((await controller.snapshot()).canExperiment, true);
  controller.stop(); controller.stop();
  assert.deepEqual(sent, [{ type: 'stop' }]);
  assert.equal((await controller.snapshot()).canStop, false);
  worker.emit('message', { type: 'paper-result', result: { state: 'completed', comparison: { winner: 'tie' } } });
  worker.emit('exit', 0);
  assert.equal((await controller.snapshot()).canStart, true);
  assert.equal((await controller.report()).state, 'completed');
});

test('persisted collecting status cannot revive an exited or unowned paper process', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'paper-controller-stale-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const worker = new EventEmitter(); worker.pid = 123; worker.connected = true; worker.send = () => {};
  const controller = await createPaperController({ directory, spawnProcess: () => worker });
  await controller.start({});
  const { runDirectory } = JSON.parse(await readFile(join(directory, 'latest.json'), 'utf8'));
  const path = join(directory, runDirectory);
  const stale = { state: 'collecting', comparison: { winner: 'withScheduled', complete: false } };
  await writeFile(join(path, 'status.json'), JSON.stringify(stale));
  worker.emit('message', { type: 'paper-status', status: stale });
  worker.emit('exit', 1);
  assert.equal((await controller.snapshot()).status.state, 'incomplete');
  assert.equal((await controller.snapshot()).status.comparison.winner, null);
  const reopened = await createPaperController({ directory, spawnProcess: () => { throw Error('must not start'); } });
  const state = await reopened.snapshot();
  assert.equal(state.running, false);
  assert.equal(state.status.state, 'incomplete');
  assert.equal(state.status.comparison.winner, null);
  const final = { state: 'completed', comparison: { winner: 'tie', complete: true } };
  await writeFile(join(path, 'report.json'), JSON.stringify(final));
  assert.equal((await reopened.snapshot()).status.state, 'completed');
});
