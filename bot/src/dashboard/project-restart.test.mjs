import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

async function waitFor(check) {
  const end = Date.now() + 15000;
  do {
    const value = await check();
    if (value) return value;
    await delay(50);
  } while (Date.now() < end);
  throw Error('Timed out waiting for restart');
}

test('full restart replaces the dashboard and resumes a running bot only after clean drain', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lbank-restart-'));
  const runtime = join(root, 'runtime');
  const stateFile = join(runtime, 'setup-dashboard.json');
  const permit = join(root, 'release-drain');
  const socket = createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const origin = 'http://127.0.0.1:' + port;
  const endpoint = origin + '/api/lbank-runner';
  const get = () => fetch(endpoint).then(r => r.json()).catch(() => null);
  const post = action => fetch(endpoint, { method: 'POST', headers: { Origin: origin, 'X-LBank-Action': action } });
  const launches = () => readFile(join(root, 'launches'), 'utf8').then(s => s.trim().split('\n')).catch(() => []);
  const dashboardPid = () => readFile(stateFile, 'utf8').then(JSON.parse).then(s => s.pid);
  let first;
  try {
    await cp(new URL('../', import.meta.url), join(root, 'src'), { recursive: true, filter: path => !path.endsWith('.test.mjs') });
    await mkdir(join(root, 'scripts'));
    await mkdir(runtime);
    await writeFile(join(root, 'scripts/run-lbank-cycle.mjs'), `
      import { appendFileSync, existsSync, readFileSync } from 'node:fs';
      appendFileSync('launches', process.pid + ' ' + process.env.RESTART_MARKER + ' ' +
        process.argv.includes('--operator-verified-flat') + '\\n');
      process.on('disconnect', () => process.exit(0));
      process.on('message', msg => {
        if (msg === 'drain-for-restart') setInterval(() => {
          if (existsSync('release-drain')) process.exit(Number(readFileSync('release-drain', 'utf8')));
        }, 25);
      });
      process.send('running');
    `);
    const env = { ...process.env };
    delete env.LBANK_PRESET;
    first = spawn(process.execPath, ['src/dashboard/dashboard.mjs', String(port)], {
      cwd: root, stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true, env: { ...env,
        DASHBOARD_ALLOW_LBANK_START: '1', LBANK_WEB_SIGNING_KEY_B64: 'offline-fixture',
        LBANK_RUNTIME_DIR: runtime, DASHBOARD_JOURNAL_DIR: runtime, RESTART_MARKER: 'first' },
    });
    await writeFile(stateFile, JSON.stringify({ root, port, pid: first.pid }));
    const initial = await waitFor(get);
    assert.equal(initial.preset, 'Kharaki');
    assert.equal(initial.canSetHours, false);
    assert.equal((await post('start-live')).status, 202);
    await waitFor(async () => (await get())?.canStop);
    await writeFile(join(root, '.env'), 'RESTART_MARKER=second\n');
    assert.equal((await post('restart-project')).status, 202);
    assert.equal((await post('restart-project')).status, 409);
    assert.equal((await get()).instance, initial.instance);
    await writeFile(permit, '0');
    const active = await waitFor(async () => {
      const s = await get();
      return s?.canStop && s.instance !== initial.instance && s;
    });
    await waitFor(() => first.exitCode === 0);
    const [a, b] = await launches();
    assert.equal(a.split(' ')[1], 'first');
    assert.equal(b.split(' ')[1], 'second');
    assert.equal(a.split(' ')[2], 'false');
    assert.equal(b.split(' ')[2], 'false');
    assert.notEqual(a.split(' ')[0], b.split(' ')[0]);
    const activePid = await waitFor(async () => {
      const pid = await dashboardPid();
      return pid !== first.pid && pid;
    });

    assert.equal((await post('restart-live')).status, 202);
    await waitFor(async () => (await launches()).length === 3 && (await get())?.canStop);
    const [, , c] = await launches();
    assert.equal(c.split(' ')[2], 'false');
    assert.notEqual(c.split(' ')[0], b.split(' ')[0]);

    await writeFile(permit, '1');
    assert.equal((await post('restart-project')).status, 202);
    const stopped = await waitFor(async () => {
      const s = await get();
      return s?.canStart && s.instance !== active.instance && s;
    });
    const stoppedPid = await waitFor(async () => {
      const pid = await dashboardPid();
      return pid !== activePid && pid;
    });
    assert.equal((await post('restart-project')).status, 202);
    await waitFor(async () => {
      const s = await get();
      return s?.canStart && s.instance !== stopped.instance;
    });
    await waitFor(async () => (await dashboardPid()) !== stoppedPid);
    assert.equal((await launches()).length, 3);
  } finally {
    // The detached successor records its PID in this fixture's setup file.
    const pid = await dashboardPid().catch(() => null);
    if (pid) try { process.kill(pid); } catch {}
    if (first?.exitCode === null) first.kill();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
