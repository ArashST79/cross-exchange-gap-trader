import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chromeArgs, profile } from '../../scripts/start-darkex-chrome.mjs';
import { darkexControl } from '../dashboard/darkex-control.mjs';
import { connectVenue, controlTabs, controlUrl } from './venue.mjs';

const page = { type: 'page', id: 'target', url: controlUrl };
test('dedicated profile, loopback and exact control URL agree with the launcher', () => {
  const args = chromeArgs(18802);
  assert.ok(args.includes('--remote-debugging-address=127.0.0.1'));
  assert.ok(args.includes('--remote-debugging-port=18802'));
  assert.ok(args.includes('--user-data-dir=' + profile));
  assert.ok(args.includes('--disable-background-timer-throttling'));
  assert.ok(args.includes('--disable-renderer-backgrounding'));
  assert.ok(args.includes('--disable-backgrounding-occluded-windows'));
  assert.equal(args.at(-1), controlUrl);
  assert.deepEqual(controlTabs([{ ...page, type: 'worker' }, { ...page, url: controlUrl + '?x' }, page]), [page]);
  assert.throws(() => chromeArgs(0));
});

test('preflight attaches through the browser socket, uses the child session and reads only', async t => {
  const original = { fetch, WebSocket };
  t.after(() => Object.assign(globalThis, original));
  const port = 18802;
  const endpoint = 'http://127.0.0.1:' + port;
  const browser = 'ws://127.0.0.1:' + port + '/devtools/browser/fake';
  const frames = [];
  let pages = [page, page], closed = false;
  globalThis.fetch = async url => {
    if (url === endpoint + '/json/list') return Response.json(pages);
    assert.equal(url, endpoint + '/json/version');
    return Response.json({ webSocketDebuggerUrl: browser });
  };
  globalThis.WebSocket = class {
    constructor(url) {
      assert.equal(url, browser);
      this.readyState = 1;
      queueMicrotask(() => this.onopen());
    }
    send(data) {
      const frame = JSON.parse(data);
      frames.push(frame);
      const result = frame.method === 'Target.attachToTarget' ? { sessionId: 'child' } : { result: { value: [] } };
      queueMicrotask(() => this.onmessage({ data: JSON.stringify({ id: frame.id, result }) }));
    }
    close() { closed = true; }
  };
  await assert.rejects(connectVenue(port), /exactly one/);
  pages = [page];
  const venue = await connectVenue(port);
  try { assert.deepEqual(await venue.call('open'), []); } finally { venue.close(); }
  assert.equal(closed, true);
  assert.equal(frames.length, 2);
  assert.equal(frames[0].method, 'Target.attachToTarget');
  assert.equal(frames[0].sessionId, undefined);
  assert.deepEqual(frames[0].params, { targetId: 'target', flatten: true });
  assert.equal(frames[1].method, 'Runtime.evaluate');
  assert.equal(frames[1].sessionId, 'child');
  assert.equal(frames[1].params.awaitPromise, true);
  assert.equal(frames[1].params.returnByValue, true);
  assert.doesNotMatch(frames[1].params.expression, /createFutureOrder|updateLeverage/);
});

test('a lock blocks manual start, and stop drains the current child exactly once', () => {
  let locked = true, started = 0, drains = 0;
  const child = Object.assign(new EventEmitter(), { connected: true, send(message) {
    assert.equal(message, 'drain');
    drains++;
  } });
  const control = darkexControl({ locked: () => locked, launch() { started++; return child; } });
  assert.equal(control.action('start-live'), false);
  assert.equal(started, 0);
  locked = false;
  assert.equal(control.action('start-live'), true);
  assert.equal(control.action('start-live'), false);
  child.emit('message', 'ready');
  assert.equal(control.state().canStop, true);
  assert.equal(control.action('stop-live'), true);
  assert.equal(control.action('stop-live'), false);
  assert.equal(control.state().canStart, false);
  child.emit('close', 0);
  assert.equal(control.state().canStart, true);
  assert.equal(drains, 1);
  assert.equal(started, 1);
});
