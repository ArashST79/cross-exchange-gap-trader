import { mkdir, open, unlink } from 'node:fs/promises';
import { validPort } from './start.mjs';
import { connectDarkex } from '../src/darkex/browser-execution.mjs';
import { executeMicroTest } from '../src/darkex/micro-test.mjs';

const [command, mode, price, quantity, ...extra] = process.argv.slice(2);
if (extra.length || !((command === 'check' && mode === undefined) ||
  (command === '--live' && ['cancel', 'round-trip'].includes(mode) && price && quantity))) {
  throw Error('Usage: node scripts/darkex-micro.mjs check | --live <cancel|round-trip> <limit-price> <ETH-quantity>');
}
const port = validPort(process.env.DARKEX_CDP_PORT ?? 18802);
const runtime = new URL('../runtime/', import.meta.url);
const lockPath = new URL('darkex-micro-' + port + '.lock', runtime);
await mkdir(runtime, { recursive: true });
const lock = await open(lockPath, 'wx').catch(error => {
  if (error.code === 'EEXIST') throw Error('A Darkex command already holds the execution lock');
  throw error;
});
let browser;
try {
  browser = await connectDarkex(port);
  if (command === 'check') {
    console.log(JSON.stringify({ operation: 'check', ...await browser.account() }));
  } else {
    console.log(JSON.stringify(await executeMicroTest(browser, {
      mode, price: Number(price), quantity: Number(quantity),
      report: (event, timing) => console.log(JSON.stringify({ event, ...timing, symbol: 'ETHUSDT', at: new Date().toISOString() })),
    })));
  }
} finally {
  browser?.close();
  await lock.close();
  await unlink(lockPath);
}
