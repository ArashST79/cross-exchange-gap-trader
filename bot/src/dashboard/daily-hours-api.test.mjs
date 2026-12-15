import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

test('daily schedule API validates, persists, clears overrides and never starts the runner', async () => {
  const runtime = await mkdtemp(join(tmpdir(), 'daily-hours-test-'));
  const portServer = createServer();
  portServer.listen(0, '127.0.0.1'); await once(portServer, 'listening');
  const port = portServer.address().port;
  await new Promise(resolve => portServer.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  let child;
  async function start() {
    child = spawn(process.execPath, [fileURLToPath(new URL('./dashboard.mjs', import.meta.url)), String(port)], {
      env: { ...process.env, LBANK_PRESET: 'default', DASHBOARD_ALLOW_LBANK_START: '1', LBANK_WEB_SIGNING_KEY_B64: 'offline-fixture', LBANK_RUNTIME_DIR: runtime, DASHBOARD_JOURNAL_DIR: runtime },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(() => { throw Error('Dashboard exited early'); }), new Promise((_, reject) => setTimeout(() => reject(Error('Dashboard startup timed out')), 10000).unref())]);
  }
  async function stop() { const exited = once(child, 'exit'); child.kill(); await exited; child = null; }
  const get = () => fetch(origin + '/api/lbank-runner').then(r => r.json());
  const post = (action, body, headers = {}) => fetch(origin + '/api/lbank-runner', {
    method: 'POST', headers: { Origin: origin, 'X-LBank-Action': action, 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  try {
    await start();
    assert.equal((await get()).customEntrySchedule, false);
    assert.equal((await get()).entryPriceWeight, 40);
    assert.equal((await post('set-entry-price-weight')).status, 400);
    assert.equal((await post('set-entry-price-weight', undefined, { 'X-LBank-Entry-Price-Weight': '101' })).status, 400);
    assert.equal((await post('set-entry-price-weight', undefined, { 'X-LBank-Entry-Price-Weight': '0' })).status, 200);
    assert.equal((await get()).entryPriceWeight, 0);
    assert.equal((await post('set-entry-price-weight', undefined, { 'X-LBank-Entry-Price-Weight': '70' })).status, 200);
    const schedule = { version: 1, timeZone: 'UTC', ranges: [{ start: '09:00', end: '18:00', mode: 'semi-active' }] };
    assert.equal((await post('set-entry-schedule', schedule, { Origin: 'http://other.example' })).status, 403);
    assert.equal((await post('set-entry-schedule', schedule)).status, 200);
    const saved = await get();
    assert.deepEqual(saved.dailyEntrySchedule.ranges, schedule.ranges);
    assert.equal(saved.canStart, true);
    assert.equal(saved.canStop, false);
    assert.equal(saved.status, 'Ready to start');
    assert.equal((await post('set-entry-schedule', { ...schedule, ranges: [...schedule.ranges, ...schedule.ranges] })).status, 400);
    assert.equal((await get()).dailyEntrySchedule.revision, saved.dailyEntrySchedule.revision);
    assert.equal((await post('set-entry-schedule', { ...schedule, ranges: [] })).status, 200);
    assert.equal((await post('hours-active')).status, 200);
    assert.equal((await get()).entrySchedule.overridden, true);
    assert.equal((await post('set-entry-schedule', { ...schedule, ranges: [] })).status, 200);
    assert.equal((await get()).entrySchedule.active, false);
    assert.equal((await get()).entrySchedule.overridden, false);
    assert.equal((await get()).entrySchedule.nextAt, null);
    assert.ok(JSON.parse(await readFile(join(runtime, 'entry-hours-schedule.json'), 'utf8')).revision);
    await stop(); await start();
    const restarted = await get();
    assert.equal(restarted.entrySchedule.active, false);
    assert.equal(restarted.entrySchedule.overridden, false);
    assert.equal(restarted.canStart, true);
    assert.equal(restarted.entryPriceWeight, 70);
    assert.equal((await fetch(origin + '/daily-entry-schedule.js')).status, 200);
    const profile = {version:1,enabled:true,tradingMode:'B',hunterVariation:3};
    assert.equal((await post('set-experiment-profile',profile,{Origin:'http://other.example'})).status,403);
    assert.equal((await post('set-experiment-profile',{...profile,tradingMode:'unknown'})).status,400);
    assert.equal((await post('set-experiment-profile',profile)).status,200);
    assert.deepEqual((await get()).experimentProfile,profile);
    assert.equal((await get()).canStop,false);
    assert.equal((await post('hours-active')).status,409);
    assert.equal((await post('set-entry-schedule',schedule)).status,409);
    assert.equal((await post('hours-always')).status,200);
    assert.equal((await get()).entrySchedule.alwaysActive,true);
    await stop(); await start();
    assert.deepEqual((await get()).experimentProfile,profile);
    assert.equal((await get()).entrySchedule.alwaysActive,true);
    assert.equal((await post('hours-scheduled')).status,200);
    assert.equal((await get()).entrySchedule.alwaysActive,undefined);
    assert.equal((await get()).canStop,false);
    assert.equal((await post('set-experiment-profile',{...profile,enabled:false})).status,200);
    assert.equal((await post('set-entry-schedule',schedule)).status,200);

  } finally { if (child) await stop(); await rm(runtime, { recursive: true, force: true }); }
});
