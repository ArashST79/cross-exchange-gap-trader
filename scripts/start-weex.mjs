// Opens the dedicated sign-in browser only. No account calls, leverage changes or orders.
import { spawn } from 'node:child_process';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { chromePath, validPort } from './start.mjs';
import { CDP } from '../src/lbank/cdp.mjs';

export const futuresUrl = 'https://www.weex.com/futures/';
export const isWeexFutures = value => {
  try { const url = new URL(value); return url.origin === 'https://www.weex.com' && url.pathname.startsWith('/futures/'); }
  catch { return false; }
};

const requestJson = async url => {
  const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
  if (!response.ok) throw Error('CDP HTTP ' + response.status);
  return response.json();
};
const portAvailable = port => new Promise(resolve => {
  const server = createServer();
  server.once('error', () => resolve(false));
  server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
});
const launchChrome = (command, args) => new Promise((resolve, reject) => {
  const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: false });
  child.once('error', reject);
  child.once('spawn', () => { child.unref(); resolve(); });
});

export async function prepareWeexChrome({
  root = fileURLToPath(new URL('../', import.meta.url)), env = process.env,
  request = requestJson, available = portAvailable, launch = launchChrome,
  locateChrome = chromePath, pause = ms => new Promise(r => setTimeout(r, ms)),
  connect = async url => new CDP(url).connect(),
} = {}) {
  const port = validPort(env.WEEX_CDP_PORT ?? 18800);
  const profile = resolve(root, env.WEEX_CHROME_PROFILE_DIR || 'chrome-profile');
  const base = `http://127.0.0.1:${port}`;
  let browser;
  try { browser = await request(base + '/json/version'); } catch {}
  if (!browser?.webSocketDebuggerUrl) {
    if (!await available(port)) throw Error(`Port ${port} is occupied. Choose a free WEEX_CDP_PORT; do not close another bot's browser.`);
    await launch(locateChrome(env), [
      `--user-data-dir=${profile}`, '--remote-debugging-address=127.0.0.1',
      `--remote-debugging-port=${port}`, '--no-first-run', '--no-default-browser-check', '--new-window', futuresUrl,
    ]);
    for (let attempt = 0; attempt < 40; attempt++) {
      try { browser = await request(base + '/json/version'); if (browser.webSocketDebuggerUrl) break; } catch {}
      await pause(500);
    }
    if (!browser?.webSocketDebuggerUrl) throw Error(`Chrome did not expose CDP ${port}. Close only the dedicated WEEX Chrome window and retry.`);
  }
  const client = await connect(browser.webSocketDebuggerUrl);
  try {
    const { targetInfos } = await client.send('Target.getTargets');
    const tab = targetInfos.find(t => t.type === 'page' && isWeexFutures(t.url));
    if (tab) await client.send('Target.activateTarget', { targetId: tab.targetId });
    else await client.send('Target.createTarget', { url: futuresUrl });
  } finally { client.close(); }
  return { port, profile, url: futuresUrl };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 18)) {
    console.error('WEEX setup needs Node.js 22.18 or newer. Run START-WEEX-WINDOWS.bat.');
    process.exitCode = 1;
  } else {
    prepareWeexChrome().then(({ port }) => {
      console.log(`WEEX Chrome is ready on CDP ${port}. Sign in in the visible Chrome window.`);
      console.log('This launcher does not start trading or change leverage. Keep Chrome open.');
      console.log('After signing in, run node src/weex/dashboard.mjs and press Start when ready.');
    }).catch(error => { console.error('WEEX setup:', error.message); process.exitCode = 1; });
  }
}
