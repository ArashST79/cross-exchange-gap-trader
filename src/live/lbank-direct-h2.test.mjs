import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import zlib from 'node:zlib';
import {
  createDirectH2, CHROME_ALPN, CHROME_SETTINGS, DIRECT_AUTHORITY,
} from './lbank-direct-h2.mjs';

class FakeSession extends EventEmitter {
  constructor() {
    super();
    this.closed = false;
    this.destroyed = false;
    this.streams = [];
  }
  setLocalWindowSize(size) { this.connectionWindow = size; }
  request(headers) {
    const stream = new FakeStream(headers);
    this.streams.push(stream);
    return stream;
  }
}

// Streams stay silent until a test drives their events.
class FakeStream extends EventEmitter {
  constructor(headers) {
    super();
    this.headers = headers;
    this.written = [];
    this.aborted = false;
  }
  end(body) { this.written.push(body); }
  close(code) { this.aborted = true; }
}

function recordingConnect(log) {
  return function connect(url, options) {
    const session = new FakeSession();
    log.push({ url, options, session });
    setImmediate(() => session.emit('connect'));
    return session;
  };
}

function respond(stream, { status = 200, encoding = null, payload }) {
  const raw = Buffer.from(JSON.stringify(payload));
  const encoded = encoding === 'gzip' ? zlib.gzipSync(raw) : raw;
  const headers = encoding ? { ':status': status, 'content-encoding': encoding } : { ':status': status };
  stream.emit('response', headers);
  stream.emit('data', encoded);
  stream.emit('close');
}

async function tickUntil(condition, limitMs = 500) {
  const startedAt = Date.now();
  while (!condition()) {
    if (Date.now() - startedAt > limitMs) throw new Error('test_condition_never_met');
    await new Promise(resolve => setImmediate(resolve));
  }
}

test('direct h2 connects once with Chrome-like protocol settings and reuses the session', async () => {
  const log = [];
  const client = createDirectH2({ connect: recordingConnect(log) });
  await client.warm();
  const pending1 = client.post({
    path: '/cfd/cff/v1/SendOrderInsert',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ Volume: 1 }),
  });
  await tickUntil(() => log[0].session.streams.length);
  respond(log[0].session.streams[0], { payload: { code: 200 } });
  assert.deepEqual((await pending1).body, JSON.stringify({ code: 200 }));
  const pending2 = client.post({
    path: '/cfd/cff/v1/SendOrderInsert',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ Volume: 1 }),
  });
  await tickUntil(() => log[0].session.streams.length >= 2);
  respond(log[0].session.streams[1], { payload: { code: 200 } });
  await pending2;
  assert.equal(log.length, 1, 'a warm session must not reconnect');
  const [record] = log;
  assert.equal(record.url, `https://${DIRECT_AUTHORITY}`);
  assert.deepEqual(record.options.ALPNProtocols, CHROME_ALPN);
  assert.ok(record.options.ciphers.startsWith('TLS_AES_128_GCM_SHA256'),
    'Chrome TLS 1.3 suites must come first');
  assert.ok(record.options.sigalgs.includes('ecdsa_secp256r1_sha256'));
  assert.equal(record.options.ecdhCurve, 'X25519:P-256:P-384');
  assert.deepEqual(record.options.settings, CHROME_SETTINGS);
  assert.equal(record.session.connectionWindow, 15728640);
  // Pseudo headers come first in Chrome's order and every name stays lowercase.
  const sent = record.session.streams[0].headers;
  const keys = Object.keys(sent);
  assert.deepEqual(keys.slice(0, 4), [':method', ':authority', ':scheme', ':path']);
  for (const key of keys) assert.equal(key, key.toLowerCase());
  assert.equal(sent[':path'], '/cfd/cff/v1/SendOrderInsert');
});

test('a closed session reconnects on the next post', async () => {
  const log = [];
  const client = createDirectH2({ connect: recordingConnect(log) });
  await client.warm();
  const pending1 = client.post({ path: '/x', headers: {}, body: '{}' });
  await tickUntil(() => log[0].session.streams.length);
  respond(log[0].session.streams[0], { payload: {} });
  await pending1;
  log[0].session.destroyed = true;
  log[0].session.emit('close');
  const pending2 = client.post({ path: '/x', headers: {}, body: '{}' });
  await tickUntil(() => (log[1]?.session.streams.length ?? 0));
  respond(log[1].session.streams[0], { payload: {} });
  await pending2;
  assert.equal(log.length, 2, 'destroyed session must reconnect before the next send');
});

test('aborts reject the post without resolving after the deadline', async () => {
  const holder = {};
  const connect = () => {
    const session = new FakeSession();
    holder.latest = session;
    setImmediate(() => session.emit('connect'));
    return session;
  };
  const client = createDirectH2({ connect });
  await client.warm();
  const controller = new AbortController();
  const pending = client.post({
    path: '/x', headers: {}, body: '{}',
    signal: controller.signal,
  });
  await tickUntil(() => holder.latest.streams.length);
  controller.abort(new Error('too late'));
  await assert.rejects(pending, /direct_h2_cancelled/);
  assert.equal(holder.latest.streams.length, 1, 'the stream must have been opened once');
});

test('aborting before the connection is ready opens no order stream', async () => {
  const log = [];
  const client = createDirectH2({ connect: recordingConnect(log) });
  const controller = new AbortController();
  const pending = client.post({ path: '/x', headers: {}, body: '{}', signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, /direct_h2_cancelled/);
  assert.equal(log[0].session.streams.length, 0);
});

test('responses decode gzip bodies and expose an h2 protocol marker', async () => {
  const log = [];
  const client = createDirectH2({ connect: recordingConnect(log) });
  await client.warm();
  const pending = client.post({ path: '/x', headers: {}, body: '{}' });
  await tickUntil(() => log[0].session.streams.length);
  respond(log[0].session.streams[0],
    { encoding: 'gzip', payload: { code: 200, data: { OrderID: 'g' } } });
  const response = await pending;
  assert.equal(response.status, 200);
  assert.equal(response.protocol, 'h2');
  assert.deepEqual(JSON.parse(response.body), { code: 200, data: { OrderID: 'g' } });
  assert.ok(Number.isFinite(response.timing.response_body_ms));
});
