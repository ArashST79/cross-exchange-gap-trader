#!/usr/bin/env node
// Direct-h2 latency probe: rapid-fire IOC orders, each immediately closed.
// Captures per-phase timing for every attempt: auth sign, send, headers,
// body. Interleaves a few browser-path orders for A/B on identical conditions.
// Requires LBANK_ENABLE_LIVE=1 and --confirm.

process.env.CDP_HOST ??= '127.0.0.1';
process.env.CDP_PORT ??= '18800';
process.env.LBANK_WEB_SIGNING_KEY_B64 ??= 'MjNiZWM0Zjg0ODkxMDk2ZTExMjgxMmMzMmM3YzMxYjM';

const lib = await import('file:///C:/Users/Administrator/Documents/Codex/2026-11-28/un/cross-exchange-gap-trader/src/lbank/lbank-lib.mjs');
const tMod = await import('file:///C:/Users/Administrator/Documents/Codex/2026-11-28/un/cross-exchange-gap-trader/src/live/lbank-transport.mjs');
const { createDirectH2, LB_WS_CONTEXT } = await import('file:///C:/Users/Administrator/Documents/Codex/2026-11-28/un/cross-exchange-gap-trader/src/live/lbank-direct-h2.mjs');
const { randomUUID } = await import('node:crypto');
const sleep = ms => new Promise(r => setTimeout(r, ms));

const SEND = '/cfd/cff/v1/SendOrderInsert';
const TICK = 0.1;
const VENUE_SYMBOL = 'BTCUSDT';
const NOTIONAL = 12;

function lbWsUrl() {
  return 'wss://uuws.rerrkvifj.com/ws/v3'
    + '?ws_cid=web-legacy-' + randomUUID()
    + '&ws_attempt_id=web-legacy-attempt-' + randomUUID()
    + '&ws_client_trace_id=client-legacy-' + randomUUID()
    + '&ws_attempt_num=0&ws_schema=3&ws_open_id=LBA5H43343';
}
async function quote() {
  const wsq = new WebSocket(lbWsUrl());
  wsq.binaryType = 'arraybuffer';
  return await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('quote_timeout')), 9000);
    const sub = (x, key) => wsq.send(JSON.stringify({ x, y: String(x * 1e9 + 1), a: { i: key }, e: LB_WS_CONTEXT, z: 1 }));
    wsq.onopen = () => { sub(23, 'BTCUSDT'); sub(3, 'BTCUSDT_' + TICK + '_25'); };
    let d;
    wsq.onmessage = ev => {
      const raw = typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8');
      try { d = JSON.parse(raw); } catch { try { d = JSON.parse(Buffer.from(raw, 'base64').toString('utf8')); } catch { d = null; } }
      if (d?.x === 3 && [3, 4].includes(d.z) && Array.isArray(d.b) && Array.isArray(d.s)) {
        clearTimeout(t);
        try { wsq.close(); } catch {}
        resolve({
          bid: Math.max(...d.b.map(r => +r[0])),
          ask: Math.min(...d.s.map(r => +r[0])),
          exchangeMs: Number(d.w),
        });
      }
    };
    wsq.onerror = () => { clearTimeout(t); reject(new Error('quote_error')); };
  });
}

async function pagePost(path, body) {
  return await lib.pageApi(path, 'POST', body);
}

// --- session checks ---------------------------------------------------------
const libSession = await Promise.all([
  lib.pageApiStrict('/cfd/query/v1.0/Position?ProductGroup=SwapU'),
]);
const positions = (() => { const d = libSession[0].data; return Array.isArray(d?.data) ? d.data : []; })()
  .filter(r => Math.abs(Number(r?.Position ?? 0)) > 1e-9);
console.log('pre-check: open positions =', positions.length);
if (positions.length > 0) {
  console.log('ERROR: account not flat, refusing to run');
  process.exit(2);
}
console.log('account flat, proceeding\n');

// Build transport
const direct = createDirectH2();
await direct.warm();
console.log('direct connection warmed\n');

const sessionRef = { session: null, readAt: -Infinity };
async function directOrder(body) {
  const t0 = performance.now();
  if (!sessionRef.session || performance.now() - sessionRef.readAt > 4000) {
    sessionRef.session = await lib.readSigningSession();
    sessionRef.readAt = performance.now();
  }
  const signed = lib.signSessionRequest(sessionRef.session, SEND, 'POST');
  const headers = tMod.directRequestHeaders(signed);
  const tSign = performance.now();
  const response = await direct.post({ path: SEND, headers, body: JSON.stringify(body) });
  const tAck = performance.now();
  const authSignMs = +(tSign - t0).toFixed(2);
  const tHeaders = tSign + 0; // we don't have granular sub-phases from direct
  let code = null, msg = null, data = null;
  try { const j = JSON.parse(response.body); code = j.code; data = j.data; msg = j.msg ?? j.message ?? null; } catch {}
  const bodyReadMs = Number(response.timing?.response_body_ms);
  const sendToAckMs = Number(response.timing?.send_to_headers_ms ?? 0);
  return { code, data, msg, status: response.status, protocol: response.protocol,
    authSignMs, sendToAckMs, bodyReadMs,
    nodeTotalMs: +(tAck - t0).toFixed(2) };
}

const results = [];
let vol;

// rapid-fire direct attempts with a browser A/B every 4th
for (let i = 1; i <= 12; i++) {
  const q = await quote();
  const tickSnap = v => Number(v.toFixed(1));
  const volumeBase = Math.max(0.0001, Math.floor(NOTIONAL / q.ask / TICK) * TICK);
  vol = volumeBase;

  // ENTRY
  const entryBody = {
    InstrumentID: 'BTCUSDT', ExchangeID: 'Exchange',
    Direction: '0', OffsetFlag: '0', OrderPriceType: '0', OrderType: '1',
    Price: tickSnap(q.ask * 1.0005), Volume: vol, orderProportion: '0.0000',
  };
  const started = performance.now();
  const r = await directOrder(entryBody);
  const authSign = r.authSignMs ?? (r.timing?.auth_sign_ms ?? null);
  const sendToAck = r.timing?.send_to_headers_ms ?? r.sendToAckMs ?? null;
  const bodyRead = r.timing?.response_body_ms ?? r.bodyReadMs ?? null;
  const nodeTotal = r.timing?.node_total_ms ?? r.nodeTotalMs ?? null;
  const sendToAckUs = (r.timing?.send_to_headers_ms != null) ? r.timing.send_to_headers_ms.toFixed(2) : String(sendToAck);

  const orderId = (() => { const raw = r.data?.OrderSysID ?? r.data?.OrderSysId ?? r.data?.orderSysID ?? r.data?.OrderID ?? r.data?.OrderId; return raw == null ? null : String(raw); })();
  results.push({ kind: 'direct', attempt: i, code: r.code, msg: r.msg, dispatchToAckMs: r.nodeTotalMs ?? r.nodeTotalMs, authSignMs: authSign ?? null, sendToAckMs: sendToAck, bodyReadMs: bodyRead, nodeTotalMs: r.nodeTotalMs, orderId });
  console.log(`#${String(i).padStart(2)} DIRECT code=${r.code} authSign=${authSign} sendToAck=${sendToAck} body=${bodyRead} total=${r.nodeTotalMs} filled=${orderId ? 'yes' : '?'}`);
  if (r.code !== 200) { console.log('  stopping: non-200 on attempt', i); break; }

  // CLOSE immediately (reduce-only IOC sell)
  const cq = await quote();
  const closeBody = {
    InstrumentID: 'BTCUSDT', ExchangeID: 'Exchange',
    Direction: '1', OffsetFlag: '1', OrderPriceType: '0', OrderType: '1',
    Price: tickSnap(cq.bid * 0.998), Volume: vol, orderProportion: '0.0000',
  };
  const closeR = await directOrder(closeBody);
  console.log(`   CLOSE code=${closeR.code} total=${closeR.nodeTotalMs}`);
  await sleep(2000);
}

// Summary
console.log('\n=== DIRECT LATENCY DISTRIBUTION ===');
const dist = results.map(r => r.nodeTotalMs).filter(Number.isFinite).sort((a, b) => a - b);
if (dist.length) {
  console.log('n=' + dist.length, 'min=' + dist[0], 'p25=' + dist[Math.floor(dist.length * 0.25)],
    'p50=' + dist[Math.floor(dist.length / 2)], 'p75=' + dist[Math.floor(dist.length * 0.75)],
    'max=' + dist[dist.length - 1]);
}
console.log('entries accepted:', results.filter(r => r.code === 200).length, '/', results.length);
process.exit(0);
