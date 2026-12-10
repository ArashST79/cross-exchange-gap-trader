import { GetObjectCommand } from '@aws-sdk/client-s3';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { storageConfig, storageClient, putObject, sha256 } from '../src/research/storage.mjs';
import { gzipSync } from 'node:zlib';
if (process.argv[2] === 'probe') {
  const config = await storageConfig();
  const client = storageClient(config);
  try {
    const body = gzipSync(JSON.stringify({ type: 'connectivity-test', at: new Date().toISOString(), containsTrades: false }));
    const key = `verification/${randomUUID()}.json.gz`;
    await putObject(client, config)(key, body, sha256(body));
    const response = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: key }), { abortSignal: AbortSignal.timeout(20000) });
    if (sha256(await response.Body.transformToByteArray()) !== sha256(body)) throw Error('readback_checksum_mismatch');
    console.log(JSON.stringify({ success: true, bucket: config.bucket, key, bytes: body.length, checksumVerified: true }));
  } finally { client.destroy(); }
} else {
  const root = resolve(process.env.LBANK_RUNTIME_DIR || 'journals/lbank-cycle');
  try { console.log(await readFile(join(root, 'research-upload/status.json'), 'utf8')); }
  catch { console.log('No research uploader status yet. It starts with the updated LBank runner.'); }
}
