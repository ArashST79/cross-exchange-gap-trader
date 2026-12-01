import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { UploadQueue, redact, sha256 } from './storage.mjs';
import { marketWindow } from './recorder.mjs';

test('offline queue survives restart, retries identical key, and strips login material', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'research-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let calls = 0;
  const put = async (key, body, checksum) => {
    calls++;
    assert.equal(key, 'account/session/orders.json.gz');
    assert.equal(sha256(body), checksum);
    const record = JSON.parse(gunzipSync(body));
    assert.equal(record.rows[0].headers, '[REDACTED]');
    assert.equal(record.rows[0].price, 1.25);
    if (calls === 1) throw Error('network_down');
  };
  let queue = new UploadQueue(dir, put);
  await queue.init();
  await queue.enqueue('account/session/orders.json.gz', { rows: [{ price: 1.25, headers: { 'ex-token': 'secret' } }] });
  await assert.rejects(queue.drain(), /network_down/);
  assert.equal((await readdir(dir)).length, 1);
  queue = new UploadQueue(dir, put);
  await queue.drain();
  assert.equal((await readdir(dir)).length, 0);
  assert.equal(calls, 2);
});

test('window includes depth and invalidations, excludes outside rows, preserves clock domains', () => {
  const q = ms => ({ at: { wallMs: ms, monoMs: ms - 100 }, exchangeMs: ms - 20, bid: 1, ask: 2 });
  const market = { rows: new Map([['TESTUSDT', {
    binance: [q(10), q(1000), q(2000), q(5000), q(5001)],
    binanceBook: [], lbank: [{ ...q(1900), levels: { bids: [[1, 100]] } }, { at: { wallMs: 2100 }, invalid: true }],
  }]]) };
  const result = marketWindow(market, 'TESTUSDT', 2000, 5100);
  assert.equal(result.streams.binance.count, 3);
  assert.equal(result.streams.binance.preceding.at.wallMs, 10);
  assert.equal(result.streams.lbank.rows[0].exchangeMs, 1880);
  assert.equal(result.streams.lbank.rows[0].levels.bids[0][1], 100);
  assert.equal(result.streams.lbank.rows[1].invalid, true);
  assert.equal(result.streams.binanceBook.empty, true);
  assert.equal(result.endedEarly, false);
  assert.equal(marketWindow(market, 'TESTUSDT', 2000, 2200).endedEarly, true);
});

test('nested credential redaction leaves account identifiers and order IDs', () => {
  assert.deepEqual(redact({ accountUid: 'A', orderId: 'B', nested: [{ cookie: 'x', secretAccessKey: 'y', token: 'z' }] }),
    { accountUid: 'A', orderId: 'B', nested: [{ cookie: '[REDACTED]', secretAccessKey: '[REDACTED]', token: '[REDACTED]' }] });
});

test('worker persists per-account chunks, recovers journal cursor, ignores torn tail', async t => {
  const runtime = await mkdtemp(join(tmpdir(), 'research-worker-'));
  t.after(() => rm(runtime, { recursive: true, force: true }));
  const configPath = join(runtime, 'config.json');
  await writeFile(configPath, JSON.stringify({ enabled: false, region: 'auto', endpoint: 'https://example.invalid', bucket: 'fixture', accessKeyId: 'test', secretAccessKey: 'test' }));
  const journalPath = 'live-multi-orders-fixture.jsonl';
  await writeFile(join(runtime, journalPath), '{"event":"order_ack","orderId":"123"}\n{"torn":');
  async function run(sessionId, accountUid) {
    const worker = new Worker(new URL('./worker.mjs', import.meta.url), {
      env: { ...process.env, RESEARCH_STORAGE_CONFIG: configPath },
      workerData: { runtime, sessionId, accountUid, journalPath, startedAt: 1000 },
    });
    t.after(() => worker.terminate());
    await once(worker, 'message');
    worker.postMessage({ type: 'close' });
    await once(worker, 'exit');
  }
  await run('session-a', 'account-a');
  const cursor = JSON.parse(await readFile(join(runtime, 'research-upload/session-a.session.json.cursor.json'), 'utf8'));
  assert.equal(cursor.offset, Buffer.byteLength('{"event":"order_ack","orderId":"123"}\n'));
  await run('session-b', 'account-b');
  const pending = join(runtime, 'research-upload/pending');
  const records = await Promise.all((await readdir(pending)).map(async name => JSON.parse(await readFile(join(pending, name), 'utf8'))));
  assert(records.some(r => r.key.startsWith('v1/accounts/account-a/')));
  assert(records.some(r => r.key.startsWith('v1/accounts/account-b/')));
  const journals = records.filter(r => r.key.includes('/journal/'));
  assert.equal(journals.length, 2);
  assert.equal(JSON.parse(gunzipSync(Buffer.from(journals[0].body, 'base64'))).rows.length, 1);
});
