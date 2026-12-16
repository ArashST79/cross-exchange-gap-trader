import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { chromePath, freePort, launch, validPort } from './start.mjs';
import { controlTabs, controlUrl } from '../src/darkex/venue.mjs';

export const root = fileURLToPath(new URL('../', import.meta.url));
export const profile = join(root, 'runtime', 'darkex-chrome-profile');

export function chromeArgs(port) {
  return ['--user-data-dir=' + profile, '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=' + validPort(port), '--no-first-run', '--no-default-browser-check',
    '--disable-renderer-backgrounding', '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows', '--new-window', controlUrl];
}

export async function ensureChrome(port, chrome = chromePath()) {
  const endpoint = 'http://127.0.0.1:' + validPort(port);
  const fresh = await freePort(port);
  if (fresh) {
    mkdirSync(profile, { recursive: true });
    await launch(chrome, chromeArgs(port));
  }
  for (let i = 0; i < (fresh ? 40 : 1); i++) {
    const pages = await fetch(endpoint + '/json/list', { signal: AbortSignal.timeout(1200), redirect: 'error' })
      .then(r => r.ok ? r.json() : null).catch(() => null);
    if (Array.isArray(pages)) {
      const tabs = controlTabs(pages);
      if (tabs.length === 1) {
        console.log('Darkex control tab found on ' + endpoint);
        return;
      }
      if (tabs.length > 1) throw Error('Close duplicate ETHUSDT tabs in the dedicated profile before starting.');
      if (pages.some(t => t.type === 'page' && t.url.startsWith('https://www.darkex.com/'))) {
        console.log('After signing in, open exactly one tab at ' + controlUrl);
        return;
      }
    }
    if (fresh) await delay(300);
  }
  throw Error('No Darkex control tab on ' + endpoint + '. Check the dedicated profile and open ' + controlUrl);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  ensureChrome(validPort(process.env.DARKEX_CDP_PORT ?? 18802))
    .catch(e => { console.error(e.message); process.exitCode = 1; });
}
