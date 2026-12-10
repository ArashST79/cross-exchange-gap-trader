#!/usr/bin/env node
// Latency laboratory for LBank on the signed-in browser session.
//
// Runs N real tiny orders cycling three transports, closes each immediately,
// and reports per-path dispatch->ACK statistics:
//   browser : signing happens inside the page (production path today)
//   direct  : node:http2 with node-side signing (chrome-free path)
//   hybrid  : node-side signing, page executes the fetch (node-prepared pipe)
//
// Every submission whose response is anything but an ACK aborts remaining
// submissions of the same class, so a venue challenge never escalates into a
// lockout. All fills get an immediate reduce-only mirror close.
//
// Requires LBANK_ENABLE_LIVE=1 and --confirm.

import { mkdir, appendFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';

const NOTIONAL_USDT = Number(process.env.LAB_NOTIONAL_USDT ?? 12);
const LEVERAGE = Number(process.env.SMOKE_LEVERAGE ?? 20);
const SYMBOL = String(process.env.SMOKE_SYMBOL ?? 'BTCUSDT');
const VENUE_SYMBOL = SYMBOL.toLowerCase();
const ORDER_SYMBOL = SYMBOL.toUpperCase();
const DASHBOARD_PORT = Number(process.env.DASHBOARD_PORT ?? 8793);
const QUERY_GAP_MS = Number(process.env.LIVE_QUERY_MIN_GAP_MS ?? 130);
const RUN_GAP_MS = Number(process.env.LAB_RUN_GAP_MS ?? 12000);
const RUNS_PER_PATH = Number(process.env.LAB_RUNS_PER_PATH ?? 2);

if (process.env.LBANK_ENABLE_LIVE !== '1' || !process.argv.includes('--confirm')) {
  console.error('Set LBANK_ENABLE_LIVE=1 and pass --confirm.');
  process.exit(2);
}
process.env.CDP_HOST ??= '127.0.0.1';
process.env.CDP_PORT ??= '18800';
process.env.LBANK_WEB_SIGNING_KEY_B64 ??= 'MjNiZWM0Zjg0ODkxMDk2ZTExMjgxMmMzMmM3YzMxYjM';

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const journalPath = 'journals/lbank-cycle/latency-lab-' + stamp + '.jsonl';
await mkdir('journals/lbank-cycle', { recursive: true });
async function record(event, fields = {}) {
  const row = { at: new Date().toISOString(), event, ...fields };
  await appendFile(journalPath, JSON.stringify(row) + '\n').catch(() => {});
  const compact = { ...row };
  delete compact.body;
  console.log('[' + row.at.slice(11, 23) + ']', JSON.stringify(compact));
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const numOrNull = v => Number.isFinite(Number(v)) ? Number(v) : null;

// ---------------------------------------------------------------------------

let labSummary = { ok: false, runs: [], blocked: false, blockSeenAt: null };

function looksRiskBlocked(msgText) {
  if (!msgText) return false;
  return /کنترل ریسک|موقت قادر به معامله|risk control/i.test(String(msgText));
}

// Dashboard control ----------------------------------------------------------

async function dashboardAction(action) {
  const response = await fetch(`http://127.0.0.1:${DASHBOARD_PORT}/api/lbank-runner`, {
    method: 'POST', headers: { Origin: `http://127.0.0.1:${DASHBOARD_PORT}`, 'X-LBank-Action': action },
    signal: AbortSignal.timeout(5000),
  });
  return response.json();
}
async function pauseBot() {
  const idle = await dashboardAction('hours-idle');
  if (!idle?.entrySchedule?.overridden || idle.entrySchedule.active !== false) {
    throw new Error('bot_idle_override_failed: ' + JSON.stringify(idle?.entrySchedule ?? null));
  }
  await record('bot_entries_paused');
}
async function resumeBot() {
  try {
    const scheduled = await dashboardAction('hours-scheduled');
    await record('bot_schedule_restored', { overridden: scheduled?.entrySchedule?.overridden ?? null });
  } catch (error) {
    await record('bot_restore_failed', { reason: String(error?.message ?? error).slice(0, 120) });
    console.error('ACTION NEEDED: bot stays Idle; restore manually.');
  }
}

// Quote feed (own WS, page-identical handshake) ------------------------------

import { randomUUID } from 'node:crypto';
const LB_WS_CONTEXT = '{"bvc":"202","isUsd":1}';
function lbWsUrl() {
  return 'wss://uuws.rerrkvifj.com/ws/v3'
    + '?ws_cid=web-legacy-' + randomUUID()
    + '&ws_attempt_id=web-legacy-attempt-' + randomUUID()
    + '&ws_client_trace_id=client-legacy-' + randomUUID()
    + '&ws_attempt_num=0&ws_schema=3&ws_open_id=LBA5H43343';
}
function createQuoteFeed({ symbol, priceTick }) {
  const upper = symbol.toUpperCase();
  const depthKey = `${upper}_${priceTick}_25`;
  const sub = (x, key) => JSON.stringify({
    x, y: String(x * 1e9 + 1), a: { i: key }, e: LB_WS_CONTEXT, z: 1,
  });
  let ws = null;
  let pinger = null;
  const state = { closed: false, frames: 0 };
  let last = null;
  function handleMessage(raw) {
    if (typeof raw !== 'string' || raw.length < 8 || !raw.trimStart().startsWith('{')) return;
    let d = null;
    try { d = JSON.parse(raw); } catch {
      try { d = JSON.parse(Buffer.from(raw, 'base64').toString('utf8')); } catch { return; }
    }
    if (!d || typeof d !== 'object') return;
    if (d.x === 3 && [3, 4].includes(d.z) && Array.isArray(d.b) && Array.isArray(d.s)) {
      const bids = d.b.map(r => [Number(r[0]), Number(r[1])]).sort((a, b) => b[0] - a[0]);
      const asks = d.s.map(r => [Number(r[0]), Number(r[1])]).sort((a, b) => a[0] - b[0]);
      const bid = bids[0]?.[0], ask = asks[0]?.[0], exchangeMs = Number(d.w);
      if (!(bid > 0 && bid < ask && Number.isSafeInteger(exchangeMs))) return;
      state.bid = bid; state.ask = ask;
      state.exchangeMs = exchangeMs;
      state.receiptWallMs = performance.timeOrigin + performance.now();
      state.levels = { bids, asks };
      state.frames++;
    }
  }
  async function start() {
    if (state.closed) throw new Error('feed_closed');
    if (ws && ws.readyState <= 1) return;
    ws = new WebSocket(lbWsUrl());
    ws.binaryType = 'arraybuffer';
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('quote_connect_timeout')), 8000);
      ws.onopen = () => { clearTimeout(timer); resolve(); };
      ws.onerror = () => { clearTimeout(timer); reject(new Error('quote_connect_error')); };
    });
    ws.send(sub(23, upper)); ws.send(sub(1, upper));
    ws.send(sub(3, depthKey)); ws.send(sub(4, upper));
    pinger = setInterval(() => { try { ws.send('ping'); } catch {} }, 12000);
    ws.onmessage = ev => handleMessage(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
    ws.onclose = () => { clearInterval(pinger); pinger = null; if (!state.closed) ws = null; };
    ws.onerror = () => {};
  }
  async function next({ maxWaitMs = 9000, maxAgeMs = 1500 } = {}) {
    await start();
    const t0 = performance.now();
    while (performance.now() - t0 < maxWaitMs) {
      if (state.bid != null) {
        const ageMs = performance.timeOrigin + performance.now() - state.exchangeMs;
        if (ageMs <= maxAgeMs) {
          return { bid: state.bid, ask: state.ask, ageMs: +ageMs.toFixed(1),
            levels: state.levels, frames: state.frames };
        }
      }
      if (!ws || ws.readyState > 1) await start();
      await sleep(120);
    }
    throw new Error(`quote_timeout frames=${state.frames}`);
  }
  function close() {
    state.closed = true;
    clearInterval(pinger); try { ws?.close(); } catch {}
    ws = null;
  }
  return { next, close, state };
}

// Page API -------------------------------------------------------------------

let lib;
const SESSION_GAP = QUERY_GAP_MS;
async function pageQuery(path, gapMs = SESSION_GAP) {
  await sleep(gapMs);
  return (await lib.pageApiStrict(path)).data;
}

// CDP passive tap: captures OPTIONS preflight + POST timings on the page ------

class NetworkTap {
  constructor(port, targetUrlMatcher) { this.port = port; this.matcher = targetUrlMatcher; this.rows = []; this.cdp = null; }
  async start() {
    const targets = await fetch(`http://127.0.0.1:${this.port}/json`).then(r => r.json());
    const tab = targets.find(t => t.type === 'page' && this.matcher.test(t.url));
    if (!tab) return;
    this.cdp = new WebSocket(tab.webSocketDebuggerUrl);
    let id = 0;
    const pending = new Map();
    const active = new Map();
    this.cdp.onmessage = e => {
      const m = JSON.parse(typeof e.data === 'string' ? e.data : Buffer.from(e.data).toString());
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
      const mm = m.method ?? '';
      if (!mm.startsWith('Network.')) return;
      if (mm === 'Network.requestWillBeSent') {
        let url; try { url = new URL(m.params.request.url); } catch { return; }
        if (url.hostname !== 'uuapi.rerrkvifj.com') return;
        active.set(m.params.requestId, {
          url: url.pathname, method: m.params.request.method,
          start: m.params.timestamp,
          wallStart: (m.params.wallTime ?? 0) * 1000,
          preflightFor: m.params.initiator?.type === 'preflight' ? m.params.initiator.requestId : null,
        });
      } else if (mm === 'Network.responseReceived') {
        const r = active.get(m.params.requestId);
        if (r) { r.headersAt = m.params.timestamp; r.status = m.params.response.status; r.protocol = m.params.response.protocol; r.connectionReused = m.params.response.connectionReused; }
      } else if (mm === 'Network.loadingFinished' || mm === 'Network.loadingFailed') {
        const r = active.get(m.params.requestId);
        if (!r) return;
        active.delete(m.params.requestId);
        r.doneAt = m.params.timestamp;
        r.failed = mm.endsWith('Failed');
        // Preflight pairs come through as their own OPTIONS rows too.
        this.rows.push({ ...r });
        if (this.rows.length > 200) this.rows.shift();
      }
    };
    await new Promise(resolve => {
      this.cdp.onopen = async () => {
        this.cdp.send(JSON.stringify({ id: ++id, method: 'Network.enable', params: {} }));
        resolve();
      };
    });
    void pending;
  }
  snapshotSince(wallMs) {
    return this.rows.filter(r => r.wallStart >= wallMs - 5);
  }
  analyzeSendSnapshot(rows, sendWallStart) {
    const opts = rows.filter(r => r.method === 'OPTIONS' && !r.preflightFor);
    const posts = rows.filter(r => r.method === 'POST' && r.url.includes('/cfd/cff/') && r.wallStart >= sendWallStart - 8);
    const preflightPairs = rows.filter(r => r.method === 'OPTIONS' && r.preflightFor);
    return {
      optionsObservations: opts.length,
      postCount: posts.length,
      firstPost: posts[0] ? {
        status: posts[0].status, protocol: posts[0].protocol, reused: posts[0].connectionReused,
        requestEventToSendMs: null,
        totalMs: posts[0].doneAt && posts[0].start ? +((posts[0].doneAt - posts[0].start) * 1000).toFixed(1) : null,
        startedWallMs: +(posts[0].wallStart).toFixed(1),
      } : null,
      pairedPreflight: preflightPairs.slice(-2).map(r => ({
        totalMs: r.doneAt && r.start ? +((r.doneAt - r.start) * 1000).toFixed(1) : null,
        status: r.status,
      })),
    };
  }
  async stop() { try { this.cdp?.close(); } catch {} this.cdp = null; }
}

// Transports -----------------------------------------------------------------

const SEND = '/cfd/cff/v1/SendOrderInsert';
const ACTION = '/cfd/action/v1.0/SendOrderAction';
const FORBIDDEN_IN_FETCH_HEADERS = /^sec-ch|^sec-fetch|^user-agent$|^origin$|^referer$|^accept-encoding$|^priority$|^cookie$|^connection$|^content-length$|^host$/i;

let directClient = null;
const sessionRef = { session: null, readAt: -Infinity };

function refreshNodesSession() {
  sessionRef.session = null; sessionRef.readAt = -Infinity;
}

async function sendBrowserOrder(body) {
  // The production path today: everything, including signing, runs in the page.
  const started = performance.now();
  const response = await lib.pageApi(SEND, 'POST', body);
  const finished = performance.now();
  let code = null, data = null, msg = null;
  try { const parsed = JSON.parse(response.body); code = parsed.code; data = parsed.data; msg = parsed.msg ?? parsed.message ?? null; } catch {}
  return { kind: 'browser', code, data, msg, status: response.status,
    timing: { ...response.timing, nodeTotalMs: +(finished - started).toFixed(2) } };
}

async function sendHybridOrder(body) {
  // Node prepares and signs the exact request; the page only executes fetch().
  // Two-phase: kick the fetch off inside the page, then poll the stored result
  // (avoids depending on Runtime.evaluate promise semantics).
  if (!sessionRef.session || performance.now() - sessionRef.readAt > 4000) {
    sessionRef.session = await lib.readSigningSession();
    sessionRef.readAt = performance.now();
  }
  const signed = lib.signSessionRequest(sessionRef.session, SEND, 'POST');
  const tMod = await import('../src/live/lbank-transport.mjs');
  const full = tMod.directRequestHeaders(signed);
  const headers = Object.fromEntries(Object.entries(full).filter(([name]) => !FORBIDDEN_IN_FETCH_HEADERS.test(name)));
  const payload = { url: 'https://uuapi.rerrkvifj.com' + SEND, headers, bodyStr: JSON.stringify(body) };
  const started = performance.now();
  await lib.pageRun(`
    window.__hybDone = false;
    window.__hybResult = null;
    (async () => {
      try {
        const spec = ${JSON.stringify(JSON.stringify(payload))};
        const parsed = JSON.parse(spec);
        const t0 = performance.now();
        const r = await fetch(parsed.url, { method: 'POST', headers: parsed.headers, body: parsed.bodyStr });
        const tH = performance.now();
        const txt = await r.text();
        const tB = performance.now();
        window.__hybResult = JSON.stringify({ status: r.status, body: txt,
          timing: { pageFetchStartedWallMs: performance.timeOrigin + t0,
            pageFetchToHeadersMs: +(tH - t0).toFixed(2), responseBodyMs: +(tB - tH).toFixed(2) } });
      } catch (e) {
        window.__hybResult = JSON.stringify({ status: null, body: '', error: String(e && e.message || e).slice(0, 160), timing: {} });
      }
      window.__hybDone = true;
    })();
    return 'kicked';
  `);
  const deadline = started + 9000;
  let parsed = null;
  while (performance.now() < deadline) {
    await sleep(60);
    const out = await lib.pageRun(`return window.__hybDone === true ? String(window.__hybResult ?? 'none') : 'pending';`);
    if (out !== 'pending' && out != null) { parsed = JSON.parse(String(out)); break; }
  }
  const finished = performance.now();
  if (!parsed) return { kind: 'hybrid', code: null, data: null, msg: 'hybrid_timeout', status: null,
    timing: { nodeTotalMs: +(finished - started).toFixed(2) } };
  let code = null, data = null, msg = null;
  try { const j = JSON.parse(parsed.body ?? '{}'); code = j.code; data = j.data; msg = j.msg ?? j.message ?? null; } catch {}
  if (parsed.error && !code) msg = (msg ?? '') + ' | pageError:' + parsed.error;
  return { kind: 'hybrid', code, data, msg, status: parsed.status,
    timing: { ...parsed.timing, nodeTotalMs: +(finished - started).toFixed(2) } };
}

async function sendDirectOrder(body) {
  const tMod = await import('../src/live/lbank-transport.mjs');
  if (!sessionRef.session || performance.now() - sessionRef.readAt > 4000) {
    sessionRef.session = await lib.readSigningSession();
    sessionRef.readAt = performance.now();
  }
  const signed = lib.signSessionRequest(sessionRef.session, SEND, 'POST');
  const headers = tMod.directRequestHeaders(signed);
  const started = performance.now();
  const response = await directClient.post({ path: SEND, headers, body: JSON.stringify(body) });
  const finished = performance.now();
  const bodyReadMs = Number(response.timing?.response_body_ms);
  let code = null, data = null, msg = null;
  try { const j = JSON.parse(response.body); code = j.code; data = j.data; msg = j.msg ?? j.message ?? null; } catch {}
  return { kind: 'direct', code, data, msg, status: response.status,
    timing: {
      authSignMs: null,
      sendToAckMs: Number.isFinite(bodyReadMs) ? +(finished - started - bodyReadMs).toFixed(2) : +(finished - started).toFixed(2),
      bodyReadMs: Number.isFinite(bodyReadMs) ? bodyReadMs : null,
      nodeTotalMs: +(finished - started).toFixed(2),
    } };
}

const transports = { browser: sendBrowserOrder, hybrid: sendHybridOrder, direct: sendDirectOrder };

// Reconciliation --------------------------------------------------------------

const ackOrderId = data => {
  const raw = data?.OrderSysID ?? data?.OrderSysId ?? data?.orderSysID ??
    data?.OrderID ?? data?.OrderId ?? (typeof data === 'object' && !Array.isArray(data)
      ? Object.values(data ?? {}).find(v => /^\d{10,}$/.test(String(v))) : null);
  return raw == null ? '' : String(raw);
};
const listOf = raw => Array.isArray(raw) ? raw
  : Array.isArray(raw?.rows) ? raw.rows
  : Array.isArray(raw?.data) ? raw.data
  : Array.isArray(raw?.data?.data) ? raw.data.data : [];

async function orderRow(orderId) {
  const rows = await pageQuery('/cfd/query/v1.0/Order');
  const list = Array.isArray(rows?.rows) ? rows.rows : Array.isArray(rows) ? rows : [];
  return list.find(row => String(row?.OrderSysID ?? '') === orderId) ?? null;
}
function remainOf(row) {
  const remain = numOrNull(row?.VolumeRemain ?? row?.RemainVolume ?? row?.remainVolume);
  if (remain !== null) return remain;
  const v = numOrNull(row?.Volume), f = numOrNull(row?.FilledVolume ?? row?.Filled ?? row?.TradeVolume);
  if (v !== null && f !== null) return Math.max(0, v - f);
  return null;
}
async function tradesFor(orderId, maxPages = 2) {
  const fills = [];
  const seen = new Set();
  for (let page = 1; page <= maxPages; page++) {
    const data = await pageQuery(`/cfd/query/v1.0/Trade?pageNo=${page}&pageSize=100`);
    const rows = listOf(data);
    for (const t of rows) {
      if (String(t?.OrderSysID ?? '') !== orderId) continue;
      const id = String(t?.TradeID ?? t?.BusinessNo ?? '');
      if (!id || seen.has(id)) continue;
      seen.add(id);
      fills.push({ price: numOrNull(t.Price), volume: numOrNull(t.Volume), fee: numOrNull(t.Fee) });
    }
    if (rows.length < 100) break;
  }
  return fills.filter(f => f.price > 0 && f.volume > 0);
}
async function cancelThroughBrowser(orderId) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const response = await lib.pageApi(ACTION, 'POST', { ActionFlag: '1', OrderSysID: orderId })
      .catch(error => ({ error: true }));
    if (response && !response.error) {
      let code = null;
      try { code = JSON.parse(response.body)?.code ?? null; } catch {}
      if (code === 200) { /* proceed */ }
    }
    await sleep(500);
    const row = await orderRow(orderId).catch(() => undefined);
    const rem = row ? remainOf(row) : null;
    if (row === undefined || (rem !== null && rem <= 1e-9)) return true;
  }
  return false;
}
async function verifyFlatAndOpenOrders() {
  const posData = await pageQuery('/cfd/query/v1.0/Position?ProductGroup=SwapU');
  const posRows = listOf(posData);
  const active = posRows.filter(row => Math.abs(numOrNull(row?.Position) ?? 0) > 1e-9);
  await sleep(QUERY_GAP_MS);
  const ordData = await pageQuery('/cfd/query/v1.0/Order');
  const ordRows = listOf(ordData);
  const openRemains = ordRows.filter(row => remainOf(row) === null || remainOf(row) > 1e-9).length;
  return { flat: active.length === 0, openOrders: openRemains,
    btcLeverage: (() => { const row = posRows.find(r => String(r?.InstrumentID ?? '').toLowerCase() === VENUE_SYMBOL);
      return row ? ['Leverage','LeverageMultiple','lever','leverage'].map(k => numOrNull(row[k])).find(v => v !== null) ?? null : null; })(),
    positionRows: posRows.length };
}

// Experiment runner ------------------------------------------------------------

const tickSnap = (value, tick) => Number(value.toFixed(Math.max(0, Math.round(-Math.log10(tick)))));
const sendVia = (kind, body) => transports[kind](body);

async function runOne({ kind, rules, feed, index }) {
  const tag = `${index}-${kind}`;
  const result = { tag, kind };
  const quote = await feed.next();
  const tick = rules.priceTick;
  const step = rules.volumeTick;
  const volumeBase = Math.max(step, Math.floor(NOTIONAL_USDT / quote.ask / step) * step);
  const volumeContracts = volumeBase * (rules.contractMultiplier ?? 1);
  const entryBody = {
    InstrumentID: ORDER_SYMBOL, ExchangeID: 'Exchange',
    Direction: '0', OffsetFlag: '0',
    Price: tickSnap(quote.ask * 1.0005, tick), Volume: volumeContracts,
    orderProportion: '0.0000',
    OrderPriceType: '0', OrderType: '1',
  };
  result.notionalUsdt = +(volumeContracts * entryBody.Price).toFixed(2);
  const dispatchWall = performance.timeOrigin + performance.now();
  const response = await sendVia(kind, entryBody);
  const ackWall = performance.timeOrigin + performance.now();
  result.dispatchToAckMs = +(ackWall - dispatchWall).toFixed(2);
  result.nodeTotalMs = response.timing?.nodeTotalMs ?? null;
  result.transportTiming = response.timing ?? null;
  result.code = response.code;
  result.msg = response.msg ?? null;
  await record('send_returned', { tag, kind: response.kind, code: response.code, msg: response.msg,
    dispatchToAckMs: result.dispatchToAckMs, nodeTotalMs: result.nodeTotalMs,
    transportTiming: response.timing });

  if (looksRiskBlocked(result.msg)) {
    labSummary.blocked = true;
    labSummary.blockSeenAt = { tag, kind, at: new Date().toISOString(), code: result.code, msg: result.msg };
  }
  if (result.code !== 200) return result;

  const orderId = ackOrderId(response.data);
  if (!orderId) {
    result.warn = 'no_order_id keys=' + (response.data && typeof response.data === 'object'
      ? Object.keys(response.data).slice(0, 12).join('|') : String(typeof response.data));
    return result;
  }

  // Trade history lags behind matching; poll until fills appear or settle.
  let fills = [];
  for (let poll = 1; poll <= 4; poll++) {
    await sleep(300);
    fills = await tradesFor(orderId).catch(() => []);
    if (fills.length || poll === 4) break;
  }
  result.filledVolume = fills.reduce((s, f) => s + (f.volume ?? 0), 0);
  result.fillCount = fills.length;
  result.avgFillPrice = fills.length
    ? +(fills.reduce((s, f) => s + f.price * f.volume, 0) / (result.filledVolume || 1)).toFixed(6) : null;
  const row = await orderRow(orderId).catch(() => null);
  const remain = row ? remainOf(row) : null;
  if (remain !== null && remain > 1e-9) {
    result.restingRemainderCleaned = await cancelThroughBrowser(orderId);
  }
  if (result.filledVolume <= 0) return result;

  const closeQuote = await feed.next({ maxWaitMs: 6000 }).catch(() => null);
  if (!closeQuote) { result.closeFailed = 'no_close_quote'; return result; }
  const closeBody = {
    InstrumentID: ORDER_SYMBOL, ExchangeID: 'Exchange',
    Direction: '1', OffsetFlag: '1',
    Price: tickSnap(closeQuote.bid * 0.9995, tick), Volume: result.filledVolume,
    orderProportion: '0.0000',
    OrderPriceType: '0', OrderType: '1',
  };
  const closeDispatch = performance.timeOrigin + performance.now();
  const closeResponse = await sendVia(kind, closeBody);
  result.closeDispatchToAckMs = +((performance.timeOrigin + performance.now()) - closeDispatch).toFixed(2);
  result.closeCode = closeResponse.code;
  await record('close_returned', { tag, kind, code: closeResponse.code, msg: closeResponse.msg,
    dispatchToAckMs: result.closeDispatchToAckMs });
  if (closeResponse.code === 200) {
    const closeOrderId = ackOrderId(closeResponse.data);
    if (closeOrderId) {
      let closeFills = [];
      for (let poll = 1; poll <= 4; poll++) {
        await sleep(300);
        closeFills = await tradesFor(closeOrderId).catch(() => []);
        if (closeFills.length || poll === 4) break;
      }
      result.closedVolume = closeFills.reduce((s, f) => s + (f.volume ?? 0), 0);
      // Any residue goes through a browser cancel, then a reduce-only marketable
      // sell covering whatever filled but was not closed.
      let outstanding = result.filledVolume - result.closedVolume;
      if ((remainOf(await orderRow(closeOrderId).catch(() => ({}))) ?? 0) > 1e-9) {
        result.remainderCancel = await cancelThroughBrowser(closeOrderId);
      }
      for (let sweep = 0; sweep < 3 && outstanding > result.filledVolume * 0.001; sweep++) {
        const sweepQuote = await feed.next({ maxWaitMs: 5000 }).catch(() => null);
        if (!sweepQuote) break;
        const sweepBody = { InstrumentID: ORDER_SYMBOL, ExchangeID: 'Exchange',
          Direction: '1', OffsetFlag: '1', OrderPriceType: '0', OrderType: '1',
          Price: tickSnap(sweepQuote.bid * 0.998, tick),
          Volume: Math.max(outstanding, rules.volumeTick * (rules.contractMultiplier ?? 1)),
          orderProportion: '0.0000' };
        const sweepResponse = await sendVia('browser', sweepBody);
        const sweepId = ackOrderId(sweepResponse.data);
        result.sweeps = (result.sweeps ?? 0) + 1;
        await record('sweep_close', { tag, code: sweepResponse.code });
        if (sweepResponse.code !== 200 || !sweepId) break;
        for (let poll = 1; poll <= 3; poll++) {
          await sleep(350);
          const sf = await tradesFor(sweepId).catch(() => []);
          const sv = sf.reduce((s, f) => s + (f.volume ?? 0), 0);
          outstanding = +(outstanding - sv).toFixed(10);
          if (sv > 0 || poll === 3) break;
        }
      }
    }
  }
  const finalCheck = await verifyFlatAndOpenOrders().catch(e => ({ error: String(e).slice(0, 80) }));
  result.finalFlat = finalCheck.flat === true && finalCheck.openOrders === 0;
  await record('run_done', { tag, ...result });
  return result;
}

// Main -------------------------------------------------------------------------

const tap = new NetworkTap(Number(process.env.CDP_PORT ?? 18800), /lbank\.com\/futures/);

async function main() {
  try {
    await record('lab_start', { notionalUsdt: NOTIONAL_USDT, leverage: LEVERAGE, runGapMs: RUN_GAP_MS });
    await pauseBot();

    lib = await import('../src/lbank/lbank-lib.mjs');

    const check = await verifyFlatAndOpenOrders();
    await record('initial_check', check);
    if (!check.flat || check.openOrders !== 0) throw new Error(`not_safe_to_start flat=${check.flat} open=${check.openOrders}`);

    const rulesRaw = await pageQuery('/cfd/instrment/v1/tradeRuleDetail?productGroup=SwapU&instrument=' + encodeURIComponent(VENUE_SYMBOL), 0);
    const rules = {
      priceTick: numOrNull(rulesRaw.priceTick), volumeTick: numOrNull(rulesRaw.volumeTick),
      minVolume: numOrNull(rulesRaw.minOrderVolume), contractMultiplier: numOrNull(rulesRaw.volumeMultiple ?? rulesRaw.contractMultiplier) ?? 1,
    };
    await record('rules', rules);

    const feed = createQuoteFeed({ symbol: SYMBOL, priceTick: rules.priceTick });
    await feed.next();

    await tap.start();
    await record('network_tap_started');

    directClient = (await import('../src/live/lbank-direct-h2.mjs')).createDirectH2();
    await directClient.warm();
    await record('direct_warmed');

    const sequence = [
      ...Array(RUNS_PER_PATH).fill('browser'),
      ...Array(RUNS_PER_PATH).fill('direct'),
      ...Array(RUNS_PER_PATH).fill('hybrid'),
      ...Array(RUNS_PER_PATH).fill('browser'),
      ...Array(RUNS_PER_PATH).fill('direct'),
    ];

    let index = 1;
    for (const kind of sequence) {
      if (labSummary.blocked) break;
      const snapBefore = tap.snapshotSince(performance.timeOrigin + performance.now() - 50);
      void snapBefore;
      const sendWallBefore = performance.timeOrigin + performance.now();
      const result = await runOne({ kind, rules, feed, index });
      // Preflight analysis applies to browser/hybrid (fetch-based) sends.
      if (kind === 'browser' || kind === 'hybrid') {
        const rows = tap.snapshotSince(sendWallBefore - 50);
        result.networkTap = tap.analyzeSendSnapshot(rows, sendWallBefore);
        await record('network_analysis', { tag: result.tag, ...result.networkTap });
      }
      labSummary.runs.push(result);
      index++;
      if (labSummary.blocked) break;
      await sleep(RUN_GAP_MS);
    }

    const finalCheck = await verifyFlatAndOpenOrders().catch(() => null);
    await record('final_check', finalCheck ?? {});

    // Last-mile flattener: whatever still sits open gets closed through the
    // browser path before the lab exits.
    let residual = null;
    try {
      const posData = await pageQuery('/cfd/query/v1.0/Position?ProductGroup=SwapU');
      const rows = listOf(posData);
      const activeRow = rows.find(row => String(row?.InstrumentID ?? '').toLowerCase() === VENUE_SYMBOL
        && Math.abs(numOrNull(row?.Position) ?? 0) > 1e-9) ??
        rows.find(row => Math.abs(numOrNull(row?.Position) ?? 0) > 1e-9) ?? null;
      if (activeRow) {
        residual = numOrNull(activeRow.Position);
        await record('residual_position_detected', { instrument: activeRow.InstrumentID, position: residual });
        const tickFromRules = rules.priceTick;
        for (let sweep = 1; sweep <= 3 && Math.abs(residual) > 1e-9; sweep++) {
          const q = await feed.next({ maxWaitMs: 6000 }).catch(() => null);
          if (!q) break;
          const sellQty = residual > 0;
          const price = sellQty ? tickSnap(q.bid * 0.998, tickFromRules)
            : tickSnap(q.ask * 1.002, tickFromRules);
          const body = { InstrumentID: String(activeRow.InstrumentID).toUpperCase(), ExchangeID: 'Exchange',
            Direction: sellQty ? '1' : '0', OffsetFlag: '1', OrderPriceType: '0', OrderType: '1',
            Price: price, Volume: Math.abs(residual), orderProportion: '0.0000' };
          const r = await sendBrowserOrder(body);
          await record('residual_close_attempt', { sweep, code: r.code, msg: r.msg });
          if (r.code !== 200) break;
          await sleep(1200);
          const again = await pageQuery('/cfd/query/v1.0/Position?ProductGroup=SwapU');
          const againRows = listOf(again).filter(row =>
            String(row?.InstrumentID ?? '').toUpperCase() === String(activeRow.InstrumentID).toUpperCase());
          residual = +(againRows.reduce((sum, row) => sum + (numOrNull(row.Position) ?? 0), 0)).toFixed(10);
        }
      }
      await record('residual_check_final', { residual });
    } catch (error) {
      await record('residual_check_failed', { reason: String(error?.message ?? error).slice(0, 160) });
    }

    // Aggregate stats.
    const stats = {};
    for (const kind of ['browser', 'direct', 'hybrid']) {
      const acks = labSummary.runs.filter(r => r.kind === kind && r.code === 200 && r.dispatchToAckMs != null)
        .map(r => r.dispatchToAckMs).sort((a, b) => a - b);
      const nodes = labSummary.runs.filter(r => r.kind === kind && r.code === 200 && r.nodeTotalMs != null)
        .map(r => r.nodeTotalMs).sort((a, b) => a - b);
      if (acks.length) stats[kind] = {
        n: acks.length,
        dispatchToAckMs: { min: acks[0], median: acks[Math.floor(acks.length / 2)], max: acks.at(-1) },
        nodeTotalMs: nodes.length ? { min: nodes[0], median: nodes[Math.floor(nodes.length / 2)], max: nodes.at(-1) } : null,
        rejected: labSummary.runs.filter(r => r.kind === kind && r.code !== 200).length,
      };
    }
    labSummary.stats = stats;
    labSummary.ok = true;
  } catch (error) {
    labSummary.ok = false;
    labSummary.error = String(error?.message ?? error).slice(0, 300);
    console.error('LAB_FAILED:', labSummary.error);
  } finally {
    try { directClient?.close(); } catch {}
    try { await tap.stop(); } catch {}
    await resumeBot();
    await record('lab_summary', labSummary);
    console.log('\n=== LATENCY LAB SUMMARY ===');
    console.log(JSON.stringify(labSummary, null, 2));
    console.log('journal:', journalPath);
    process.exitCode = labSummary.ok ? 0 : 3;
  }
}

await main();
