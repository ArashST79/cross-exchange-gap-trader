import test from 'node:test';
import assert from 'node:assert/strict';
import { bitbaseChromeArgs } from './start-bitbase-chrome.mjs';

test('Bitbase Chrome uses its own profile and keeps its renderer responsive in the background', () => {
  const args = bitbaseChromeArgs({ BITBASE_CDP_PORT: '18801' }, 'win32');
  assert.match(args[0], /chrome-profile[\\/]bitbase$/);
  assert.ok(args.includes('--remote-debugging-address=127.0.0.1'));
  assert.ok(args.includes('--remote-debugging-port=18801'));
  assert.ok(args.includes('--disable-renderer-backgrounding'));
  assert.ok(args.includes('--disable-background-timer-throttling'));
  assert.ok(args.includes('--disable-backgrounding-occluded-windows'));
  assert.equal(args.at(-1), 'https://www.bitbase.com/futures/trade/btc_usdt');
  assert.throws(() => bitbaseChromeArgs({ BITBASE_CDP_PORT: '80' }), /port between/);
});
