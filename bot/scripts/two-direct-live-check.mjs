#!/usr/bin/env node
// Two direct-h2 orders, 10 s apart, close 1 s after entry, precision-timed.
// Requires LBANK_ENABLE_LIVE=1 and --confirm.
process.env.CDP_HOST ??= '127.0.0.1';
process.env.CDP_PORT ??= '18800';
process.env.LBANK_WEB_SIGNING_KEY_B64 ??= 'MjNiZWM0Zjg0ODkxMDk2ZTExMjgxMmMzMmM3YzMxYjM';

const { createDirectH2 } = await import('file:///C:/Users/Administrator/Documents/Codex/2026-11-28/un/cross-exchange-gap-trader/src/live/lbank-direct-h2.mjs');
const tMod = await import('file:///C:/Users/Administrator/Documents/Codex/2026-11-28/un/cross-exchange-gap-trader/src/live/lbank-transport.mjs');
const lib = await import('file:///C:/Users/Administrator/Documents/Codex/2026-11-28/un/cross-exchange-gap-trader/src/lbank/lbank-lib.mjs');
const { randomUUID } = await import('node:crypto');

if (process.env.LBANK_ENABLE_LIVE !== '1' || !process.argv.includes('--confirm')) {
  console.error('Set LBANK_ENABLE_LIVE=1 and pass --confirm.'); process.exit(2);
}

const SEND = '/cfd/cff/v1/SendOrderInsert';
const LB_WS_CONTEXT = '{"bvc":"202","isUsd":1}';
const GAP_MS = Number(process.env.TWO_GAP_MS ?? 10000);
const HOLD_MS = 1000;
const NOTIONAL = Number(process.env.TEST_NOTIONAL_USDT ?? 12);
const SYMBOL = 'BTCUSDT'; // deepest book => guaranteed fills; pair varied enough today already
const TICK = 0.1;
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
    wsq.onopen = () => { sub(23, SYMBOL); sub(3, `${SYMBOL}_${TICK}_25`); };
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
async function pauseBot() {
  const r = await fetch(`http://127.0.0.1:8793/api/lbank-runner`, {
    method: 'POST', headers: { Origin: 'http://127.0.0.1:8793', 'X-LBank-Action': 'hours-idle' },
  }).then(x => x.json()).catch(() => null);
  if (!r?.entrySchedule?.overridden || r.entrySchedule.active !== false) throw new Error('pause_failed');
  console.log('bot entries paused for clean measurement');
}
async function resumeBot() {
  try { await fetch(`http://127.0.0.1:8793/api/lbank-runner`, {
    method: 'POST', headers: { Origin: 'http://127.0.0.1:8793', 'X-LBank-Action': 'hours-scheduled' },
  }); console.log('bot schedule restored'); } catch {}
}

const direct = createDirectH2();
await direct.warm();
console.log('connection warm (pings armed)\n');
const sessionRef = { session: null, readAt: -Infinity };

async function directSend(body) {
  let sessionReadMs = null;
  if (!sessionRef.session || performance.now() - sessionRef.readAt > 4000) {
    const t0 = performance.now();
    sessionRef.session = await lib.readSigningSession();
    sessionRef.readAt = performance.now();
    sessionReadMs = +(performance.now() - t0).toFixed(2);
  }
  const tSign = performance.now();
  const signed = lib.signSessionRequest(sessionRef.session, SEND, 'POST');
  const headers = tMod.directRequestHeaders(signed);
  const signMs = +(performance.now() - tSign).toFixed(2);
  const tSend = performance.now();
  const response = await direct.post({ path: SEND, headers, body: JSON.stringify(body) });
  const done = performance.now();
  const text = String(response.body ?? '');
  if (text.startsWith('<')) return { cfBlocked: true,
    break: { sessionReadMs, signMs, nodeTotalMs: +(done - tSend).toFixed(2) } };
  let j; try { j = JSON.parse(text); } catch { j = {}; }
  return {
    code: j.code ?? null, msg: j.msg ?? j.message ?? null, data: j.data ?? null,
    break: { sessionReadMs, signMs, venueRttMs: +(done - tSend).toFixed(2), nodeTotalMs: +(done - tSend).toFixed(2) },
  };
}
async function positions() {
  await sleep(220);
  try {
    const r = await lib.pageApi('/cfd/query/v1.0/Position?ProductGroup=SwapU', 'GET');
    const j = JSON.parse(String(r.body ?? '{}'));
    const rows = Array.isArray(j?.data?.data) ? j.data.data : [];
    return rows.filter(x => Math.abs(Number(x?.Position ?? 0)) > 1e-9);
  } catch { return []; }
}

await pauseBot();
const results = [];
try {
  for (let i = 1; i <= 2; i++) {
    if (i > 1) await sleep(GAP_MS);
    const q = await quote().catch(e => { throw new Error('no quote: ' + e.message); });
    const volBase = Math.max(TICK / 10, Math.floor(NOTIONAL / q.ask / TICK) * TICK);

    const entryBody = { InstrumentID: SYMBOL, ExchangeID: 'Exchange',
      Direction: '0', OffsetFlag: '0', OrderPriceType: '0', OrderType: '1',
      Price: snap(q.ask * 1.0005), Volume: volBase, orderProportion: '0.0000' };
    const e = await directSend(entryBody);
    results.push({ leg: `cycle${i}-ENTRY`, ...e.break, code: e.code, msg: e.msg });
    console.log(`#${i} ENTRY code=${e.code} ${JSON.stringify(e.break)}`);

    if (e.code !== 200) continue;
    await sleep(HOLD_MS);
    // confirm exposure then cross-close aggressively
    let qty = volBase;
    const rows = await positions();
    const mine = rows.find(r => String(r.InstrumentID).toUpperCase() === SYMBOL);
    if (mine) qty = Math.abs(Number(mine.Position));
    if (!(qty > 0)) { console.log(`   no exposure registered yet; skipping close (IOC settled)`); continue; }

    const cq = await quote().catch(() => null);
    if (!cq) { console.log('   no close quote!'); continue; }
    const closeBody = { InstrumentID: SYMBOL, ExchangeID: 'Exchange',
      Direction: '1', OffsetFlag: '1', OrderPriceType: '0', OrderType: '1',
      Price: snap(cq.bid * 0.998), Volume: qty, orderProportion: '0.0000' };
    const c = await directSend(closeBody);
    results.push({ leg: `cycle${i}-CLOSE`, ...c.break, code: c.code, msg: c.msg });
    console.log(`   CLOSE code=${c.code} ${JSON.stringify(c.break)}`);
  }
} finally {
  await resumeBot();
  const finals = await positions();
  console.log('\nFINAL FLAT:', !finals.length ? 'YES ✓' : JSON.stringify(finals.map(r => ({ s: r.InstrumentID, q: r.Position }))));
  console.log('\n=== MEASUREMENT TABLE ===');
  for (const r of results) {
    console.log(`${r.leg.padEnd(14)} sessRead=${r.sessionReadMs ?? '—'}ms sign=${r.signMs}ms ` +
      `venueRTT=${r.venueRttMs ?? '-'}ms total=${r.nodeTotalMs}ms code=${r.code}`);
  }
  try { await direct.close(); } catch {}
  try { await lib.closePage(); } catch {}
}
