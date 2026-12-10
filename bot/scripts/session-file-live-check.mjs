#!/usr/bin/env node
// Live chrome-free verification: with LBANK_SESSION_FILE set, read positions,
// open orders and the wallet balance entirely from Node over direct h2.
// No CDP connection is needed; Chrome can be closed.
// Usage: node --env-file=.env scripts/session-file-live-check.mjs sessions/<name>.json
import { createLbankTransport } from '../src/live/lbank-transport.mjs';

const sessionFile = process.argv[2];
if (!sessionFile) { console.error('usage: node scripts/session-file-live-check.mjs <session.json>'); process.exit(2); }

process.env.LBANK_DIRECT_ORDERS = '1';
process.env.LBANK_DIRECT_H2 = '1';
process.env.LBANK_DIRECT_AFTER_ENTRIES = '2';

const transport = await createLbankTransport({ sessionFile });
await transport.warm();

const t0 = performance.now();
const balance = await transport.marginBalance();
const balanceMs = (performance.now() - t0).toFixed(1);
console.log('wallet balance:', balance, 'USDT (' + balanceMs + ' ms, direct h2)');

const t1 = performance.now();
const orders = await transport.request({ path: '/cfd/query/v1.0/Order', gapMs: 0 });
console.log('open orders:', JSON.stringify(orders.data?.data ?? orders.data)?.slice(0, 200),
  '(' + (performance.now() - t1).toFixed(1) + ' ms)');

const t2 = performance.now();
const positions = await transport.request({ path: '/cfd/query/v1.0/Position?ProductGroup=SwapU', gapMs: 0 });
const rows = positions.data?.data ?? [];
console.log('positions:', rows.length, '(' + (performance.now() - t2).toFixed(1) + ' ms)');
for (const row of rows.slice(0, 5)) {
  console.log('  ', row.InstrumentID, 'qty', row.Position, 'dir', row.PosiDirection);
}

console.log('all signed traffic left from Node; no browser involved.');
await transport.close();
process.exit(0);
