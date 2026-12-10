import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { createDirectH2 } from '../src/live/lbank-direct-h2.mjs';

// Run from each candidate host. The default probe uses no credentials.
const [location = 'unlabeled', sessionFile] = process.argv.slice(2);
const credentials = sessionFile ? JSON.parse(await readFile(sessionFile, 'utf8')) : null;
const client = createDirectH2({ authority: 'www.bitbase.com' });
try {
  const start = performance.now();
  await client.warm();
  const connectMs = Math.round(performance.now() - start);
  const peerRttMs = [];
  const accountReadMs = [];
  for (let i = 0; i < 6; i++) {
    peerRttMs.push(Math.round(await client.ping() * 10) / 10);
    if (credentials && i < 3) {
      const result = await client.post({ path: '/fapi/user/v1/account/info', headers: credentials.headers,
        method: 'GET', signal: AbortSignal.timeout(5000) });
      if (result.status !== 200 || String(JSON.parse(result.body).result?.accountId) !== credentials.accountId)
        throw Error('Direct account read could not be verified');
      accountReadMs.push(Math.round(result.timing.fetch_to_headers_ms));
    }
    await delay(150);
  }
  console.log(JSON.stringify({ location, connectMs, peerRttMs, accountReadMs,
    basis: 'HTTP/2 peer ping and optional account read. Neither measures matching-engine latency.' }, null, 2));
} finally { await client.close(); }
