#!/usr/bin/env node
// Session harvester for bulk-account operation.
//
// Log into LBank in ANY Chrome tab once, then run:
//   node --env-file=.env scripts/harvest-session.mjs <account-name>
// It lifts {token, uid, deviceId} from the signed-in page and stores
//   sessions/<account>.json  — everything the runner needs to sign forever.
// Chrome can be closed afterwards; until the venue rotates the token, no
// browser is required at runtime.
process.env.CDP_HOST ??= '127.0.0.1';
process.env.CDP_PORT ??= '18800';

import { mkdir, writeFile } from 'node:fs/promises';
const name = process.argv[2];
if (!name || !/^[\w-]{1,40}$/.test(name)) {
  console.error('usage: node scripts/harvest-session.mjs <account-name>');
  process.exit(2);
}

const lib = await import('../src/lbank/lbank-lib.mjs');
const raw = await lib.pageRun(`return JSON.stringify({
  token: (() => { try { const root = JSON.parse(localStorage.getItem('persist:root') || '{}'); const st = root.state || root; return st.auth?.token ?? null; } catch { return null; } })(),
  uid: (() => { try { return JSON.parse(localStorage.getItem('userInfo') || '{}').openId ?? null; } catch { return null; } })(),
  deviceId: (() => { let d=''; try { const sa = JSON.parse(localStorage.getItem('sensorsdata2015jssdkcross') || '{}'); d = (sa.identities && sa.identities.lb_deviceid) || ''; } catch {} if (!d) d = localStorage.getItem('lb_device_id') || ''; return d; })(),
  userAgent: navigator.userAgent,
})`);
const parsed = JSON.parse(String(raw));
if (!parsed.token) {
  console.error('NO TOKEN found — is this tab logged in? Open lbank.com futures page first.');
  try { await lib.closePage(); } catch {}
  process.exit(3);
}
// Minimal headers mirroring the live page set; keep HMAC inputs identical.
const session = {
  account: name,
  harvestedAt: new Date().toISOString(),
  userAgent: parsed.userAgent,
  origin: 'https://www.lbank.com',
  referer: 'https://www.lbank.com/futures/',
  uaData: null,
  headers: {
    'Content-Type': 'application/json', 'Accept-language': 'fa',
    'ex-browser-name': 'Chrome', 'ex-browser-version': '157.0.0.0',
    'ex-os-name': 'Windows NT', 'ex-os-version': '10.0.0',
    'ex-client-source': 'WEB', 'ex-client-type': 'WEB', 'ex-language': 'fa',
    'ex-device-id': parsed.deviceId ?? '', 'ex-client-version-code': '20251120',
    'ex-client-channel': 'WEB', 'ex-uid': parsed.uid ?? '',
    'ex-token': parsed.token, 'source': '4', 'versionFlage': 'true',
    'businessVersionCode': '202',
  },
};
await mkdir('sessions', { recursive: true });
const file = `sessions/${name}.json`;
await writeFile(file, JSON.stringify(session, null, 2) + '\n');
console.log('session saved →', file);
console.log('uid:', parsed.uid, '| deviceId:', JSON.stringify(parsed.deviceId), '| token head:', String(parsed.token).slice(0, 8) + '…');
try { await lib.closePage(); } catch {}
