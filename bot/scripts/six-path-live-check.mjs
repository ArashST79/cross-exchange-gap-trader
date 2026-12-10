#!/usr/bin/env node
// Six controlled order round-trips on the signed-in session:
//   cycles 1-3 : browser transport (page-side signing, Chrome TLS)
//   cycles 4-6 : direct-h2 transport (node-signed, chrome-free)
// Random liquid pair per cycle, $12 notional, entry crossed, close after 1 s.
// Bot entries paused during the test, schedule restored afterwards.
// Requires LBANK_ENABLE_LIVE=1 and --confirm.

process.env.CDP_HOST ??= '127.0.0.1';
process.env.CDP_PORT ??= '18800';
process.env.LBANK_WEB_SIGNING_KEY_B64 ??= 'MjNiZWM0Zjg0ODkxMDk2ZTExMjgxMmMzMmM3YzMxYjM';

import { mkdir, appendFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

if (process.env.LBANK_ENABLE_LIVE !== '1' || !process.argv.includes('--confirm')) {
  console.error('Set LBANK_ENABLE_LIVE=1 and pass --confirm.'); process.exit(2);
}

const DASHBOARD_PORT = Number(process.env.DASHBOARD_PORT ?? 8793);
const GAP_MS = Number(process.env.TEST_GAP_MS ?? 20000);
const NOTIONAL = Number(process.env.TEST_NOTIONAL_USDT ?? 12);
const HOLD_MS = Number(process.env.TEST_HOLD_MS ?? 1000);
const PAIRS = ['ETHUSDT', 'SOLUSDT', 'XRPUSDT', 'DOGEUSDT', 'LTCUSDT', 'ADAUSDT'];
const QUERY_GAP_MS = Number(process.env.LIVE_QUERY_MIN_GAP_MS ?? 130);

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const journalPath = 'journals/lbank-cycle/six-path-test-' + stamp + '.jsonl';
await mkdir('journals/lbank-cycle', { recursive: true });
async function record(event, fields = {}) {
  const row = { at: new Date().toISOString(), event, ...fields };
  await appendFile(journalPath, JSON.stringify(row) + '\n').catch(() => {});
  const c = { ...row }; delete c.body;
  console.log('[' + row.at.slice(11, 23) + ']', JSON.stringify(c).slice(0, 320));
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const numOrNull = v => Number.isFinite(Number(v)) ? Number(v) : null;
const listOf = raw => Array.isArray(raw) ? raw
  : Array.isArray(raw?.rows) ? raw.rows
  : Array.isArray(raw?.data) ? raw.data
  : Array.isArray(raw?.data?.data) ? raw.data.data : [];

// ---- dashboard pause/resume -------------------------------------------------
async function dashboardAction(action) {
  return await fetch(`http://127.0.0.1:${DASHBOARD_PORT}/api/lbank-runner`, {
    method: 'POST', headers: { Origin: `http://127.0.0.1:${DASHBOARD_PORT}`, 'X-LBank-Action': action },
    signal: AbortSignal.timeout(5000),
  }).then(r => r.json());
}
async function pauseBot() {
  const idle = await dashboardAction('hours-idle');
  if (!idle?.entrySchedule?.overridden || idle.entrySchedule.active !== false) throw new Error('pause_failed');
  await record('bot_entries_paused');
}
async function resumeBot() {
  try { await dashboardAction('hours-scheduled'); await record('bot_schedule_restored'); }
  catch (e) { console.error('RESTORE SCHEDULE MANUALLY'); await record('restore_failed', { reason: String(e).slice(0, 80) }); }
}

// ---- transports --------------------------------------------------------------
const lib = await import('../src/lbank/lbank-lib.mjs');
const tMod = await import('../src/live/lbank-transport.mjs');
const { createDirectH2 } = await import('../src/live/lbank-direct-h2.mjs');
const SEND = '/cfd/cff/v1/SendOrderInsert';
let directClient = null;
const sessionRef = { session: null, readAt: -Infinity };

async function pageQuery(path, gapMs = QUERY_GAP_MS) {
  if (gapMs > 0) await sleep(gapMs);
  const r = await lib.pageApi(path, 'GET');
  try { return JSON.parse(String(r.body)); } catch { return {}; }
}
function ackOrderId(data) {
  const raw = data?.orderSysID ?? data?.OrderSysID ?? data?.OrderSysId ?? data?.orderSysId ??
    data?.OrderID ?? data?.OrderId;
  return raw == null ? '' : String(raw);
}
function parseSend(textOrResponse, nodeTotalMs) {
  let j; try { j = typeof textOrResponse === 'string' ? JSON.parse(textOrResponse) : null; } catch { j = {}; }
  return { code: j?.code ?? null, msg: j?.msg ?? j?.message ?? null, data: j?.data ?? null,
    httpOk: true, nodeTotalMs };
}
async function sendBrowser(bodyObj) {
  const started = performance.now();
  const r = await lib.pageApi(SEND, 'POST', bodyObj);
  const out = parseSend(String(r.body), +(performance.now() - started).toFixed(2));
  out.kind = 'browser'; return out;
}
async function sendDirect(bodyObj) {
  if (!sessionRef.session || performance.now() - sessionRef.readAt > 4000) {
    sessionRef.session = await lib.readSigningSession();
    sessionRef.readAt = performance.now();
  }
  const signed = lib.signSessionRequest(sessionRef.session, SEND, 'POST');
  const headers = tMod.directRequestHeaders(signed);
  const started = performance.now();
  const response = await directClient.post({ path: SEND, headers, body: JSON.stringify(bodyObj) });
  const finished = performance.now();
  const text = String(response.body ?? '');
  if (text.startsWith('<')) return { kind: 'direct', code: null, cfBlocked: true, nodeTotalMs: +(finished - started).toFixed(2) };
  const out = parseSend(text, +(finished - started).toFixed(2));
  out.kind = 'direct';
  out.venueMs = Number(response.timing?.response_body_ms ?? NaN);
  return out;
}

// ---- quotes -------------------------------------------------------------------
const LB_WS_CONTEXT = '{"bvc":"202","isUsd":1}';
function lbWsUrl() {
  return 'wss://uuws.rerrkvifj.com/ws/v3'
    + '?ws_cid=web-legacy-' + randomUUID()
    + '&ws_attempt_id=web-legacy-attempt-' + randomUUID()
    + '&ws_client_trace_id=client-legacy-' + randomUUID()
    + '&ws_attempt_num=0&ws_schema=3&ws_open_id=LBA5H43343';
}
function freshQuote(pair, priceTick) {
  const upper = pair.toUpperCase();
  const wsq = new WebSocket(lbWsUrl());
  wsq.binaryType = 'arraybuffer';
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('quote_timeout')), 9000);
    const sub = (x, key) => wsq.send(JSON.stringify({ x, y: String(x * 1e9 + 1), a: { i: key }, e: LB_WS_CONTEXT, z: 1 }));
    wsq.onopen = () => { sub(23, upper); sub(3, `${upper}_${priceTick}_25`); };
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

// ---- sizing/reconcile ----------------------------------------------------------
function snap(value, tick) { return Number(value.toFixed(Math.max(0, Math.round(-Math.log10(tick))))); }
async function tradesFor(orderId, maxPages = 2) {
  const fills = []; const seen = new Set();
  for (let page = 1; page <= maxPages; page++) {
    const data = await pageQuery(`/cfd/query/v1.0/Trade?pageNo=${page}&pageSize=100`);
    for (const t of listOf(data)) {
      if (String(t?.OrderSysID ?? '') !== orderId) continue;
      const id = String(t?.TradeID ?? t?.BusinessNo ?? '');
      if (!id || seen.has(id)) continue; seen.add(id);
      fills.push({ price: numOrNull(t.Price), volume: numOrNull(t.Volume), fee: numOrNull(t.Fee) });
    }
    if (listOf(data).length < 100) break;
  }
  return fills.filter(f => f.price > 0 && f.volume > 0);
}
async function positions() {
  const data = await pageQuery('/cfd/query/v1.0/Position?ProductGroup=SwapU');
  return listOf(data).filter(row => Math.abs(numOrNull(row?.Position) ?? 0) > 1e-9);
}

// ---- main ----------------------------------------------------------------------
const results = [];
try {
  await record('test_start', { gapMs: GAP_MS, notionalUsdt: NOTIONAL, holdMs: HOLD_MS });
  await pauseBot();

  directClient = createDirectH2();
  await directClient.warm();
  await record('direct_warmed');

  const used = new Set();
  for (let cycle = 1; cycle <= 6; cycle++) {
    if (cycle > 1) await sleep(GAP_MS);
    const kind = cycle <= 3 ? 'browser' : 'direct';
    const pickPool = PAIRS.filter(p => !used.has(p));
    const symbol = (pickPool.length ? pickPool : PAIRS)[Math.floor(Math.random() * (pickPool.length || PAIRS.length))];
    used.add(symbol);

    const ruleEnvelope = await pageQuery('/cfd/instrment/v1/tradeRuleDetail?productGroup=SwapU&instrument=' + encodeURIComponent(symbol.toLowerCase()), 0);
    const ruleData = ruleEnvelope?.data ?? null;
    const tick = numOrNull(ruleData?.priceTick);
    const step = numOrNull(ruleData?.volumeTick);
    const minVol = numOrNull(ruleData?.minOrderVolume) ?? step;
    if (!(tick > 0 && step > 0)) { results.push({ cycle, kind, symbol, error: 'rules_invalid' }); await record('cycle_error', { cycle, kind, symbol, reason: 'rules_invalid' }); continue; }

    let q; try { q = await freshQuote(symbol, tick); } catch (e) { results.push({ cycle, kind, symbol, error: e.message }); continue; }
    let baseUnits = Math.max(step, Math.floor(NOTIONAL / q.ask / step) * step);
    while (baseUnits < minVol) baseUnits += step;

    const entryBody = {
      InstrumentID: symbol, ExchangeID: 'Exchange',
      Direction: '0', OffsetFlag: '0', OrderPriceType: '0', OrderType: '1',
      Price: snap(q.ask * 1.0005, tick), Volume: baseUnits, orderProportion: '0.0000',
    };
    const dispatchWall = performance.timeOrigin + performance.now();
    const e = kind === 'browser' ? await sendBrowser(entryBody) : await sendDirect(entryBody);
    const ackMs = +(performance.timeOrigin + performance.now() - dispatchWall).toFixed(2);
    const orderId = ackOrderId(e.data);
    await record('entry_returned', { cycle, kind, symbol, code: e.code, msg: e.msg,
      dispatchToAckMs: ackMs, nodeTotalMs: e.nodeTotalMs, venueMs: e.venueMs ?? null, orderId });

    let filled = 0;
    if (e.code === 200 && orderId) {
      await sleep(HOLD_MS);
      const fills = [];
      for (let p = 0; p < 3; p++) { const f = await tradesFor(orderId).catch(() => []); if (f.length || p === 2) { fills.push(...f); break; } await sleep(280); }
      filled = fills.reduce((s, x) => s + (x.volume ?? 0), 0);
    }

    // close whatever exists (reduce-only), same transport
    let closeAckMs = null, closedVol = 0, closeCode = null;
    if (filled > 0) {
      const cq = await freshQuote(symbol, tick).catch(() => null);
      if (cq) {
        const closeBody = {
          InstrumentID: symbol, ExchangeID: 'Exchange',
          Direction: '1', OffsetFlag: '1', OrderPriceType: '0', OrderType: '1',
          Price: snap(cq.bid * 0.998, tick), Volume: filled, orderProportion: '0.0000',
        };
        const dW = performance.timeOrigin + performance.now();
        const c = kind === 'browser' ? await sendBrowser(closeBody) : await sendDirect(closeBody);
        closeAckMs = +(performance.timeOrigin + performance.now() - dW).toFixed(2);
        closeCode = c.code;
        const cid = ackOrderId(c.data);
        await record('close_returned', { cycle, kind, symbol, code: c.code, dispatchToAckMs: closeAckMs });
        if (c.code === 200 && cid) {
          await sleep(600);
          const cf = await tradesFor(cid).catch(() => []);
          closedVol = cf.reduce((s, x) => s + (x.volume ?? 0), 0);
        }
      }
    }

    results.push({ cycle, kind, symbol, entryCode: e.code, entryAckMs: ackMs,
      filledBase: +filled.toFixed(8), closeCode, closeAckMs, closedBase: +closedVol.toFixed(8) });
    await record('cycle_done', results.at(-1));
  }

  // sweep any residue via browser
  let residualRows = await positions().catch(() => []);
  for (let sweep = 1; sweep <= 3 && residualRows.length; sweep++) {
    for (const row of residualRows) {
      const qty = Math.abs(numOrNull(row.Position) ?? 0);
      const sideDown = (numOrNull(row.Position) ?? 0) > 0;
      const sym = String(row.InstrumentID);
      const rd = await pageQuery('/cfd/instrment/v1/tradeRuleDetail?productGroup=SwapU&instrument=' + encodeURIComponent(sym.toLowerCase()), 0);
      const tk = numOrNull(rd.priceTick) ?? 0.1;
      const qq = await freshQuote(sym, tk).catch(() => null);
      if (!qq) continue;
      const r = await sendBrowser({
        InstrumentID: sym.toUpperCase(), ExchangeID: 'Exchange', Direction: sideDown ? '1' : '0',
        OffsetFlag: '1', OrderPriceType: '0', OrderType: '1',
        Price: snap(sideDown ? qq.bid * 0.998 : qq.ask * 1.002, tk), Volume: qty, orderProportion: '0.0000',
      });
      await record('residual_sweep', { sweep, sym, code: r.code });
      await sleep(2500);
    }
    residualRows = await positions().catch(() => []);
  }
} finally {
  try { await directClient?.close(); } catch {}
  await resumeBot();
  const finals = await positions().catch(() => []);
  await record('final_flat_check', { openPositions: finals.map(r => `${r.InstrumentID}=${r.Position}`).join(',') || 'none' });
  const ok = results.filter(r => !r.error && r.entryCode === 200);
  console.log('\n=== SIX-PATH TEST SUMMARY ===');
  for (const r of results) {
    console.log(`${String(r.cycle)} ${String(r.kind).padEnd(7)} ${String(r.symbol ?? '').padEnd(9)} ` +
      (r.error ? `ERROR=${r.error}` :
        `entry=${r.entryCode} ack=${r.entryAckMs}ms filled=${r.filledBase ?? '?'} close=${r.closeCode ?? '-'} closeAck=${r.closeAckMs ?? '-'}ms closed=${r.closedBase ?? '-'}`));
  }
  const b = results.filter(r => r.kind === 'browser' && Number.isFinite(r.entryAckMs)).map(r => r.entryAckMs);
  const d = results.filter(r => r.kind === 'direct' && Number.isFinite(r.entryAckMs)).map(r => r.entryAckMs);
  const avg = a => a.length ? +(a.reduce((s, x) => s + x, 0) / a.length).toFixed(1) : '-';
  console.log(`\nentries accepted: ${ok.length}/6 · browser avg=${avg(b)}ms · direct avg=${avg(d)}ms`);
  console.log('journal:', journalPath);
  process.exitCode = 0;
}
