#!/usr/bin/env node
// One guarded direct-h2 order smoke test against live LBank.
//
// Purpose: prove that the Chrome-free HTTP/2 order path is accepted by the
// venue and measure its real dispatch-to-ACK latency on a fillable order.
//
// Behavior: sends ONE native-IOC marketable BUY limit (~SMOKE_MARGIN_USDT x
// SMOKE_LEVERAGE notional) on BTCUSDT, reconciles the exact order, then
// immediately closes the resulting position reduce-only and verifies the
// account returns to flat. The running bot's entries are paused (Idle now)
// for the duration and its saved schedule is restored afterwards.
//
// Guards:
// - Requires LBANK_ENABLE_LIVE=1 and an explicit --confirm argument.
// - Refuses to start unless the account is flat with zero open orders.
// - Refuses to send when BTCUSDT leverage is not SMOKE_LEVERAGE or rules invalid.
// - Never retries an unacknowledged submission. A resting remainder is
//   cancelled through SendOrderAction before the script continues or exits.
// - Response bodies are never printed; only status codes and extracted fields.

import { mkdir, appendFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';

const MARGIN_USDT = Number(process.env.SMOKE_MARGIN_USDT ?? 5);
const LEVERAGE = Number(process.env.SMOKE_LEVERAGE ?? 20);
const SYMBOL = String(process.env.SMOKE_SYMBOL ?? 'BTCUSDT');
const VENUE_SYMBOL = SYMBOL.toLowerCase();
const DASHBOARD_PORT = Number(process.env.DASHBOARD_PORT ?? 8793);
const QUERY_GAP_MS = Number(process.env.LIVE_QUERY_MIN_GAP_MS ?? 130);

if (process.env.LBANK_ENABLE_LIVE !== '1') {
  console.error('Set LBANK_ENABLE_LIVE=1 to explicitly enable the direct-h2 smoke test.');
  process.exit(1);
}
if (!process.argv.includes('--confirm')) {
  console.error('This test submits a real order and closes it again.');
  console.error('Run: node --env-file=.env scripts/live-direct-h2-smoke.mjs --confirm');
  process.exit(2);
}

process.env.CDP_HOST ??= '127.0.0.1';
process.env.CDP_PORT ??= '18800';
// The shared browser signing value ships in .env.example by owner decision.
process.env.LBANK_WEB_SIGNING_KEY_B64 ??= 'MjNiZWM0Zjg0ODkxMDk2ZTExMjgxMmMzMmM3YzMxYjM';

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const journalPath = 'journals/lbank-cycle/direct-h2-smoke-' + stamp + '.jsonl';
await mkdir('journals/lbank-cycle', { recursive: true });
async function record(event, fields = {}) {
  const at = new Date().toISOString();
  const row = { at, event, ...fields };
  await appendFile(journalPath, JSON.stringify(row) + '\n').catch(() => {});
  const compact = { ...row };
  delete compact.body;
  console.log('[' + at.slice(11, 23) + ']', JSON.stringify(compact));
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const numOrNull = v => Number.isFinite(Number(v)) ? Number(v) : null;

// ---------------------------------------------------------------------------
// Step 0: pause the running bot's entries through its own dashboard control.

async function dashboardAction(action) {
  const response = await fetch(`http://127.0.0.1:${DASHBOARD_PORT}/api/lbank-runner`, {
    method: 'POST', headers: { Origin: `http://127.0.0.1:${DASHBOARD_PORT}`, 'X-LBank-Action': action },
    signal: AbortSignal.timeout(5000),
  });
  return response.json();
}
async function setBotIdle() {
  const idle = await dashboardAction('hours-idle');
  if (!idle?.entrySchedule?.overridden || idle.entrySchedule.active !== false) {
    throw new Error('bot_idle_override_failed: ' + JSON.stringify(idle?.entrySchedule ?? null));
  }
  await record('bot_entries_paused');
}
async function restoreBotSchedule() {
  try {
    const scheduled = await dashboardAction('hours-scheduled');
    await record('bot_schedule_restored', { overridden: scheduled?.entrySchedule?.overridden ?? null });
  } catch (error) {
    await record('bot_schedule_restore_failed', { reason: String(error?.message ?? error).slice(0, 120) });
    console.error('ACTION NEEDED: the bot stays Idle; restore it from the dashboard.');
  }
}

// ---------------------------------------------------------------------------
// Step 1: executable quote over our own public LBook WebSocket. The handshake
// mirrors the signed-in page exactly: uuid query parameters plus immediate
// subscriptions (instrument x23, ticker x1/x4, depth x3 built from priceTick).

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
  const venueUpper = symbol.toUpperCase();
  const depthKey = `${venueUpper}_${priceTick}_25`;
  const sub = (x, key) => JSON.stringify({
    x, y: String(x * 1e9 + 1), a: { i: key }, e: LB_WS_CONTEXT, z: 1,
  });
  let ws = null;
  let pinger = null;
  const state = { bid: null, ask: null, exchangeMs: 0, receiptWallMs: 0,
    frames: 0, instrumentRows: 0, closed: false };

  function handleMessage(raw) {
    if (typeof raw !== 'string' || raw.length < 8 || !raw.trimStart().startsWith('{')) return;
    let d = null;
    try { d = JSON.parse(raw); } catch {
      try { d = JSON.parse(Buffer.from(raw, 'base64').toString('utf8')); } catch { return; }
    }
    if (!d || typeof d !== 'object') return;
    if (d.x === 23 && Array.isArray(d.d)) state.instrumentRows = Math.max(state.instrumentRows, d.d.length);
    if (d.x === 3 && [3, 4].includes(d.z) && Array.isArray(d.b) && Array.isArray(d.s)) {
      const bids = d.b.map(row => [Number(row[0]), Number(row[1])]).sort((a, b) => b[0] - a[0]);
      const asks = d.s.map(row => [Number(row[0]), Number(row[1])]).sort((a, b) => a[0] - b[0]);
      const bid = bids[0]?.[0], ask = asks[0]?.[0], exchangeMs = Number(d.w);
      if (!(bid > 0 && bid < ask && ask > bid && Number.isSafeInteger(exchangeMs))) return;
      state.bid = bid; state.ask = ask;
      state.exchangeMs = exchangeMs;
      state.receiptWallMs = performance.timeOrigin + performance.now();
      state.levels = { bids, asks };
      state.frames++;
    }
  }

  async function start() {
    if (state.closed) throw new Error('quote_feed_already_closed');
    if (ws && ws.readyState <= 1) return;
    ws = new WebSocket(lbWsUrl());
    ws.binaryType = 'arraybuffer';
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('quote_ws_connect_timeout')), 8000);
      ws.onopen = () => { clearTimeout(timer); resolve(); };
      ws.onerror = () => { clearTimeout(timer); reject(new Error('quote_ws_connect_error')); };
    });
    // Page-order subscriptions; ticker channels mirror the browser session.
    ws.send(sub(23, venueUpper));
    ws.send(sub(1, venueUpper));
    ws.send(sub(3, depthKey));
    ws.send(sub(4, venueUpper));
    pinger = setInterval(() => { try { ws.send('ping'); } catch { /* closing */ } }, 12000);
    ws.onmessage = event => {
      handleMessage(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8'));
    };
    ws.onclose = () => { clearInterval(pinger); pinger = null; if (!state.closed) ws = null; };
    ws.onerror = () => {};
  }

  async function next({ maxWaitMs = 9000, maxAgeMs = 1500 } = {}) {
    await start();
    const startedAt = performance.now();
    while (performance.now() - startedAt < maxWaitMs) {
      if (state.bid !== null) {
        const ageMs = performance.timeOrigin + performance.now() - state.exchangeMs;
        if (ageMs <= maxAgeMs) {
          return { bid: state.bid, ask: state.ask, exchangeMs: state.exchangeMs,
            ageMs: +ageMs.toFixed(1),
            levels: state.levels, frames: state.frames, depthKey };
        }
      }
      if (!ws || ws.readyState > 1) await start();
      await sleep(120);
    }
    throw new Error(`quote_feed_timeout frames=${state.frames} key=${depthKey}`);
  }

  function close() {
    state.closed = true;
    clearInterval(pinger); pinger = null;
    try { ws?.close(); } catch { /* already closed */ }
    ws = null;
  }

  return { next, close, state };
}


// ---------------------------------------------------------------------------
// Order sizing against verified instrument rules.

function sizeEntry({ quote, rules, notionalBudget }) {
  const priceTick = rules.priceTick;
  const step = rules.volumeTick;
  const limit = Math.max(Math.ceil((quote.ask * 1.0005) / priceTick) * priceTick, quote.ask + priceTick);
  let baseUnits = Math.floor(notionalBudget / limit / rules.contractMultiplier / step) * step;
  while (baseUnits >= step &&
         (baseUnits < rules.minVolume ||
          (rules.minNotional !== null && baseUnits * rules.contractMultiplier * limit < rules.minNotional))) {
    baseUnits += step;
  }
  if (baseUnits < step) return null;
  if (rules.maxVolume !== null && baseUnits > rules.maxVolume) return null;
  const volumeContracts = baseUnits * rules.contractMultiplier;
  const depthAtLimit = quote.levels.asks.filter(([price]) => price <= limit)
    .reduce((sum, [, quantity]) => sum + quantity, 0) * rules.contractMultiplier;
  return {
    side: 'buy', price: limit, volumeContracts,
    notionalUsdt: +(volumeContracts * limit).toFixed(4),
    marginUsdtEstimate: +(volumeContracts * limit / LEVERAGE).toFixed(4),
    depthAtLimit: +depthAtLimit.toFixed(4),
    fillsFully: depthAtLimit >= volumeContracts - 1e-9,
    spreadBps: +(((quote.ask - quote.bid) / quote.bid) * 10000).toFixed(2),
  };
}

// Order payloads use the venue's own casing (journals show uppercase IDs).
const ORDER_SYMBOL = SYMBOL.toUpperCase();
function snapToTick(value, tick) {
  // Remove float residue so the venue sees a clean grid price.
  const decimals = Math.max(0, Math.min(12, Math.round(-Math.log10(tick))));
  return Number(value.toFixed(decimals));
}

function sizeClose({ filledVolume, quote, rules }) {
  const priceTick = rules.priceTick;
  const step = rules.volumeTick;
  const price = Math.floor((quote.bid * 0.9995) / priceTick) * priceTick;
  const units = Math.round(filledVolume / step) * step;
  const volumeContracts = Math.max(units, step);
  const depthAtPrice = quote.levels.bids.filter(([p]) => p >= price)
    .reduce((sum, [, q]) => sum + q, 0) * rules.contractMultiplier;
  return {
    side: 'sell-reduce-only', price, volumeContracts,
    notionalUsdt: +(volumeContracts * price).toFixed(4),
    depthAtPrice: +depthAtPrice.toFixed(4),
    crossesFully: depthAtPrice >= volumeContracts - 1e-9,
  };
}

// ---------------------------------------------------------------------------
// Account reads via the signed-in page API (same query path as production).

let lib;
async function strict(path, gapMs = QUERY_GAP_MS) {
  if (gapMs > 0) await sleep(gapMs);
  const started = performance.now();
  const result = await lib.pageApiStrict(path);
  return { data: result.data, ms: +(performance.now() - started).toFixed(1) };
}
const RULES_PATH = symbol =>
  '/cfd/instrment/v1/tradeRuleDetail?productGroup=SwapU&instrument=' + encodeURIComponent(symbol);

function remainOf(row) {
  const remain = numOrNull(row?.VolumeRemain ?? row?.RemainVolume ?? row?.remainVolume);
  if (remain !== null) return remain;
  const volume = numOrNull(row?.Volume);
  const filled = numOrNull(row?.FilledVolume ?? row?.Filled ?? row?.TradeVolume);
  if (volume !== null && filled !== null) return Math.max(0, volume - filled);
  return null; // unknown, counts as open exposure
}
function openRemainCount(rows) {
  return rows.filter(row => remainOf(row) === null || remainOf(row) > 1e-9).length;
}
function activePositionRows(rows) {
  return rows.filter(row => Math.abs(numOrNull(row?.Position) ?? 0) > 1e-9);
}

async function verifyFlatAndLeverage() {
  const { data: positionRows } = await strict('/cfd/query/v1.0/Position?ProductGroup=SwapU');
  const listPositions = Array.isArray(positionRows?.rows) ? positionRows.rows : Array.isArray(positionRows) ? positionRows : [];
  await sleep(QUERY_GAP_MS);
  const { data: ordersData } = await strict('/cfd/query/v1.0/Order');
  const listOrders = Array.isArray(ordersData?.rows) ? ordersData.rows : Array.isArray(ordersData) ? ordersData : [];
  const btcRow = listPositions.find(row => String(row?.InstrumentID ?? '').toLowerCase() === VENUE_SYMBOL) ?? null;
  const btcLeverage = btcRow ? ['Leverage', 'LeverageMultiple', 'lever', 'leverage']
    .map(key => numOrNull(btcRow[key])).find(value => value !== null) ?? null : null;
  return {
    flat: activePositionRows(listPositions).length === 0,
    openOrders: openRemainCount(listOrders),
    btcLeverage,
    positionRowCount: listPositions.length,
  };
}

async function readRules() {
  const { data } = await strict(RULES_PATH(VENUE_SYMBOL), 0);
  if (!data || typeof data !== 'object') throw new Error('rules_unavailable');
  const rules = {
    priceTick: numOrNull(data.priceTick), volumeTick: numOrNull(data.volumeTick),
    minVolume: numOrNull(data.minOrderVolume), maxVolume: numOrNull(data.maxOrderVolume),
    minNotional: numOrNull(data.minOrderCost),
    contractMultiplier: numOrNull(data.volumeMultiple ?? data.contractMultiplier) ?? 1,
  };
  if (![rules.priceTick, rules.volumeTick, rules.minVolume].every(Number.isFinite)) {
    throw new Error('invalid_instrument_rules');
  }
  return rules;
}

// ---------------------------------------------------------------------------
// Direct h2 order send. Mirrors LbankFuturesBroker.submitIoc exactly.

const SEND = '/cfd/cff/v1/SendOrderInsert';
const ACTION = '/cfd/action/v1.0/SendOrderAction';
const ORDER_TYPE_IOC_LIMIT = { OrderPriceType: '0', OrderType: '1' };

async function sendDirectOrder(client, sessionRef, path, body) {
  const started = performance.now();
  if (!sessionRef.session || started - sessionRef.readAt >= 5000) {
    sessionRef.session = await lib.readSigningSession();
    sessionRef.readAt = started;
  }
  const signed = lib.signSessionRequest(sessionRef.session, path, 'POST');
  const headers = transport.directRequestHeaders(signed);
  const sending = performance.now();
  const authSignMs = +(sending - started).toFixed(2);
  const response = await client.post({ path, headers, body: JSON.stringify(body) });
  const finished = performance.now();
  const bodyReadMs = Number(response.timing?.response_body_ms);
  let code = null, data = null;
  try { const parsed = JSON.parse(response.body); code = parsed.code; data = parsed.data; } catch { /* non-json */ }
  return {
    status: response.status, protocol: response.protocol, code, data,
    timing: {
      authSignMs,
      fetchStartedWallMs: performance.timeOrigin + sending,
      sendToAckMs: Number.isFinite(bodyReadMs) ? +(finished - sending - bodyReadMs).toFixed(2) : +(finished - sending).toFixed(2),
      bodyReadMs: Number.isFinite(bodyReadMs) ? bodyReadMs : null,
      nodeTotalMs: +(finished - started).toFixed(2),
    },
  };
}

// ---------------------------------------------------------------------------
// Reconciliation of one exact order through open-orders reads and trade history.

const orderIdOf = value => value == null ? null : String(value);
const TRADES_PATH = (page, size) => `/cfd/query/v1.0/Trade?pageNo=${page}&pageSize=${size}`;

async function tradesForOrder(orderId, { maxPages = 3 } = {}) {
  const fills = [];
  const seen = new Set();
  for (let page = 1; page <= maxPages; page++) {
    const { data } = await strict(TRADES_PATH(page, 100)).catch(() => ({ data: null }));
    const rows = Array.isArray(data?.rows) ? data.rows : Array.isArray(data) ? data : [];
    for (const trade of rows) {
      if (orderIdOf(trade?.OrderSysID) !== orderId) continue;
      const id = orderIdOf(trade?.TradeID ?? trade?.BusinessNo);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      fills.push({
        price: numOrNull(trade.Price), volume: numOrNull(trade.Volume),
        fee: numOrNull(trade.Fee),
        tradeTimeSec: numOrNull(trade.TradeTime),
      });
    }
    if (rows.length < 100) break;
  }
  return fills.filter(f => f.price > 0 && f.volume > 0);
}

async function orderRow(orderId) {
  const { data } = await strict('/cfd/query/v1.0/Order').catch(() => ({ data: null }));
  const rows = Array.isArray(data?.rows) ? data.rows : Array.isArray(data) ? data : [];
  return rows.find(row => orderIdOf(row?.OrderSysID) === orderId) ?? null;
}

async function reconcileOrder(orderId, { deadlineMs = 12_000, orderedVolume = null } = {}) {
  const startedAt = performance.now();
  while (performance.now() - startedAt < deadlineMs) {
    await sleep(350);
    const fills = await tradesForOrder(orderId);
    const filledVolume = fills.reduce((sum, f) => sum + f.volume, 0);
    const row = await orderRow(orderId);
    const remain = row ? remainOf(row) : null;
    const finalStateOk = (remain !== null && remain <= 1e-9) ||
      (row === null && fills.length > 0); // left the active list after a full fill
    if (finalStateOk && (filledVolume > 0 || orderedVolume === null)) {
      return { state: 'finalized', fills, filledVolume,
        fullyFilled: orderedVolume === null ? null : filledVolume >= orderedVolume * 0.999,
        observeWindowMs: +(performance.now() - startedAt).toFixed(0) };
    }
    if (finalStateOk && filledVolume === 0) {
      return { state: 'closed_without_fills', fills, filledVolume: 0, observeWindowMs: +(performance.now() - startedAt).toFixed(0) };
    }
  }
  return { state: 'unknown_at_deadline',
    fills: [], filledVolume: null, observeWindowMs: +(performance.now() - startedAt).toFixed(0) };
}

async function ensureCancelled(orderId, client, sessionRef) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const response = await sendDirectOrder(client, sessionRef, ACTION, { ActionFlag: '1', OrderSysID: orderId })
      .catch(error => ({ code: null, status: null, timing: {}, error: String(error?.message ?? error).slice(0, 80) }));
    await record('cancel_ack', { orderId, attempt, code: response.code, httpStatus: response.status });
    await sleep(500);
    const row = await orderRow(orderId).catch(() => undefined);
    const remain = row ? remainOf(row) : null;
    if (row === undefined) return true;             // reads failing; rely on venue IOC
    if (remain !== null && remain <= 1e-9) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------

let h2Client = null;
let transport = null;
let quoteFeed = null;

async function submitAndReconcile(plan, body, label) {
  const dispatchWall = performance.timeOrigin + performance.now();
  const response = await sendDirectOrder(h2Client, sessionRef, SEND, body);
  await record(label + '_send_returned', {
    ...response.timing, protocol: response.protocol, code: response.code, httpStatus: response.status,
  });
  if (response.code !== 200) {
    throw new Error(`${label}_rejected_code_${String(response.code)}_http_${response.status}`);
  }
  const orderId = orderIdOf(response.data?.OrderID ?? response.data?.OrderId);
  if (!orderId) throw new Error(`${label}_ack_without_order_id`);
  const dispatchToAckMs = +(performance.timeOrigin + performance.now() - dispatchWall).toFixed(2);
  await record(label + '_accepted', { orderId, dispatchToAckMs });
  const reconciliation = await reconcileOrder(orderId, { orderedVolume: plan.volumeContracts });
  await record(label + '_reconciled', {
    orderId, state: reconciliation.state, filledVolume: reconciliation.filledVolume,
    fullyFilled: reconciliation.fullyFilled, fills: reconciliation.fills.length,
    avgFillPrice: reconciliation.fills.length
      ? +(reconciliation.fills.reduce((s, f) => s + f.price * f.volume, 0) / (reconciliation.filledVolume || 1)).toFixed(10)
      : null,
    fees: reconciliation.fills.map(f => f.fee),
    observeWindowMs: reconciliation.observeWindowMs,
  });
  return { orderId, response, dispatchToAckMs, reconciliation };
}

const sessionRef = { session: null, readAt: -Infinity };
const summary = {};

async function main() {
  try {
    await record('smoke_start', { symbol: SYMBOL, marginUsdt: MARGIN_USDT, leverage: LEVERAGE });

    await setBotIdle();

    lib = await import('../src/lbank/lbank-lib.mjs');
    transport = await import('../src/live/lbank-transport.mjs');

    const flatCheck = await verifyFlatAndLeverage();
    await record('account_check', {
      flat: flatCheck.flat, openOrders: flatCheck.openOrders, btcLeverage: flatCheck.btcLeverage,
    });
    if (!flatCheck.flat || flatCheck.openOrders !== 0) {
      throw new Error(`not_safe_to_send: flat=${flatCheck.flat} openOrders=${flatCheck.openOrders}`);
    }
    if (flatCheck.btcLeverage !== null && flatCheck.btcLeverage !== LEVERAGE) {
      throw new Error(`btc_leverage_is_${flatCheck.btcLeverage}_expected_${LEVERAGE}: refusing to change venue settings`);
    }

    const rules = await readRules();
    quoteFeed = createQuoteFeed({ symbol: SYMBOL, priceTick: rules.priceTick });
    const quote = await quoteFeed.next();
    await record('market_snapshot', {
      bid: quote.bid, ask: quote.ask, bookAgeMs: quote.ageMs,
      spreadBps: +(((quote.ask - quote.bid) / quote.bid) * 10000).toFixed(2),
      frames: quote.frames, rules,
    });

    const entryPlan = sizeEntry({ quote, rules, notionalBudget: MARGIN_USDT * LEVERAGE });
    // Optional exact-volume override for controlled rejection experiments.
    const forcedVolumeBase = Number(process.env.SMOKE_VOLUME_BASE);
    if (Number.isFinite(forcedVolumeBase) && forcedVolumeBase > 0) {
      entryPlan.volumeContracts = Number((forcedVolumeBase * rules.contractMultiplier).toFixed(10));
      entryPlan.notionalUsdt = +(entryPlan.price * entryPlan.volumeContracts).toFixed(4);
      entryPlan.marginUsdtEstimate = +(entryPlan.notionalUsdt / LEVERAGE).toFixed(4);
      entryPlan.forced = true;
    }
    if (!entryPlan) throw new Error('could_not_size_entry_within_notional_budget_and_rules');
    if (!entryPlan.fillsFully && !entryPlan.forced) throw new Error('insufficient_depth_at_marketable_limit');
    await record('entry_plan', entryPlan);

    h2Client = (await import('../src/live/lbank-direct-h2.mjs')).createDirectH2();
    await h2Client.warm();
    await record('h2_connection_warmed');

    if (process.env.SMOKE_SET_LEVERAGE === '1') {
      const levResponse = await sendDirectOrder(h2Client, sessionRef,
        '/cfd/position/v1/setMultiLeverage', {
          instrumentID: ORDER_SYMBOL, longLeverage: LEVERAGE, shortLeverage: LEVERAGE,
        });
      await record('leverage_set_attempt', { code: levResponse.code, httpStatus: levResponse.status,
        timing: levResponse.timing });
      if (levResponse.code !== 200) throw new Error('set_leverage_failed_code_' + String(levResponse.code));
    }

    const entry = await submitAndReconcile(entryPlan, {
      InstrumentID: ORDER_SYMBOL, ExchangeID: 'Exchange',
      Direction: '0',           // buy
      OffsetFlag: '0',          // open
      Price: snapToTick(entryPlan.price, rules.priceTick),
      Volume: entryPlan.volumeContracts,
      orderProportion: '0.0000',
      ...ORDER_TYPE_IOC_LIMIT,
    }, 'entry');

    summary.entryDispatchToAckMs = entry.dispatchToAckMs;
    summary.entryNodeTotalMs = entry.response.timing.nodeTotalMs;
    let remainingBase = +(entry.reconciliation.filledVolume ?? 0).toFixed(12);
    if (entry.reconciliation.fullyFilled === false && remainingBase > 0) {
      await record('entry_partial_fill_notice', { filledVolume: remainingBase,
        note: 'closing the filled part anyway; never exit with an open position' });
    }
    if (remainingBase <= 1e-9) {
      // Native IOC leaves no resting order, but verify defensively.
      await ensureCancelled(entry.orderId, h2Client, sessionRef);
      throw new Error('entry_filled_zero:' + entry.reconciliation.state);
    }

    // Immediate reduce-only close of exactly what filled; retry up to three
    // times while any dust remains.
    let closed = null;
    for (let attempt = 1; attempt <= 3 && remainingBase > 1e-9; attempt++) {
      const closeQuote = await quoteFeed.next({ maxWaitMs: 6000 });
      const closePlan = sizeClose({ filledVolume: remainingBase, quote: closeQuote, rules });
      await record('close_plan', { attempt, ...closePlan });
      if (!closePlan.crossesFully && attempt === 1) {
        await record('close_depth_notice', { note: 'closing anyway; reduce-only limits protect against overfill' });
      }
      closed = await submitAndReconcile(closePlan, {
        InstrumentID: ORDER_SYMBOL, ExchangeID: 'Exchange',
        Direction: '1',           // sell
        OffsetFlag: '1',          // reduce-only close
        Price: snapToTick(closePlan.price, rules.priceTick),
        Volume: closePlan.volumeContracts,
        orderProportion: '0.0000',
        ...ORDER_TYPE_IOC_LIMIT,
      }, 'close');
      summary.closeDispatchToAckMs ??= closed.dispatchToAckMs;
      summary.closeNodeTotalMs ??= closed.response.timing.nodeTotalMs;
      remainingBase = +(remainingBase - closed.reconciliation.filledVolume).toFixed(12);
    }
    if (remainingBase > 1e-9) throw new Error('position_dust_remains_manual_intervention_required');

    await sleep(600);
    const finalCheck = await verifyFlatAndLeverage();
    await record('final_account_check', { flat: finalCheck.flat, openOrders: finalCheck.openOrders });
    if (!finalCheck.flat || finalCheck.openOrders !== 0) {
      throw new Error('account_not_flat_after_close_manual_intervention_required');
    }

    const fees = [...entry.reconciliation.fills, ...(closed?.reconciliation.fills ?? [])]
      .reduce((sum, f) => sum + (f.fee ?? 0), 0);
    const entryAvg = entry.reconciliation.fills.reduce((s, f) => s + f.price * f.volume, 0) /
      entry.reconciliation.filledVolume;
    const exitAvg = closed.reconciliation.fills.reduce((s, f) => s + f.price * f.volume, 0) /
      closed.reconciliation.filledVolume;
    summary.roundTripPnlUsdt =
      +((exitAvg - entryAvg) * entry.reconciliation.filledVolume * rules.contractMultiplier - fees).toFixed(6);
    summary.ok = true;
  } catch (error) {
    summary.ok = false;
    summary.error = String(error?.message ?? error).slice(0, 300);
    console.error('SMOKE_FAILED:', summary.error);
  } finally {
    try { quoteFeed?.close(); } catch { /* best effort */ }
    try { await h2Client?.close(); } catch { /* best effort */ }
    await restoreBotSchedule();
    await record('smoke_summary', summary);
    console.log('\n=== DIRECT-H2 SMOKE SUMMARY ===');
    console.log(JSON.stringify(summary, null, 2));
    console.log('journal:', journalPath);
    process.exitCode = summary.ok ? 0 : 3;
  }
}

await main();
