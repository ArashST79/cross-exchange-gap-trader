import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

test('today endpoint retains early activity past the archive limit and isolates the verified account', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dashboard-account-day-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const key = 'b'.repeat(64), previous = 'a'.repeat(64), now = Date.now();
  const start = Math.floor((now + 9 * 3_600_000) / 86_400_000) * 86_400_000 - 9 * 3_600_000;
  await writeFile(join(dir, 'account-switch.json'), JSON.stringify({ schema: 1, phase: 'confirmed',
    oldAccountKey: previous, accountKey: key, loginReady: true, updatedAt: now }));
  const signal = (at, symbol) => ({ event: 'signal', at, signal: { id: symbol, symbol, side: 'buy', at } });
  const save = (name, rows) => writeFile(join(dir, 'live-multi-orders-' + name + '.jsonl'),
    rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  await save('verified', [{ event: 'account_safety_started', accountKey: key, at: start - 20 },
    signal(start - 1, 'YESTERDAY'), signal(start + 1, 'TODAY'), ...Array.from({ length: 3100 },
      () => ({ event: 'feed_health', at: now }))]);
  await save('old', [{ event: 'account_safety_started', accountKey: previous, at: start }, signal(now, 'OLD')]);
  await save('legacy', [signal(now, 'UNKNOWN')]);
  const socket = createServer(); socket.listen(0, '127.0.0.1'); await once(socket, 'listening');
  const port = socket.address().port; await new Promise(resolve => socket.close(resolve));
  const child = spawn(process.execPath, [fileURLToPath(new URL('./dashboard.mjs', import.meta.url)), String(port)], {
    env: { ...process.env, LBANK_RUNTIME_DIR: dir, DASHBOARD_JOURNAL_DIR: dir, DASHBOARD_ALLOW_LBANK_START: '0' },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  t.after(async () => { if (child.exitCode === null) { const end = once(child, 'exit'); child.kill(); await end; } });
  await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(() => { throw Error('fixture server exited'); })]);
  const origin = 'http://127.0.0.1:' + port;
  const view = await fetch(origin + '/api/snapshot/today').then(r => r.json());
  assert.equal(view.accountKey, key);
  assert.deepEqual(view.signals.map(row => row.symbol), ['TODAY']);
  assert.equal(view.sessions.length, 1);
  const previousTab = await fetch(origin + '/api/snapshot').then(r => r.json());
  assert.deepEqual(previousTab.signals, view.signals);
  const history = await fetch(origin + '/api/snapshot/history').then(r => r.json());
  assert.deepEqual(history.signals.map(row => row.symbol).sort(), ['OLD', 'TODAY', 'UNKNOWN', 'YESTERDAY']);
  const html = await fetch(origin).then(r => r.text());
  assert.match(html, /<option value="today" selected>Today · Current account/);
});

test('workspace API persists pending hours, preserves login gate, and rejects unsafe or invalid actions without live calls', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'workspace-api-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'account-switch.json'), JSON.stringify({ schema: 1,
    phase: 'awaiting_login', oldAccountKey: 'a'.repeat(64), accountKey: null,
    loginReady: true, updatedAt: Date.now() }));
  const socket = createServer(); socket.listen(0, '127.0.0.1'); await once(socket, 'listening');
  const port = socket.address().port; await new Promise(resolve => socket.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [fileURLToPath(new URL('./dashboard.mjs', import.meta.url)), String(port)], {
    env: { ...process.env, DASHBOARD_ALLOW_LBANK_START: '1', LBANK_WEB_SIGNING_KEY_B64: 'offline-fixture',
      LBANK_RUNTIME_DIR: directory, DASHBOARD_JOURNAL_DIR: directory }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => { if (child.exitCode === null) { const end = once(child, 'exit'); child.kill(); await end; } });
  await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(() => { throw Error('server exited'); }),
    new Promise((_, reject) => setTimeout(() => reject(Error('startup timeout')), 10000).unref())]);
  const get = () => fetch(origin + '/api/lbank-runner').then(response => response.json());
  const post = (path, action, body, headers = {}) => fetch(origin + path, {
    method: 'POST', headers: { Origin: origin, 'X-LBank-Action': action, 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let state = await get();
  assert.equal(state.canStart, false);
  assert.equal(state.accountSwitch.canConfirm, true);
  assert.equal(state.randomEntryHours.state, 'pending_start');
  assert.equal((await post('/api/lbank-runner', 'start-live')).status, 409);
  assert.equal((await post('/api/lbank-runner', 'random-hours-boost')).status, 200);
  state = await get();
  assert.equal(state.randomEntryHours.state, 'pending_start');
  assert.equal(state.randomEntryHours.started, false);
  assert.equal(state.randomEntryHours.activeHours, 20);
  assert.equal(state.randomEntryHours.idleHours, 4);
  assert.ok(!JSON.stringify(state).includes('seed'));
  assert.ok((await readFile(join(directory, 'random-entry-hours.json'), 'utf8')).length > 0);
  assert.equal((await post('/api/lbank-runner', 'random-hours-disable')).status, 200);
  assert.equal((await get()).randomEntryHours.enabled, false);
  assert.equal((await fetch(origin + '/workspace-controls.js')).status, 200);
  assert.equal((await fetch(origin + '/api/paper-comparison/report')).status, 404);
  assert.equal((await post('/api/paper-comparison', 'paper-start', { action: 'start' }, { Origin: 'https://untrusted.example' })).status, 403);
  assert.equal((await post('/api/paper-comparison', 'paper-start', { action: 'start', durationHours: -1 })).status, 409);
  assert.equal((await post('/api/paper-comparison', 'paper-stop', { action: 'stop' })).status, 409);
  const paper = await fetch(origin + '/api/paper-comparison').then(response => response.json());
  assert.equal(paper.running, false);
  assert.equal(paper.status, null);
  assert.equal((await get()).canStart, false);
});
