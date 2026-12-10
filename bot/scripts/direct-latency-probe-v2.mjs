#!/usr/bin/env node
// Direct-h2 latency probe v2: keeps the h2 connection warm via protocol pings,
// spaces every cycle well past Cloudflare thresholds, flattens residuals first,
// and treats any HTML challenge page as a cooldown signal instead of an error.
// Requires LBANK_ENABLE_LIVE=1 and --confirm.

process.env.CDP_HOST ??= '127.0.0.1';
process.env.CDP_PORT ??= '18800';
process.env.LBANK_WEB_SIGNING_KEY_B64 ??= 'MjNiZWM0Zjg0ODkxMDk2ZTExMjgxMmMzMmM3YzMxYjM';

const { createDirectH2 } = await import('file:///C:/Users/Administrator/Documents/Codex/2026-11-28/un/cross-exchange-gap-trader/src/live/lbank-direct-h2.mjs');
const tMod = await import('file:///C:/Users/Administrator/Documents/Codex/2026-11-28/un/cross-exchange-gap-trader/src/live/lbank-transport.mjs');
const lib = await import('file:///C:/Users/Administrator/Documents/Codex/2026-11-28/un/cross-exchange-gap-trader/src/lbank/lbank-lib.mjs');
import { randomUUID } from 'node:crypto';

if (process.env.LBANK_ENABLE_LIVE !== '1' || !process.argv.includes('--confirm')) {
  console.error('Set LBANK_ENABLE_LIVE=1 and pass --confirm.'); process.exit(2);
}

const CYCLES = Number(process.env.PROBE_CYCLES ?? 8);
const GAP_MS = Number(process.env.PROBE_GAP_MS ?? 20000);
const NOTIONAL = Number(process.env.PROBE_NOTIONAL_USDT ?? 12);
const TICK = 0.1;
const LB_WS_CONTEXT = '{"bvc":"202","isUsd":1}';
const SEND = '/cfd/cff/v1/SendOrderInsert';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const snap = v => Number(v.toFixed(1));

function lbWsUrl() {
  return 'wss://uuws.rerrkvifj.com/ws/v3'
    + '?ws_cid=web-legacy-' + randomUUID()
    + '&ws_attempt_id=web-legacy-attempt-' + randomUUID()
    + '&ws_client_trace_id=client-legacy-' + randomUUID()
    + '&ws_attempt_num=0&ws_schema=3&ws_open_id=LBA5H43343';
}
function quote() {
  const wsq = new WebSocket(lbWsUrl());
  wsq.binaryType = 'arraybuffer';
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('quote_timeout')), 9000);
    const sub = (x, key) => wsq.send(JSON.stringify({ x, y: String(x * 1e9 + 1), a: { i: key }, e: LB_WS_CONTEXT, z: 1 }));
    wsq.onopen = () => { sub(23, 'BTCUSDT'); sub(3, 'BTCUSDT_' + TICK + '_25'); };
    wsq.onmessage = ev => {
      const raw = typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8');
      let d; try { d = JSON.parse(raw); } catch { try { d = JSON.parse(Buffer.from(raw, 'base64').toString('utf8')); } catch { return; } }
      if (d?.x === 3 && [3, 4].includes(d.z) && Array.isArray(d.b) && Array.isArray(d.s)) {
        clearTimeout(t); try { wsq.close(); } catch {}
        resolve({ bid: Math.max(...d.b.map(r => +r[0])), ask: Math.min(...d.s.map(r => +r[0])) });
      }
    };
    wsq.onerror = () => { clearTimeout(t); reject(new Error('quote_error')); };
  });
}
async function readPositions() {
  await sleep(200);
  try {
    const r = await lib.pageApi('/cfd/query/v1.0/Position?ProductGroup=SwapU', 'GET');
    const j = JSON.parse(String(r.body ?? '{}'));
    const rows = Array.isArray(j?.data?.data) ? j.data.data : Array.isArray(j?.data) ? j.data : [];
    return rows.filter(x => Math.abs(Number(x?.Position ?? 0)) > 1e-9);
  } catch { return null; }
}
async function pageSend(body) {
  const r = await lib.pageApi(SEND, 'POST', body);
  const text = String(r.body ?? '');
  if (text.startsWith('<')) return { cfBlocked: true, code: null };
  let j; try { j = JSON.parse(text); } catch { return { code: null, parse_fail: true }; }
  return { ...j, nodeTotalMs: +(r.timing?.node_total_ms ?? 0).toFixed(1) };
}

const direct = createDirectH2();
await direct.warm();
console.log('direct connection warm (15 s pings active)\n');

const sessionRef = { session: null, readAt: -Infinity };
async function directSend(body) {
  if (!sessionRef.session || performance.now() - sessionRef.readAt > 4000) {
    const tRead0 = performance.now();
    sessionRef.session = await lib.readSigningSession();
    sessionRef.readAt = performance.now();
    var sessionReadMs = +(performance.now() - tRead0).toFixed(2);
  }
  const tSign0 = performance.now();
  const signed = lib.signSessionRequest(sessionRef.session, SEND, 'POST');
  const headers = tMod.directRequestHeaders(signed);
  const signMs = +(performance.now() - tSign0).toFixed(2);
  const response = await direct.post({ path: SEND, headers, body: JSON.stringify(body) });
  const finished = performance.now();
  const text = String(response.body ?? '');
  if (text.startsWith('<')) return { cfBlocked: true, timing: { authSessionMs: sessionReadMs ?? 0, signMs, nodeTotalMs: +(finished - tSign0).toFixed(2) } };
  let j; try { j = JSON.parse(text); } catch { j = {}; }
  return { ...j, timing: { authSessionMs: sessionReadMs ?? 0, signMs, sendToAckMs: Number(response.timing?.response_body_ms ?? 0).toFixed(2), nodeTotalMs: +(finished - tSign0).toFixed(2) } };
}

// --- Step 0: flatten any residual -------------------------------------------
let residual = await readPositions();
if (residual == null) { console.error('could not read positions'); process.exit(3); }
if (residual.length) {
  console.log('flattening residual:', residual.map(r => `${r.InstrumentID}=${r.Position}`).join(', '));
  for (const row of residual) {
    const qty = Math.abs(Number(row.Position));
    const side = Number(row.Position) > 0 ? 'sell' : 'buy';
    const q = await quote().catch(() => null);
    if (!q) { console.error('no quote for flatten'); process.exit(3); }
    const body = { InstrumentID: String(row.InstrumentID).toUpperCase(), ExchangeID: 'Exchange',
      Direction: side === 'sell' ? '1' : '0', OffsetFlag: '1',
      OrderPriceType: '0', OrderType: '1',
      Price: snap(side === 'sell' ? q.bid * 0.998 : q.ask * 1.002),
      Volume: qty, orderProportion: '0.0000' };
    const r = await pageSend(body);
    console.log('  flatten ->', r.cfBlocked ? 'CF-BLOCKED (try later)' : ('code=' + r.code + ' msg=' + (r.msg ?? '')));
    await sleep(3000);
  }
  residual = await readPositions();
  if (residual.length) { console.error('still not flat; run again later'); process.exit(3); }
  console.log('flat ✓\n');
} else console.log('already flat ✓\n');

// --- Step 1: paced measurement ----------------------------------------------
const samples = [];
let cfSeen = false;
for (let i = 1; i <= CYCLES && !cfSeen; i++) {
  const q = await quote().catch(() => null);
  if (!q) { console.log(`#${i} no quote, skip`); continue; }
  const volBase = Math.max(TICK / 10, Math.floor(NOTIONAL / q.ask / TICK) * TICK);

  // ENTRY through the always-warm direct pipe
  const entryBody = { InstrumentID: 'BTCUSDT', ExchangeID: 'Exchange',
    Direction: '0', OffsetFlag: '0', OrderPriceType: '0', OrderType: '1',
    Price: snap(q.ask * 1.0005), Volume: volBase, orderProportion: '0.0000' };
  const e = await directSend(entryBody);
  const entryTag = e.cfBlocked ? 'CF-BLOCKED'
    : `code=${e.code} sess=${e.timing.authSessionMs}ms sign=${e.timing.signMs}ms venue=${e.timing.sendToAckMs}ms total=${e.timing.nodeTotalMs}ms`;
  console.log(`#${i} ENTRY ${entryTag}`);
  if (e.cfBlocked) { cfSeen = true; break; }

  let fillVol = volBase;
  if (e.code !== 200) { fillVol = 0; console.log('   rejected:', e.msg ?? ''); }
  else {
    await sleep(1500);
    fillVol = volBase; // assume full cross for tiny size; position verified below
  }

  // CLOSE immediately when exposure exists
  if (fillVol > 0) {
    const cq = await quote().catch(() => null);
    if (cq) {
      const closeBody = { InstrumentID: 'BTCUSDT', ExchangeID: 'Exchange',
        Direction: '1', OffsetFlag: '1', OrderPriceType: '0', OrderType: '1',
        Price: snap(cq.bid * 0.998), Volume: fillVol, orderProportion: '0.0000' };
      const c = await directSend(closeBody);
      console.log(`   CLOSE ${c.cfBlocked ? 'CF-BLOCKED' : `code=${c.code} venue=${c.timing.sendToAckMs}ms total=${c.timing.nodeTotalMs}ms`}`);
      if (c.cfBlocked) { cfSeen = true; break; }
      if (Number.isFinite(c.timing.sendToAckMs)) samples.push({ kind: 'close', ms: Number(c.timing.sendToAckMs) });
    }
  }
  if (Number.isFinite(e.timing.sendToAckMs)) samples.push({ kind: 'entry', ms: Number(e.timing.sendToAckMs) });

  // Verify flat before next cycle (avoid stacking unintended exposure).
  const posRows = await readPositions().catch(() => []);
  if ((posRows ?? []).length) {
    console.log('   note: residual detected post-cycle:', posRows.map(r => `${r.InstrumentID}=${r.Position}`).join(','), '(will sweep at end)');
  }
  await sleep(GAP_MS);
}

// --- Step 2: final flat guarantee -------------------------------------------
for (let sweep = 1; sweep <= 3; sweep++) {
  const rows = await readPositions().catch(() => []);
  if (!rows?.length) break;
  for (const row of rows) {
    const qty = Math.abs(Number(row.Position));
    const side = Number(row.Position) > 0 ? 'sell' : 'buy';
    const q = await quote().catch(() => null);
    if (!q) break;
    const r = await pageSend({ InstrumentID: String(row.InstrumentID).toUpperCase(), ExchangeID: 'Exchange',
      Direction: side === 'sell' ? '1' : '0', OffsetFlag: '1', OrderPriceType: '0', OrderType: '1',
      Price: snap(side === 'sell' ? q.bid * 0.998 : q.ask * 1.002),
      Volume: qty, orderProportion: '0.0000' }).catch(() => ({ code: null }));
    console.log('end-sweep ->', r.code ?? '?');
    await sleep(4000);
  }
}
const finalRows = await readPositions().catch(() => []);
console.log('\nFINAL FLAT:', !finalRows?.length ? 'YES ✓' : JSON.stringify(finalRows.map(r => ({ s: r.InstrumentID, q: r.Position }))));

const ms = samples.map(s => s.ms).sort((a, b) => a - b);
if (ms.length) {
  console.log('\n=== VENUE RESPONSE TIME (direct, always-warm) ===');
  console.log('n=' + ms.length, 'min=' + ms[0], 'p50=' + ms[Math.floor(ms.length / 2)],
    'p90=' + ms[Math.floor(ms.length * 0.9)], 'max=' + ms.at(-1));
}
try { await direct.close(); } catch {}
try { await lib.closePage(); } catch {}
