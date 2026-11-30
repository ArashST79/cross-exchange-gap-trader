import assert from 'node:assert/strict';
import test from 'node:test';
import { NetworkTiming } from './network-timing.mjs';
import { LbankFuturesBroker, SEND } from '../live/lbank-broker.mjs';

function fixture() {
  const trace = new NetworkTiming();
  const handlers = new Map();
  trace.attach({ on: (event, handler) => handlers.set(event, handler) });
  const url = 'https://uuapi.rerrkvifj.com' + SEND + '?fixture=omit-me';
  return {
    trace,
    request(requestId, method, parent) {
      handlers.get('Network.requestWillBeSent')({
        requestId, timestamp: 1, wallTime: 1,
        request: { method, url, headers: { ignored: 'omit-me' }, postData: 'omit-me' },
        initiator: parent ? { type: 'preflight', requestId: parent } : {},
      });
    },
    response(requestId, headers) {
      handlers.get('Network.responseReceived')({
        requestId, timestamp: 1.01, response: { status: 200, headers },
      });
    },
    finish(requestId) {
      handlers.get('Network.loadingFinished')({ requestId, timestamp: 1.02 });
    },
  };
}

function orderTrace(preflightHeaders, { match = true, finish = true } = {}) {
  const f = fixture();
  f.request('order', 'POST');
  f.request('options', 'OPTIONS', match ? 'order' : 'unrelated');
  if (preflightHeaders !== undefined) f.response('options', preflightHeaders);
  if (finish) f.finish('options');
  f.response('order', { 'Access-Control-Max-Age': '987' });
  f.finish('order');
  return f.trace.take(SEND, 'POST', 1000);
}

test('only the paired OPTIONS response supplies preflight cache metadata', () => {
  const cases = [
    [{ 'AcCeSs-CoNtRoL-MaX-aGe': ' 600\t' }, 'valid', 600],
    [{ 'Access-Control-Max-Age': '0' }, 'valid', 0],
    [{}, 'absent', null],
    [{ 'Access-Control-Max-Age': 'omit-me' }, 'invalid', null],
    [{ 'Access-Control-Max-Age': '5', 'access-control-max-age': '6' }, 'invalid', null],
    [{ 'Access-Control-Max-Age': '9007199254740993' }, 'invalid', null],
    [undefined, 'response_unavailable', null],
  ];
  for (const [headers, status, seconds] of cases) {
    const record = orderTrace(headers);
    assert.equal(record.preflight_max_age_status, status);
    assert.equal(record.preflight_max_age_seconds, seconds);
    assert.ok(record.preflight_ms > 0);
    assert.ok(!JSON.stringify(record).includes('omit-me'));
  }
  const unmatched = orderTrace({ 'Access-Control-Max-Age': '600' }, { match: false });
  assert.equal(unmatched.preflight_max_age_status, 'no_match');
  assert.equal(unmatched.preflight_max_age_seconds, null);
  assert.equal(unmatched.preflight_ms, null);
  const pending = orderTrace({ 'Access-Control-Max-Age': '30' }, { finish: false });
  assert.equal(pending.preflight_max_age_status, 'valid');
  assert.equal(pending.preflight_max_age_seconds, 30);
  assert.equal(pending.preflight_ms, null);
});

test('order journal records cache diagnostics only when browser timing exists', async () => {
  const network = orderTrace({ 'Access-Control-Max-Age': '75' });
  for (const trace of [network, null]) {
    const rows = [];
    const broker = new LbankFuturesBroker({
      transport: { request: async () => ({ status: 200, code: 200, data: { OrderID: '1' }, network: trace }) },
      journal: async row => rows.push(row),
      authorization: { approved: true, grants: { submitOrders: true },
        scope: { symbols: ['TEST'], maxBaseQuantity: 2, maxOrderNotionalUsdt: 2, maxTotalNotionalUsdt: 2 } },
      volumeMultiple: 1,
    });
    await broker.submitIoc({ clientOrderId: 'test', symbol: 'TEST', side: 'buy', quantity: 1, price: 1 });
    const timing = rows.find(row => row.event === 'order_send_returned').timing;
    if (trace) {
      assert.equal(timing.network.preflight_max_age_status, 'valid');
      assert.equal(timing.network.preflight_max_age_seconds, 75);
      assert.equal(timing.wire.browserPreflightMs, trace.preflight_ms);
    } else {
      assert.equal(timing.network, null);
      assert.equal(timing.wire.browserPreflightMs, null);
    }
    assert.ok(!JSON.stringify(timing).includes('omit-me'));
  }
});
