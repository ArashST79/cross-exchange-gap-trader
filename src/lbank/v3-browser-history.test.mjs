import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { readHistoryPage } from './v3-browser-history.mjs';

const origin = 'https://www.lbank.com';
for (const [kind, route, key] of [
  ['fills', 'query_trade_his', 'list'], ['orders', 'query_orders_his', 'itemList'],
]) {
  test(`reads only the requested ${kind} response and preserves a long order ID`, async () => {
    const events = new EventEmitter();
    const rows = [{ symbol: 'SOPHUSDT', orderId: '18446744073709551614' }];
    const commands = [];
    const cdp = {
      on(event, fn) { events.on(event, fn); return () => events.off(event, fn); },
      async send(cmd, args) {
        commands.push([cmd, args]);
        if (cmd === 'Network.getResponseBody') return { body: Buffer.from(JSON.stringify({
          code: 200, data: { [key]: rows },
        })).toString('base64'), base64Encoded: true };
      },
    };
    const page = readHistoryPage(cdp, origin, kind, { onReady() {
      for (const [id, host, endpoint] of [['a', 'https://example.org', route],
        ['b', origin, 'another_endpoint'], ['c', origin, route]]) {
        events.emit('Network.responseReceived', { requestId: id, response: {
          url: host + '/lbk-api/future/trading/query_his/' + endpoint, status: 200,
        } });
        events.emit('Network.loadingFinished', { requestId: id });
      }
    } });
    assert.deepEqual(await page, rows);
    assert.deepEqual(commands, [['Network.enable', undefined], ['Network.getResponseBody', { requestId: 'c' }]]);
    assert.deepEqual(events.eventNames(), []);
  });
}
