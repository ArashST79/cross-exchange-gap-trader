import { mkdirSync, openSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromePath, freePort, launch, validPort } from './start.mjs';
import { ensureChrome, root, profile } from './start-darkex-chrome.mjs';

process.chdir(root);
const port = validPort(process.env.DARKEX_DASHBOARD_PORT ?? 8796);
const cdpPort = validPort(process.env.DARKEX_CDP_PORT ?? 18802);
const origin = 'http://127.0.0.1:' + port;
const env = { ...process.env, DASHBOARD_MANAGED_VENUE: 'Darkex',
  DARKEX_CDP_PORT: String(cdpPort), DASHBOARD_JOURNAL_DIR: 'journals/darkex',
  LBANK_PRESET: '', LBANK_ENABLE_LIVE: '0', DASHBOARD_ALLOW_LBANK_START: '0', RESEARCH_UPLOAD_ENABLED: '0' };

async function status() {
  const res = await fetch(origin + '/api/darkex-runner', { signal: AbortSignal.timeout(2000), redirect: 'error' });
  if (!res.ok) throw Error('Unexpected service on dashboard port ' + port);
  const state = await res.json();
  if (state.venue !== 'Darkex' || state.cdpPort !== cdpPort) throw Error('Dashboard venue or CDP port mismatch');
  return state;
}

async function start() {
  if (process.argv.length > 2 || port === cdpPort) throw Error('Use separate ports and run node scripts/start-darkex.mjs without arguments');
  const chrome = chromePath();
  mkdirSync('runtime', { recursive: true });
  let state;
  if (await freePort(port)) {
    const fd = openSync(join('runtime', 'darkex-dashboard-' + port + '.log'), 'a');
    let child;
    try {
      child = await launch(process.execPath, ['src/dashboard/dashboard.mjs', String(port)],
        { cwd: root, env, windowsHide: true, stdio: ['ignore', fd, fd] });
    } finally { closeSync(fd); }
    for (let i = 0; i < 50 && child.exitCode === null; i++) {
      await delay(200);
      state = await status().catch(() => null);
      if (state) break;
    }
    if (!state) throw Error('Dashboard failed to start. Check runtime/darkex-dashboard-' + port + '.log');
  } else {
    state = await status();
  }
  console.log(origin + '/ — ' + state.status);
  if (state.canStop || !state.canStart) {
    console.log('Open the dashboard URL to inspect the runner. Chrome was left alone.');
    return;
  }
  await ensureChrome(cdpPort, chrome);
  await launch(chrome, ['--user-data-dir=' + profile, origin + '/']);
  console.log('Sign in on the ETHUSDT tab, keep it open and run node scripts/darkex-cdp-preflight.mjs.');
  console.log('No live start requested.');
}
start().catch(e => { console.error(e.message); process.exitCode = 1; });
