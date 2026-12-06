import { parentPort, workerData } from 'node:worker_threads';
import { mkdir, readFile, readdir, open, stat } from 'node:fs/promises';
import { join, basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { storageConfig, storageClient, UploadQueue, putObject, atomicJson } from './storage.mjs';
const root = join(workerData.runtime, 'research-upload');
await mkdir(root, { recursive: true });
const config = await storageConfig();
const client = storageClient(config);
const queue = new UploadQueue(join(root, 'pending'), putObject(client, config));
await queue.init();
let installation;
try { installation = JSON.parse(await readFile(join(root, 'installation.json'), 'utf8')); }
catch { installation = { id: randomUUID() }; await atomicJson(join(root, 'installation.json'), installation); }
const sessionId = workerData.sessionId;
const accountKey = workerData.accountUid ? encodeURIComponent(workerData.accountUid) : 'unattributed';
const accountPrefix = workerData.venue === 'bitbase' ? 'v1/venues/bitbase/accounts' : 'v1/accounts';
const prefix = `${accountPrefix}/${accountKey}/installations/${installation.id}/sessions/${sessionId}`;
const metadata = { schemaVersion: 1, sessionId, accountUid: workerData.accountUid,
  accountLabel: workerData.accountLabel || null, identityBasis: 'session-start observation; restart runner after account switch',
  installationId: installation.id, startedAt: workerData.startedAt,
  beforeMs: 1000, afterMs: 3000, timestampBasis: 'local receipt; exchange time stored separately',
  coverage: 'accepted feed updates in existing Market buffers; not exchange-wide tick completeness',
  fundingHistory: 'not fetched by this recorder', ...workerData.settings };
const manifestPath = join(root, sessionId + '.session.json');
if (workerData.journalPath) await atomicJson(manifestPath, { prefix, journal: workerData.journalPath, metadata });
await queue.enqueue(prefix + '/session.json.gz', metadata);
if (workerData.accountUid) await queue.enqueue(`${accountPrefix}/${accountKey}/account.json.gz`,
  { accountUid: workerData.accountUid, accountLabel: workerData.accountLabel || null, observedAt: Date.now() });
let uploaded = 0, lastUploadAt = null, error = null, uploading;
async function tail(manifestName) {
  const manifest = JSON.parse(await readFile(join(root, manifestName), 'utf8'));
  const path = join(workerData.runtime, basename(manifest.journal));
  const cursorPath = join(root, manifestName + '.cursor.json');
  let cursor = { offset: 0, generation: 0 };
  try { cursor = JSON.parse(await readFile(cursorPath, 'utf8')); } catch {}
  let file;
  try { file = await open(path, 'r'); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
  try {
    const size = (await file.stat()).size;
    if (size < cursor.offset) { cursor.offset = 0; cursor.generation++; }
    if (size === cursor.offset) return;
    const buffer = Buffer.alloc(Math.min(2 * 1024 * 1024, size - cursor.offset));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, cursor.offset);
    const end = buffer.subarray(0, bytesRead).lastIndexOf(10);
    if (end < 0) {
      // Never silently skip an oversized/torn record.
      if (bytesRead === buffer.length && size - cursor.offset >= 2 * 1024 * 1024) throw Error('journal_record_exceeds_2MB');
      return;
    }
    const rows = buffer.subarray(0, end).toString('utf8').split('\n').filter(Boolean).map(line => {
      try { return JSON.parse(line); } catch { return { event: 'corrupt_journal_row', bytes: Buffer.byteLength(line) }; }
    });
    const next = cursor.offset + end + 1;
    await queue.enqueue(`${manifest.prefix}/journal/${cursor.generation}-${cursor.offset}-${next}.json.gz`,
      { ...manifest.metadata, kind: 'journal', byteStart: cursor.offset, byteEnd: next, rows });
    // Queue first, cursor second: retry after a crash overwrites the same object.
    await atomicJson(cursorPath, { offset: next, generation: cursor.generation });
  } finally { await file.close(); }
}
async function status() {
  await atomicJson(join(root, 'status.json'), { enabled: true, sessionId, accountUid: workerData.accountUid,
    updatedAt: Date.now(), uploaded, lastUploadAt, error,
    pendingObjects: (await readdir(queue.dir)).filter(n => n.endsWith('.json')).length });
}
let chain = Promise.resolve();
const serialize = fn => { chain = chain.then(fn).catch(async e => {
  error = e?.name + ':' + (e?.code || 'research_io_error');
  parentPort.postMessage({ type: 'error', error });
  await status().catch(() => {});
}); return chain; };
parentPort.on('message', message => {
  serialize(async () => {
    if (message.type === 'records') await queue.enqueue(`${prefix}/${message.kind}/${message.id}.json.gz`,
      { ...metadata, kind: message.kind, ...message.data });
    if (message.type === 'close') {
      clearInterval(timer);
      await sweep();
      await uploading;
      await status();
      client.destroy();
      parentPort.postMessage({ type: 'closed' });
      parentPort.close();
    } else parentPort.postMessage({ type: 'received' });
  });
});
async function sweep() {
  for (const name of (await readdir(root)).filter(n => n.endsWith('.session.json'))) await tail(name);
  if (config.enabled && !uploading) {
    // Network retries must not block persistence of incoming records.
    uploading = queue.drain(20).then(count => {
      uploaded += count;
      if (count) lastUploadAt = Date.now();
      error = null;
    }).catch(e => {
      error = e.name + ':' + (e.code || 'upload_failed');
      parentPort.postMessage({ type: 'error', error });
    }).finally(() => { uploading = null; });
  }
  await status();
}
const timer = setInterval(() => serialize(sweep), 10_000);
parentPort.postMessage({ type: 'ready' });
serialize(sweep);
