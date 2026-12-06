import { readFile, mkdir, writeFile, rename, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
const zip = promisify(gzip);
export const sha256 = body => createHash('sha256').update(body).digest('hex');
export async function storageConfig() {
  const path = process.env.RESEARCH_STORAGE_CONFIG ||
    join(homedir(), '.config', 'cross-exchange-gap-trader', 'research-storage.json');
  const config = JSON.parse(await readFile(path, 'utf8'));
  if (process.env.RESEARCH_UPLOAD_ENABLED === '0') config.enabled = false;
  return config;
}
export function storageClient(config) {
  return new S3Client({ region: config.region, endpoint: config.endpoint,
    credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
    maxAttempts: 2, requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED' });
}
// Never archive login material, headers, signing keys or browser storage.
export function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
    /token|password|secret|cookie|authorization|headers|signature|signingkey|localstorage/i.test(key)
      ? '[REDACTED]' : redact(item)]));
}
export async function atomicJson(path, value) {
  const temporary = path + '.' + randomUUID() + '.tmp';
  await writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
  await rename(temporary, path);
}
// A queued object is immutable and removed only after a successful PUT. Replaying
// the same key after a crash is idempotent. No trading process waits for R2.
export class UploadQueue {
  constructor(dir, put) { this.dir = dir; this.put = put; }
  async init() { await mkdir(this.dir, { recursive: true }); }
  async enqueue(key, document) {
    const body = await zip(Buffer.from(JSON.stringify(redact(document))), { level: 1 });
    const item = { key, sha256: sha256(body), body: body.toString('base64') };
    await atomicJson(join(this.dir, sha256(key) + '.json'), item);
    return item;
  }
  async drain(limit = 20) {
    let uploaded = 0;
    for (const name of (await readdir(this.dir)).filter(n => n.endsWith('.json')).sort().slice(0, limit)) {
      const path = join(this.dir, name);
      const item = JSON.parse(await readFile(path, 'utf8'));
      const body = Buffer.from(item.body, 'base64');
      if (sha256(body) !== item.sha256) throw Error('queue_checksum_mismatch');
      await this.put(item.key, body, item.sha256);
      await unlink(path);
      uploaded++;
    }
    return uploaded;
  }
}
export function putObject(client, config) {
  return (key, body, checksum) => client.send(new PutObjectCommand({
    Bucket: config.bucket, Key: key, Body: body, ContentType: 'application/gzip',
    Metadata: { sha256: checksum },
  }), { abortSignal: AbortSignal.timeout(20_000) });
}
