process.env.CDP_HOST ??= '127.0.0.1';
process.env.CDP_PORT ??= '18800';
process.env.LBANK_WEB_SIGNING_KEY_B64 ??= 'MjNiZWM0Zjg0ODkxMDk2ZTExMjgxMmMzMmM3YzMxYjM';

const { createDirectH2 } = await import('file:///C:/Users/Administrator/Documents/Codex/2026-11-28/un/cross-exchange-gap-trader/src/live/lbank-direct-h2.mjs');
const tMod = await import('file:///C:/Users/Administrator/Documents/Codex/2026-11-28/un/cross-exchange-gap-trader/src/live/lbank-transport.mjs');
const lib = await import('file:///C:/Users/Administrator/Documents/Codex/2026-11-28/un/cross-exchange-gap-trader/src/lbank/lbank-lib.mjs');
const { randomUUID } = await import('node:crypto');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const SEND = '/cfd/cff/v1/SendOrderInsert';
const LB_WS_CONTEXT = '{"bvc":"202","isUsd":1}';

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
    wsq.onopen = () => { sub(23, 'BTCUSDT'); sub(3, 'BTCUSDT_0.1_25'); };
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
  await sleep(250);
  try {
    const r = await lib.pageApi('/cfd/query/v1.0/Position?ProductGroup=SwapU', 'GET');
    const j = JSON.parse(String(r.body ?? '{}'));
    const rows = Array.isArray(j?.data?.data) ? j.data.data : Array.isArray(j?.data) ? j.data : [];
    return rows.filter(x => Math.abs(Number(x?.Position ?? 0)) > 1e-9);
  } catch { return null; }
}

const direct = createDirectH2();
await direct.warm();
console.log('warm ok');
const sessionRef = { session: null, readAt: -Infinity };

async function directSend(body) {
  if (!sessionRef.session || performance.now() - sessionRef.readAt > 4000) {
    sessionRef.session = await lib.readSigningSession();
    sessionRef.readAt = performance.now();
  }
  const signed = lib.signSessionRequest(sessionRef.session, SEND, 'POST');
  const headers = tMod.directRequestHeaders(signed);
  const t0 = performance.now();
  const response = await direct.post({ path: SEND, headers, body: JSON.stringify(body) });
  const total = +(performance.now() - t0).toFixed(2);
  const text = String(response.body ?? '');
  if (text.startsWith('<')) return { cfBlocked: true, total };
  let j;
  try { j = JSON.parse(text); } catch { return { parseFail: true, rawSample: text.slice(0, 120), total }; }
  console.log('   raw data:', JSON.stringify(j.data ?? null)?.slice(0, 300));
  return { ...j, total };
}

// pre-flight reads
const preRows = await readPositions().catch(() => null);
console.log('pre positions:', preRows == null ? 'read_fail' : preRows.length);

const q = await quote().catch(e => { console.error('quote fail', e.message); process.exit(3); });
console.log(`book bid=${q.bid} ask=${q.ask}`);

// minimal entry: min volume 0.0001 (~$6)
const entryBody = {
  InstrumentID: 'BTCUSDT', ExchangeID: 'Exchange',
  Direction: '0', OffsetFlag: '0', OrderPriceType: '0', OrderType: '1',
  Price: Number((q.ask * 1.0005).toFixed(1)), Volume: 0.0001, orderProportion: '0.0000',
};
console.log('ENTRY body:', JSON.stringify(entryBody));
const e = await directSend(entryBody);
console.log('ENTRY ->', e.cfBlocked ? 'CF-BLOCKED' : (`code=${e.code} msg=${JSON.stringify(e.msg ?? e.message ?? '')} total=${e.total}ms`));

if (e.code !== 200 || e.cfBlocked || e.parseFail) {
  console.log('\nEntry did not accept; account untouched.');
} else {
  // verify fill via positions then close reduce-only
  const posRows = await readPositions().catch(() => []);
  const activeRow = (posRows ?? []).find(x => String(x.InstrumentID ?? '').toUpperCase() === 'BTCUSDT') ?? null;
  const qty = activeRow ? Math.abs(Number(activeRow.Position)) : 0;
  console.log('post-entry position:', qty > 0 ? `LONG ${qty}` : 'none visible yet');
  if (qty > 0) {
    const cq = await quote().catch(() => null);
    if (!cq) { console.error('no quote for close'); process.exit(3); }
    const closeBody = {
      InstrumentID: 'BTCUSDT', ExchangeID: 'Exchange',
      Direction: '1', OffsetFlag: '1', OrderPriceType: '0', OrderType: '1',
      Price: Number((cq.bid * 0.998).toFixed(1)), Volume: qty, orderProportion: '0.0000',
    };
    const c = await directSend(closeBody);
    console.log('CLOSE ->', c.cfBlocked ? 'CF-BLOCKED' : (`code=${c.code} msg=${JSON.stringify(c.msg ?? c.message ?? '')} total=${c.total}ms`));
  }
}
const finalRows = await readPositions().catch(() => []);
console.log('FINAL FLAT:', !(finalRows ?? []).length ? 'YES ✓' : JSON.stringify(finalRows.map(r => ({ s: r.InstrumentID, q: r.Position }))));
try { await direct.close(); } catch {}
try { await lib.closePage(); } catch {}
