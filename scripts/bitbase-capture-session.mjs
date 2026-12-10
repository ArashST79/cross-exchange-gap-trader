import { writeFile } from 'node:fs/promises';
import { connectBitbase } from '../src/bitbase/cdp-session.mjs';
import { createDirectH2, CHROME_ACCEPT_ENCODING } from '../src/live/lbank-direct-h2.mjs';

// Bootstrap a direct session from the signed-in tab. Only account reads are sent.
const file = process.argv[2];
if (!file) throw Error('Usage: node scripts/bitbase-capture-session.mjs <private-session-file>');
const path = '/fapi/user/v1/account/info';
const cdp = await connectBitbase();
const transport = createDirectH2({ authority: 'www.bitbase.com' });
try {
  await cdp.send('Network.enable');
  let requestId, requestHeaders;
  const extra = new Map();
  const offRequest = cdp.on('Network.requestWillBeSent', ({ requestId: id, request }) => {
    const url = new URL(request.url);
    if (url.origin === 'https://www.bitbase.com' && url.pathname === path && request.method === 'GET') {
      requestId = id;
      requestHeaders = request.headers;
    }
  });
  const offExtra = cdp.on('Network.requestWillBeSentExtraInfo', ({ requestId: id, headers }) => {
    if (extra.size < 64) extra.set(id, headers);
  });
  let observed;
  try {
    observed = await cdp.eval(`(async () => {
      const data = await window.__next_require__(92920).E$.get('${path}');
      return { accountId: String(data?.accountId), symbol: location.pathname.split('/').at(-1) };
    })()`);
  } finally { offRequest(); offExtra(); }
  const received = Object.fromEntries(Object.entries({ ...requestHeaders, ...extra.get(requestId) })
    .map(([key, value]) => [key.toLowerCase(), value]));
  const allowed = ['authorization', 'token', 'accept', 'accept-language', 'lang', 'api-version', 'client-code',
    'client-device-name', 'visitor-id', 'device', 'trace-ts', 'origin', 'referer', 'sec-fetch-dest',
    'sec-fetch-mode', 'sec-fetch-site', 'sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform', 'user-agent', 'priority'];
  const headers = Object.fromEntries(allowed.filter(key => received[key]).map(key => [key, received[key]]));
  headers['accept-encoding'] = CHROME_ACCEPT_ENCODING;
  if (!headers.authorization || !/^\d+$/.test(observed.accountId) || !/^[a-z0-9]+_usdt$/.test(observed.symbol))
    throw Error('Bitbase signed-in session could not be identified');
  async function verify() {
    const result = await transport.post({ path, headers, method: 'GET', signal: AbortSignal.timeout(5000) });
    if (result.status !== 200) return false;
    try { return String(JSON.parse(result.body).result?.accountId) === observed.accountId; }
    catch { return false; }
  }
  if (!await verify()) throw Error('Bitbase rejected the direct bearer session');
  await writeFile(file, JSON.stringify({ ...observed, headers }), { mode: 0o600, flag: 'wx' });
  console.log('Verified and saved a direct Bitbase session locally. No order was submitted.');
} finally {
  await transport.close();
  cdp.close();
}
