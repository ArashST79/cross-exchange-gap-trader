import { existsSync, readFileSync, writeFileSync, mkdirSync, openSync, closeSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';

const root = fileURLToPath(new URL('../', import.meta.url));
const pause = ms => new Promise(r => setTimeout(r, ms));
const futuresUrl = 'https://www.lbank.com/futures/btcusdt';

export function prepareEnv(example, existing = '') {
  const defaults = parseEnv(example), current = parseEnv(existing);
  let text = existing.trimEnd();
  const set = (key, value) => {
    const line = `${key}=${JSON.stringify(value)}`;
    const pattern = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=.*$`, 'gm');
    text = pattern.test(text) ? text.replace(pattern, () => line) : text + '\n' + line;
  };
  for (const [key, value] of Object.entries(defaults)) {
    if (current[key] === undefined || (key === 'LBANK_WEB_SIGNING_KEY_B64' && !current[key])) {
      set(key, value);
    }
  }
  // The launcher enables controls, never automatic execution.
  set('DASHBOARD_ALLOW_LBANK_START', '1');
  set('LBANK_ENABLE_LIVE', '0');
  set('CDP_HOST', '127.0.0.1');
  return text.trimStart() + '\n';
}

export function validPort(value) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Use a port between 1024 and 65535.');
  return port;
}

export function chromePath(env = process.env, platform = process.platform) {
  const paths = env.CHROME_PATH ? [env.CHROME_PATH] : platform === 'win32' ? [
    join(env.PROGRAMFILES || 'C:/Program Files', 'Google/Chrome/Application/chrome.exe'),
    join(env['PROGRAMFILES(X86)'] || 'C:/Program Files (x86)', 'Google/Chrome/Application/chrome.exe'),
    join(env.LOCALAPPDATA || '', 'Google/Chrome/Application/chrome.exe'),
  ] : platform === 'darwin' ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'] :
    ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  const found = paths.find(p => existsSync(p));
  if (!found) throw Error('Install Google Chrome, then run setup again. For a custom install, set CHROME_PATH in .env.');
  return found;
}

async function json(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
  if (!response.ok) throw Error('HTTP ' + response.status);
  return response.json();
}

async function freePort(port) {
  return new Promise(resolve => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

function launch(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore', ...options });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(child); });
  });
}

export async function main({ newAccount = process.argv.includes('--new-account') } = {}) {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 18)) throw Error('Install Node.js 22.18 or newer, then run setup again.');
  process.chdir(root);
  const envFile = join(root, '.env');
  const prepared = prepareEnv(readFileSync(join(root, '.env.example'), 'utf8'), existsSync(envFile) ? readFileSync(envFile, 'utf8') : '');
  writeFileSync(envFile, prepared, { mode: 0o600 });
  const config = { ...process.env, ...parseEnv(prepared) };
  const cdpPort = validPort(config.CDP_PORT);
  config.CDP_PORT = String(cdpPort);
  const chrome = chromePath(config);
  const profile = resolve(root, config.CHROME_PROFILE_DIR || 'chrome-profile');
  const chromeArgs = [`--user-data-dir=${profile}`, '--remote-debugging-address=127.0.0.1', `--remote-debugging-port=${cdpPort}`, '--no-first-run', '--no-default-browser-check'];
  let browser;
  try { browser = await json(`http://127.0.0.1:${cdpPort}/json/version`); } catch {}
  if (!browser?.webSocketDebuggerUrl) {
    if (!(await freePort(cdpPort))) throw Error(`Port ${cdpPort} is occupied by another service. Set CDP_PORT in .env to a free port.`);
    await launch(chrome, [...chromeArgs, futuresUrl]);
    for (let attempt = 0; attempt < 40; attempt++) {
      try { browser = await json(`http://127.0.0.1:${cdpPort}/json/version`); if (browser.webSocketDebuggerUrl) break; } catch {}
      await pause(500);
    }
    if (!browser?.webSocketDebuggerUrl) throw Error(`Chrome did not open debugging port ${cdpPort}. Close the dedicated bot Chrome window and retry.`);
  }
  // Set transport configuration before importing the CDP module.
  process.env.CDP_HOST = '127.0.0.1';
  process.env.CDP_PORT = String(cdpPort);
  const { findPage, CDP } = await import('../src/lbank/cdp.mjs');
  if (!(await findPage())) {
    const client = await new CDP(browser.webSocketDebuggerUrl).connect();
    try { await client.send('Target.createTarget', { url: futuresUrl }); } finally { client.close(); }
  }
  console.log(`Chrome connected on port ${cdpPort}. Log into LBank in that browser window.`);
  if (!newAccount) console.log('Waiting for login. No trades will be placed. Press Ctrl+C to cancel setup.');
  for (; !newAccount;) {
    let client;
    try {
      const target = await findPage();
      if (target) {
        client = await new CDP(target.webSocketDebuggerUrl).connect();
        const loggedIn = await client.eval(`(() => { try { const root = JSON.parse(localStorage.getItem('persist:root') || '{}'); const state = root.state || root; return Boolean((state.auth || {}).token); } catch { return false; } })()`);
        if (loggedIn) break;
      }
    } catch { /* Login navigation may replace the page or connection. */ }
    finally { client?.close(); }
    await pause(1500);
  }
  console.log(newAccount ? 'Preparing the account-switch dashboard. Trading stays stopped until you confirm the new login and press Start.' : 'LBank login detected. Preparing dashboard...');
  const runtime = join(root, 'runtime');
  mkdirSync(runtime, { recursive: true });
  const stateFile = join(runtime, 'setup-dashboard.json');
  let state;
  try { state = JSON.parse(readFileSync(stateFile, 'utf8')); } catch {}
  let port;
  if (state?.root === root && state.cdpPort === cdpPort) {
    try {
      process.kill(state.pid, 0);
      const status = await json(`http://127.0.0.1:${validPort(state.port)}/api/lbank-runner`);
      if (status.status !== 'Live launch is disabled') port = state.port;
    } catch {}
  }
  if (!port) {
    port = validPort(config.DASHBOARD_PORT || 8793);
    while (!(await freePort(port))) {
      if (config.DASHBOARD_PORT || port >= 8803) throw Error(`Dashboard port ${port} is occupied. Set DASHBOARD_PORT in .env to a free port.`);
      port++;
    }
    const log = openSync(join(runtime, 'dashboard.log'), 'a');
    let child;
    try {
      child = await launch(process.execPath, [join(root, 'src/dashboard/dashboard.mjs'), String(port)], {
        cwd: root, env: config, windowsHide: true, stdio: ['ignore', log, log],
      });
    } finally { closeSync(log); }
    let ready = false;
    for (let attempt = 0; attempt < 40; attempt++) {
      try { const s = await json(`http://127.0.0.1:${port}/api/lbank-runner`); if (typeof s.canStart === 'boolean' && s.status !== 'Live launch is disabled') { ready = true; break; } } catch {}
      await pause(250);
    }
    if (!ready) throw Error('Dashboard could not start. Check runtime/dashboard.log.');
    writeFileSync(stateFile, JSON.stringify({ root, cdpPort, port, pid: child.pid }));
  }
  const dashboardUrl = `http://127.0.0.1:${port}/`;
  if (newAccount) {
    const current = await json(dashboardUrl + 'api/lbank-runner');
    if (!current.accountSwitch) throw Error('The running dashboard is an older version. Stop its bot safely, close that dashboard, then run this launcher again.');
    if (current.accountSwitch.canSwitch) {
      const response = await fetch(dashboardUrl + 'api/lbank-runner', {
        method: 'POST', headers: { Origin: dashboardUrl.slice(0, -1), 'X-LBank-Action': 'switch-account' },
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw Error('The account switch could not start. Open the dashboard and read its account-switch status.');
    }
  }
  const client = await new CDP(browser.webSocketDebuggerUrl).connect();
  try {
    const { targetInfos } = await client.send('Target.getTargets');
    const tab = targetInfos.find(t => t.type === 'page' && t.url === dashboardUrl);
    if (tab) await client.send('Target.activateTarget', { targetId: tab.targetId });
    else await client.send('Target.createTarget', { url: dashboardUrl });
  } finally { client.close(); }
  console.log(`Ready: ${dashboardUrl}`);
  if (newAccount) console.log('Account switch opened. Complete any official logout confirmation, log into the new account, then click Confirm new login in the dashboard.');
  console.log('Setup does not start or restart trading. Press Start in the dashboard when you are ready.');
  console.log('Chrome and the dashboard stay open after setup exits. Run setup again to reconnect.');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error('Setup:', error.message); process.exitCode = 1; });
}
