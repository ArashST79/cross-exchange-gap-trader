import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { chromePath, freePort, launch, validPort } from './start.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

export function bitbaseChromeArgs(env = process.env, platform = process.platform) {
  const port = validPort(env.BITBASE_CDP_PORT ?? 18800);
  const profile = resolve(root, env.BITBASE_CHROME_PROFILE_DIR || 'chrome-profile/bitbase');
  return [
    `--user-data-dir=${profile}`,
    '--remote-debugging-address=127.0.0.1',
    `--remote-debugging-port=${port}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-renderer-backgrounding',
    '--disable-background-timer-throttling',
    ...(platform === 'win32' ? ['--disable-backgrounding-occluded-windows'] : []),
    '--new-window',
    'https://www.bitbase.com/futures/trade/btc_usdt',
  ];
}

async function main() {
  const port = validPort(process.env.BITBASE_CDP_PORT ?? 18800);
  if (!await freePort(port)) {
    throw Error(`Port ${port} is already in use. Close the dedicated Bitbase Chrome before relaunching it, or set BITBASE_CDP_PORT to a free port.`);
  }
  await launch(chromePath(), bitbaseChromeArgs(), { cwd: root, windowsHide: false });
  console.log(`Bitbase Chrome is starting on port ${port}. Sign in to Bitbase Futures in that window.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
