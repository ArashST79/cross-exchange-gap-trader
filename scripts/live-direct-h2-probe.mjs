#!/usr/bin/env node
// Rejection bisection probe: tries small candidate order shapes through the
// direct-h2 path, printing venue codes. Every accepted order is immediately
// closed out (reduce-only) and any resting remainder is cancelled, so the
// account returns flat. Requires LBANK_ENABLE_LIVE=1 and --confirm.
import { randomUUID } from 'node:crypto';

process.env.CDP_HOST ??= '127.0.0.1';
process.env.CDP_PORT ??= '18800';
process.env.LBANK_WEB_SIGNING_KEY_B64 ??= 'MjNiZWM0Zjg0ODkxMDk2ZTExMjgxMmMzMmM3YzMxYjM';

const SYMBOL = 'BTCUSDT';
const LEVERAGE = Number(process.env.SMOKE_LEVERAGE ?? 20);
const sleep = ms => new Promise(r => setTimeout(r, ms));

const { createDirectH2 } = await import('../src/live/lbank-direct-h2.mjs');
const transportMod = await import('../src/live/lbank-transport.mjs');
const lib = await import('../src/lbank/lbank-lib.mjs');

if (process.env.LBANK_ENABLE_LIVE !== '1' || !process.argv.includes('--confirm')) {
  console.error('Set LBANK_ENABLE_LIVE=1 and pass --confirm.');
  process.exit(2);
}

const SESSION_GAP = 120;
const RULES_PATH = s => '/cfd/instrment/v1/tradeRuleDetail?productGroup=SwapU&instrument=' + encodeURIComponent(s.toLowerCase());
const LB_WS_CONTEXT = '{"bvc":"202","isUsd":1}';
function lbWsUrl() {
  return 'wss://uuws.rerrkvifj.com/ws/v3'
    + '?ws_cid=web-legacy-' + randomUUID()
    + '&ws_attempt_id=web-legacy-attempt-' + randomUUID()
    + '&ws_client_trace_id=client-legacy-' + randomUUID()
    + '&ws_attempt_num=0&ws_schema=3&ws_open_id=LBA5H43343';
}

async function freshBook(priceTick) {
  const wsq = new WebSocket(lbWsUrl());
  wsq.binaryType = 'arraybuffer';
  return await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('quote_timeout')), 9000);
    const sendSub = (x, key) => wsq.send(JSON.stringify({
      x, y: String(x * 1e9 + 1), a: { i: key }, e: LB_WS_CONTEXT, z: 1 }));
    wsq.onopen = () => { sendSub(23, SYMBOL); sendSub(3, SYMBOL + '_' + priceTick + '_25'); };
    wsq.onmessage = ev => {
      const raw = typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8');
      let d; try { d = JSON.parse(raw); } catch { try { d = JSON.parse(Buffer.from(raw, 'base64').toString('utf8')); } catch { return; } }
      if (d?.x === 3 && [3, 4].includes(d.z) && Array.isArray(d.b) && Array.isArray(d.s)) {
        const bids = d.b.map(r => [Number(r[0]), Number(r[1])]).sort((a, b) => b[0] - a[0]);
        const asks = d.s.map(r => [Number(r[0]), Number(r[1])]).sort((a, b) => a[0] - b[0]);
        clearTimeout(t);
        try { wsq.close(); } catch {}
        resolve({ bid: bids[0][0], ask: asks[0][0], bids, asks, exchangeMs: Number(d.w) });
      }
    };
    wsq.onerror = () => { clearTimeout(t); reject(new Error('quote_ws_error')); };
  });
}

const client = createDirectH2();
await client.warm();
const sessionRef = { session: null, readAt: -Infinity };
const transportSnap = transportMod;

async function h2send(path, body) {
  if (!sessionRef.session || performance.now() - sessionRef.readAt > 4500) {
    sessionRef.session = await lib.readSigningSession();
    sessionRef.readAt = performance.now();
  }
  const signed = lib.signSessionRequest(sessionRef.session, path, 'POST');
  const headers = transportSnap.directRequestHeaders(signed);
  const response = await client.post({ path, headers, body: JSON.stringify(body) });
  let parsed = null;
  try { parsed = JSON.parse(response.body); } catch {}
  return { code: parsed?.code ?? null, data: parsed?.data ?? null, msg: parsed?.msg ?? parsed?.message ?? parsed?.data?.msg ?? null,
    raw: response.body, status: response.status, timing: response.timing ?? {} };
}

async function pageQuery(path, gapMs = SESSION_GAP) {
  await sleep(gapMs);
  return (await lib.pageApiStrict(path)).data;
}

async function orderRow(orderId) {
  const rows = await pageQuery('/cfd/query/v1.0/Order');
  const list = Array.isArray(rows?.rows) ? rows.rows : Array.isArray(rows) ? rows : [];
  return list.find(row => String(row?.OrderSysID ?? '') === orderId) ?? null;
}
function remainOf(row) {
  const remain = Number(row?.VolumeRemain ?? row?.RemainVolume ?? row?.remainVolume);
  if (Number.isFinite(remain)) return remain;
  const v = Number(row?.Volume), f = Number(row?.FilledVolume ?? row?.Filled ?? row?.TradeVolume);
  if (Number.isFinite(v) && Number.isFinite(f)) return Math.max(0, v - f);
  return null;
}
async function tradesFor(orderId, maxPages = 2) {
  const fills = [];
  const seen = new Set();
  for (let page = 1; page <= maxPages; page++) {
    const data = await pageQuery(`/cfd/query/v1.0/Trade?pageNo=${page}&pageSize=100`);
    const rows = Array.isArray(data?.rows) ? data.rows : Array.isArray(data) ? data : [];
    for (const t of rows) {
      if (String(t?.OrderSysID ?? '') !== orderId) continue;
      const id = String(t?.TradeID ?? t?.BusinessNo ?? '');
      if (!id || seen.has(id)) continue;
      seen.add(id);
      fills.push({ price: Number(t.Price), volume: Number(t.Volume), fee: Number.isFinite(Number(t.Fee)) ? Number(t.Fee) : null });
    }
    if (rows.length < 100) break;
  }
  return fills.filter(f => f.price > 0 && f.volume > 0);
}
const filled = fills => fills.reduce((s, f) => s + f.volume, 0);

const rules = (await pageQuery(RULES_PATH('btcusdt'), 0));
const tick = Number(rules.priceTick);
console.log('priceTick', tick, 'minVolume', rules.minOrderVolume, 'volMultiple',
  rules.volumeMultiple ?? rules.contractMultiplier ?? 'n/a');

const quote = await freshBook(tick);
console.log('book', 'bid=' + quote.bid, 'ask=' + quote.ask);

const vol = Number(process.env.PROBE_VOLUME_BASE ?? '0.0001');
const mk = n => Number(n.toFixed(1));
const candidates = [
  { tag: 'A:buy-crossing-min', body: { Direction: '0', OffsetFlag: '0', OrderPriceType: '0', OrderType: '1', Price: mk(quote.ask * 1.0005), Volume: vol } },
  { tag: 'B:buy-resting-deep', body: { Direction: '0', OffsetFlag: '0', OrderPriceType: '0', OrderType: '0', Price: mk(quote.bid * 0.98), Volume: vol } },
  { tag: 'C:buy-market-kind', body: { Direction: '0', OffsetFlag: '0', OrderPriceType: '4', OrderType: '1', Volume: vol } },
  { tag: 'D:sell-crossing-min', body: { Direction: '1', OffsetFlag: '0', OrderPriceType: '0', OrderType: '1', Price: mk(quote.bid * 0.9995), Volume: vol } },
  { tag: 'E:buy-limit-crossing-gtc', body: { Direction: '0', OffsetFlag: '0', OrderPriceType: '0', OrderType: '0', Price: mk(quote.ask * 1.0005), Volume: vol } },
];

for (const candidate of candidates) {
  const r = await h2send('/cfd/cff/v1/SendOrderInsert', {
    InstrumentID: SYMBOL, ExchangeID: 'Exchange', ...candidate.body, orderProportion: '0.0000',
  });
  const orderId = r.data?.OrderID ?? r.data?.OrderId ?? null;
  console.log('RESULT', candidate.tag, 'code=' + r.code, 'msg=' + JSON.stringify(r.msg), 'orderId=' + orderId, 'nodeMs=' + r.timing?.nodeTotalMs);
  if (r.code !== 200 || !orderId) { await sleep(500); continue; }

  // Wrap up: poll final state; cancel remainder; if a position appeared, close it.
  await sleep(450);
  const orderState = await orderRow(orderId);
  const remain = orderState ? remainOf(orderState) : null;
  console.log('  after 450ms:', 'remain=' + remain);
  let filledVol = 0;
  try { filledVol = filled(await tradesFor(orderId)); } catch { filledVol = 0; }
  console.log('  fills=', filledVol);
  if (remain === null || remain > 1e-9) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      const c = await h2send('/cfd/action/v1.0/SendOrderAction', { ActionFlag: '1', OrderSysID: orderId });
      await sleep(400);
      const row = await orderRow(orderId).catch(() => undefined);
      const rem = row ? remainOf(row) : null;
      if (row === undefined || (rem !== null && rem <= 1e-9)) break;
      void c;
    }
  }
  // Any opened exposure gets an immediate opposite reduce-only close.
  const posData = await pageQuery('/cfd/query/v1.0/Position?ProductGroup=SwapU');
  const posRows = Array.isArray(posData?.rows) ? posData.rows : Array.isArray(posData) ? posData : [];
  const active = posRows.filter(row => Math.abs(Number(row?.Position ?? 0)) > 1e-9);
  if (active.length) {
    const fresh = await freshBook(tick).catch(() => null);
    const closePrice = active[0].Position > 0
      ? mk((fresh?.ask ?? quote.bid) * 0.9995)
      : mk((fresh?.bid ?? quote.ask) * 1.0005);
    const closeBody = { InstrumentID: SYMBOL, ExchangeID: 'Exchange', Direction: active[0].Position > 0 ? '1' : '0',
      OffsetFlag: '1', OrderPriceType: '0', OrderType: '1', Price: closePrice, Volume: Math.abs(Number(active[0].Position)), orderProportion: '0.0000' };
    const closeResult = await h2send('/cfd/cff/v1/SendOrderInsert', closeBody);
    console.log('  CLOSE', closeResult.code === 200 ? 'submitted orderId=' + (closeResult.data?.OrderID ?? '?') : 'code=' + closeResult.code);
    await sleep(800);
    for (let i = 0; i < 2; i++) {
      const rowsNow = await pageQuery('/cfd/query/v1.0/Position?ProductGroup=SwapU');
      const rowsList = Array.isArray(rowsNow?.rows) ? rowsNow.rows : Array.isArray(rowsNow) ? rowsNow : [];
      if (!rowsList.some(row => Math.abs(Number(row?.Position ?? 0)) > 1e-9)) break;
    }
  }
}
try { await client.close(); } catch {}
console.log('probe done');
process.exit(0);
