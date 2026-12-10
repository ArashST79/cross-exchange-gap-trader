import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareWeexChrome, futuresUrl } from './start-weex.mjs';

function fixture({ running = false, occupied = false, tabs = [] } = {}) {
  const calls = [], launches = [];
  const options = {
    root: process.cwd(), env: {}, pause: async () => {},
    available: async () => !occupied,
    locateChrome: () => 'fixture-chrome',
    launch: async (command, args) => { launches.push({ command, args }); running = true; },
    request: async url => { calls.push(url); if (!running) throw Error('offline'); return { webSocketDebuggerUrl: 'ws://127.0.0.1/fixture' }; },
    connect: async () => ({
      async send(method, params) { calls.push({ method, params }); return { targetInfos: tabs }; },
      close() { calls.push('closed'); },
    }),
  };
  return { calls, launches, options };
}

test('WEEX launcher opens a dedicated visible CDP browser and only creates a sign-in tab', async () => {
  const f = fixture();
  const result = await prepareWeexChrome(f.options);
  assert.equal(result.port, 18800);
  assert.equal(f.launches.length, 1);
  const args = f.launches[0].args;
  assert.ok(args.includes('--remote-debugging-address=127.0.0.1'));
  assert.ok(args.includes('--remote-debugging-port=18800'));
  assert.ok(args.some(arg => arg.startsWith('--user-data-dir=') && arg.endsWith('chrome-profile')));
  assert.ok(!args.includes('--headless'));
  assert.deepEqual(f.calls.filter(c => c.method).map(c => c.method), ['Target.getTargets', 'Target.createTarget']);
  assert.deepEqual(f.calls.find(c => c.method === 'Target.createTarget').params, { url: futuresUrl });
  assert.equal(f.calls.at(-1), 'closed');
});

test('existing WEEX tab is activated without launching Chrome or reloading another venue', async () => {
  const f = fixture({ running: true, tabs: [
    { type: 'page', url: 'https://www.lbank.com/futures/btcusdt', targetId: 'lbank' },
    { type: 'page', url: futuresUrl + 'BTC-USDT', targetId: 'weex' },
  ] });
  await prepareWeexChrome(f.options);
  assert.equal(f.launches.length, 0);
  assert.deepEqual(f.calls.find(c => c.method === 'Target.activateTarget').params, { targetId: 'weex' });
  assert.ok(!f.calls.some(c => c.method === 'Target.createTarget' || c.method === 'Page.reload'));
});

test('an occupied non-CDP port is rejected without touching any process', async () => {
  const f = fixture({ occupied: true });
  await assert.rejects(prepareWeexChrome(f.options), /occupied/);
  assert.equal(f.launches.length, 0);
});

test('custom WEEX port is used for discovery and browser launch', async () => {
  const f = fixture(); f.options.env = { WEEX_CDP_PORT: '18810' };
  const result = await prepareWeexChrome(f.options);
  assert.equal(result.port, 18810);
  assert.ok(f.launches[0].args.includes('--remote-debugging-port=18810'));
  assert.ok(f.calls.filter(c => typeof c === 'string' && c.startsWith('http')).every(c => c.startsWith('http://127.0.0.1:18810/')));
});

test('Chrome startup failure is reported without connecting to a page', async () => {
  const f = fixture(); f.options.request = async () => { throw Error('offline'); };
  await assert.rejects(prepareWeexChrome(f.options), /did not expose CDP/);
  assert.ok(!f.calls.some(c => c.method));
});
