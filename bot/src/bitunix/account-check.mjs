import { createHash, randomBytes } from 'node:crypto';

const digest = value => createHash('sha256').update(value).digest('hex');
const origin = 'https://fapi.bitunix.com';

export async function checkAccount({ apiKey, apiSecret, fetchImpl = fetch }) {
  if (!apiKey || !apiSecret) throw Error('Set BITUNIX_API_KEY and BITUNIX_API_SECRET in the local environment');
  async function read(path, params = {}) {
    const keys = Object.keys(params).sort();
    const query = keys.map(key => key + params[key]).join('');
    const url = new URL(path, origin);
    for (const key of keys) url.searchParams.append(key, params[key]);
    const nonce = randomBytes(8).toString('hex');
    const timestamp = String(Date.now());
    const sign = digest(digest(nonce + timestamp + apiKey + query) + apiSecret);
    const response = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(6500),
      headers: { 'api-key': apiKey, nonce, timestamp, sign, language: 'en-US', Accept: 'application/json' } });
    if (!response.ok) throw Error(path + ' HTTP ' + response.status);
    const payload = await response.json();
    if (payload.code !== 0) throw Error(path + ' Bitunix code ' + (Number.isInteger(payload.code) ? payload.code : 'unknown'));
    return payload.data;
  }
  const [positions, pending, triggers] = await Promise.all([
    read('/api/v1/futures/position/get_pending_positions', { includeSubAccounts: 'false' }),
    read('/api/v1/futures/trade/get_pending_orders'),
    read('/api/v1/futures/tpsl/get_pending_orders'),
  ]);
  const count = payload => {
    if (Array.isArray(payload)) return payload.length;
    if (Array.isArray(payload?.orderList) && Number.isInteger(payload.total) &&
        payload.total >= payload.orderList.length) return payload.total;
    return null;
  };
  const checks = { positionCount: Array.isArray(positions) ? positions.length : null,
    pendingOrderCount: count(pending), tpSlOrderCount: count(triggers) };
  if (Object.values(checks).some(value => value === null)) throw Error('Unexpected Bitunix exposure response');
  return { ...checks, flat: Object.values(checks).every(value => value === 0) };
}
