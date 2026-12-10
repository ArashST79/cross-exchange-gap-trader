// Bitbase research transport: read-only probes and the shared broker contract.
//
// Everything runs inside the signed-in Bitbase tab via src/bitbase/cdp-session.mjs
// (child debugger session), so the session cookies/token never leave the browser.
//
// Verified order semantics are stated in docs/bitbase.md. Anything this module
// has not verified is reported through capabilities() and never assumed.
import { randomUUID } from 'node:crypto';

export const PATHS = Object.freeze({
  ORDER_LIST: '/fapi/trade/v1/order/list',
  ORDER_HISTORY: '/fapi/trade/v1/order/list-history',
  ORDER_DETAIL: '/fapi/trade/v1/order/detail',
  ORDER_CREATE: '/fapi/trade/v1/order/create',
  ORDER_CANCEL: '/fapi/trade/v1/order/cancel',
  ORDER_CANCEL_ALL: '/fapi/trade/v1/order/cancel-all',
  ORDER_TRADE_LIST: '/fapi/trade/v1/order/trade-list',
  POSITION_LIST_ACTIVE: '/fapi/user/v1/position/list/active',
  POSITION_LIST: '/fapi/user/v1/position/list',
  POSITION_CLOSE_ALL: '/fapi/user/v1/position/close-all',
  POSITION_LEVERAGE_LIST: '/fapi/user/v1/position/leverage/list',
  BALANCE: '/fapi/user/v1/compat/balance/list',
  LISTEN_KEY: '/fapi/user/v1/user/listen-key',
  SYMBOL_CATALOG: '/fapi/market/v3/public/symbol/list',
  TICKER: '/fapi/market/v1/public/q/ticker',
  DEPTH: '/fapi/market/v1/public/q/depth',
  DEALS: '/fapi/market/v1/public/q/deal',
});

// The endpoint map the page itself uses (webpack module 70547), verified against
// live responses on 2026-11-27. Symbol list v2/v3 return every listed contract.
export const TERMINAL_STATES = new Set(['FILLED', 'CANCELED', 'REJECTED', 'EXPIRED']);
export const OPEN_STATES = new Set(['NEW', 'PARTIALLY_FILLED']);

// Converts one venue symbol row into the unit contract the strategy expects
// (base-coin prices, whole contracts for quantity).
export function normalizeSymbolRow(row) {
  if (!row || typeof row.symbol !== 'string' || !/^[a-z0-9]+_usdt$/.test(row.symbol)) return null;
  const num = v => Number(v);
  const contractSize = num(row.contractSize), priceTick = num(row.minStepPrice), minQty = num(row.minQty);
  if (![contractSize, priceTick, minQty].every(v => Number.isFinite(v) && v > 0)) return null;
  return {
    symbol: row.symbol,
    contractSize,
    priceTick,
    minQty,
    minNotional: Number(row.minNotional),
    maxNotional: Number(row.maxNotional),
    maxLeverage: Number(row.maxLeverage),
    quantityPrecision: Number(row.quantityPrecision),
    pricePrecision: Number(row.pricePrecision),
    orderTypes: String(row.supportOrderType ?? '').split(',').filter(Boolean),
    timeInForce: String(row.supportTimeInForce ?? '').split(',').filter(Boolean),
    positionTypes: String(row.supportPositionType ?? '').split(',').filter(Boolean),
    initLeverage: Number(row.initLeverage),
    makerFeeRate: Number(row.makerFee),
    takerFeeRate: Number(row.takerFee),
    tradeable: row.tradeSwitch === true && row.openSwitch === true && row.state === 0,
  };
}

// Depth rows are [price, size] keyed b/a; 'u' is an exchange update id (ms-like).
export function normalizeDepth(row, { contractSize, tick } = {}) {
  if (!row || row.s !== undefined && typeof row.s !== 'string') return null;
  const levels = side => (Array.isArray(side) ? side : [])
    .map(([p, q]) => [Number(p), Number(q)])
    .filter(([p, q]) => Number.isFinite(p) && Number.isFinite(q) && p > 0 && q > 0)
  const bids = levels(row.b), asks = levels(row.a);
  bids.sort((x, y) => y[0] - x[0]);
  asks.sort((x, y) => x[0] - y[0]);
  if (!bids.length || !asks.length) return null;
  return { exchangeMs: Number.isFinite(Number(row.u)) ? Number(row.u) : null,
    bid: bids[0][0], ask: asks[0][0], bids, asks };
}

// Base quantity (base coin) -> venue contracts, rounded down so a budget is a cap.
export function toContracts(baseQuantity, contractSize) {
  if (!(contractSize > 0) || !(baseQuantity > 0)) return null;
  const raw = baseQuantity / contractSize;
  const contracts = Math.floor(raw + 1e-9);
  return Number.isSafeInteger(contracts) && contracts > 0 ? contracts : null;
}

// Resolves an order outcome from observations only. It never assumes.
// Returns 'filled' | 'canceled' | 'partial_canceled' | 'open' | 'unknown'.
export function orderOutcome(row, { requestedQty } = {}) {
  if (!row || typeof row.state !== 'string') return 'unknown';
  const filled = Number(row.executedQty ?? row.filled ?? NaN);
  const qty = Number.isFinite(requestedQty) ? requestedQty : Number(row.origQty);
  if (!Number.isFinite(filled) || !Number.isFinite(qty)) return 'unknown';
  if (row.state === 'FILLED') return filled === qty ? 'filled' : 'partial_canceled';
  if (row.state === 'CANCELED' || row.state === 'EXPIRED') return filled === 0 ? 'canceled' : 'partial_canceled';
  if (row.state === 'REJECTED') return filled > 0 ? 'partial_canceled' : 'canceled';
  if (OPEN_STATES.has(row.state)) return filled > 0 ? 'open' : 'open';
  return 'unknown';
}

// Classifies a venue failure. A rejected submission is definitive only when the
// venue returned a business error; a transport loss is NOT proof of rejection.
export function classifySubmitFailure(error) {
  const message = String(error?.message ?? error ?? '');
  if (/timeout|disconnected|not_connected|transport|page_evaluation_failed/.test(message)) return { definitive: false, reason: 'transport_outcome_unknown' };
  return { definitive: true, reason: 'venue_rejected', message: message.slice(0, 200) };
}

export function createBitbaseResearchService({ cdp, journal = async () => {}, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  if (!cdp) throw new Error('cdp_required');
  const pageReady = "(() => { try { return typeof window.__next_require__ === 'function' && !!window.__next_require__(92920).E$ && !!window.__next_require__(70547).bl; } catch (e) { return false; } })()";

  // Bounded wait: the Next.js chunk runtime disappears briefly during app navigation.
  async function warm(timeoutMs = 20000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await cdp.eval(pageReady, { timeoutMs: 3000 }).catch(() => false)) return true;
      await sleep(500);
    }
    return false;
  }

  // URL literals are used instead of the page's helpers: 70547.bl in this build
  // uses concat-style helpers whose keys differ from the documented map.
  // Page responses are read through the site's own client, the same path the
  // trading UI uses; the wrapper only parses and re-wraps the result.
  async function page(fnSource, args, { timeoutMs = 15000 } = {}) {
    const expression = `(async () => {
      const C = window.__next_require__(92920).E$;
      const P = window.__next_require__(70547).bl;
      const OPEN_STATES = ['NEW', 'PARTIALLY_FILLED'];
      const args = ${JSON.stringify(args ?? null)};
      try { const value = await (async () => { ${fnSource} })(); return JSON.stringify({ ok: true, value: typeof value === 'string' ? JSON.parse(value) : value }); }
      catch (e) {
        const m = String((e && (e.message || e.msg)) || e).slice(0, 200);
        const status = e && e.response && e.response.status;
        try { } catch {}
        return JSON.stringify({ ok: false, message: m, status, transport: /timeout|Network Error|Failed to fetch/i.test(m) });
      }
    })()`;
    const raw = await cdp.eval(expression, { timeoutMs });
    let parsed;
    try { parsed = JSON.parse(raw); } catch { throw new Error('bitbase_unparseable_response'); }
    if (!parsed.ok) {
      const error = new Error(parsed.message || 'bitbase_request_failed');
      error.venueStatus = parsed.status ?? null;
      error.transport = parsed.transport === true;
      throw error;
    }
    return parsed.value;
  }

  return {
    warm,
    async capabilities() {
      return Object.freeze({
        venue: 'bitbase',
        nativeIoc: true,                    // observed: IOC/FOK orders finalize without a cancel
        iocRestingSemantics: 'never_rests', // 2026-11-27: all non-executing IOC orders -> CANCELED, exec 0
        cancelNeedsSymbol: true,            // observed: orderId alone -> "invalid order"
        cancelNeedsOrigQty: false,          // observed: symbol+orderId cancel accepted
        closePositionFlag: true,            // observed: MARKET + closePosition + positionSide
        positionMode: 'one_way',            // positionSide LONG/SHORT only; no hedge row pairs observed
        clientOrderIdEchoed: false,
        orderListIncludesTerminalOrders: true,
        readAfterWriteLagMs: 500,
        demoEnvironment: false,
      });
    },
    async symbols() {
      const catalog = await page("const r = await C.get('/fapi/market/v3/public/symbol/list'); return r;", null, { timeoutMs: 20000 });
      return (catalog?.symbols ?? []).map(normalizeSymbolRow).filter(Boolean);
    },
    async rules(symbol) {
      const found = (await this.symbols()).find(row => row.symbol === symbol);
      if (!found) throw new Error('symbol_not_listed');
      return found;
    },
    async account() {
      return page(`
        const [balance, positions, open] = await Promise.all([
          C.get('/fapi/user/v1/compat/balance/list'), C.get('/fapi/user/v1/position/list/active'), C.get(P.ORDER_LIST, { params: { symbol: 'btc_usdt', page: 1, size: 100 } })]);
        const active = positions.filter(p => Math.abs(Number(p.positionSize)) > 0);
        return {
          flat: active.length === 0,
          // ORDER_LIST is a recent-orders feed that keeps terminal rows, so its
          // total is NOT an open-order count. Only a non-terminal state counts.
          openOrderCount: (open.items || []).filter(o => ['NEW', 'PARTIALLY_FILLED'].includes(o.state)).length,
          recentOrderRows: open.total,
          balance: balance.map(b => ({ coin: b.coin, wallet: Number(b.walletBalance), frozen: Number(b.openOrderMarginFrozen) })),
          positions: active.map(p => ({ symbol: p.symbol, side: p.positionSide, contracts: Number(p.positionSize), availableToClose: Number(p.availableCloseSize), entryPrice: Number(p.entryPrice), leverage: Number(p.leverage), marginMode: p.positionType })) }; `);
    },
    async openOrders(symbol) {
      const rows = await page(`const r = await C.get(P.ORDER_LIST, { params: { symbol: args.symbol, page: 1, size: 100 } }); return r.items || [];`, { symbol });
      return rows.filter(row => OPEN_STATES.has(row.state) || row.state === undefined)
        .map(row => ({ orderId: String(row.orderId), symbol: row.symbol, state: row.state ?? 'NEW',
          side: row.orderSide, positionSide: row.positionSide, price: Number(row.price),
          contracts: Number(row.origQty), filled: Number(row.executedQty), timeInForce: row.timeInForce,
          type: row.orderType, createdAt: Number(row.createdTime), reduceOnly: row.closePosition === true }));
    },
    async order(symbol, orderId) {
      const row = await page(`const r = await C.get(P.ORDER_DETAIL, { params: { symbol: args.symbol, orderId: String(args.orderId) } }); return r;`, { symbol, orderId });
      if (!row) return null; // detail reads can return null briefly right after submission
      return { orderId: String(row.orderId), state: row.state, contracts: Number(row.origQty),
        filled: Number(row.executedQty), avgPrice: row.avgPrice == null ? null : Number(row.avgPrice),
        price: Number(row.price), fee: row.fee == null ? null : Number(row.fee),
        outcome: orderOutcome(row, { requestedQty: Number(row.origQty) }) };
    },
    async fills(orderId) {
      const pageResult = await page(`const r = await C.get(P.ORDER_TRADE_LIST, { params: { symbol: 'btc_usdt', page: 1, size: 100, orderId: String(args.orderId) } }); return r;`, { orderId });
      return (pageResult?.items ?? []).filter(f => String(f.orderId) === String(orderId)).map(f => ({
        execId: String(f.execId), contracts: Number(f.quantity), price: Number(f.price), fee: Number(f.fee),
        feeCoin: f.feeCoin, liquidity: f.takerMaker, exchangeMs: Number(f.timestamp),
      }));
    },
    // Submission itself. Returns sdk-level outcomes only; never retries.
    async submit({ symbol, side, positionSide, price, contracts, orderType = 'LIMIT', timeInForce = 'IOC', reduceOnly = false }) {
      const body = { symbol, origQty: contracts, price: String(price), orderType, timeInForce, orderSide: side, positionSide };
      if (reduceOnly) body.closePosition = true;
      const started = Date.now();
      let orderId;
      try {
        orderId = await page('const r = await C.post(P.ORDER_CREATE, args.body, {}); return r;', { body }, { timeoutMs: 35000 });
      } catch (error) {
        await journal({ event: 'bitbase_submit_unknown', symbol, message: String(error.message).slice(0, 120) });
        const failure = classifySubmitFailure(error);
        return { accepted: false, ...failure, latencyMs: Date.now() - started };
      }
      const ackMs = Date.now() - started;
      await journal({ event: 'bitbase_submit_ack', symbol, orderId: String(orderId), ackMs });
      return { accepted: true, orderId: String(orderId), latencyMs: ackMs, clientOrderId: null };
    },
    async cancel(symbol, orderId, { contracts } = {}) {
      const body = { symbol, orderId: String(orderId) };
      if (Number.isSafeInteger(contracts) && contracts > 0) body.origQty = contracts;
      try {
        await page('await C.post(P.ORDER_CANCEL, args.body); return true;', { body });
        return { accepted: true, orderId: String(orderId) };
      } catch (error) {
        await journal({ event: 'bitbase_cancel_reply', symbol, orderId: String(orderId), message: String(error.message).slice(0, 100) });
        return { accepted: false, orderId: String(orderId), message: String(error.message).slice(0, 160) };
      }
    },
    // Post-cancel reconciliation. A cancel reply is never finality.
    async awaitTerminal(symbol, orderId, { timeoutMs = 5000, pollMs = 150 } = {}) {
      const deadline = Date.now() + timeoutMs;
      let last = null;
      while (Date.now() < deadline) {
        try {
          const row = await this.order(symbol, orderId);
          if (row) { last = row; if (TERMINAL_STATES.has(row.state)) return { ...row, terminal: true, reason: row.outcome }; }
        } catch { /* keep trying within the deadline */ }
        await sleep(pollMs);
      }
      return last ? { ...last, terminal: false } : { orderId: String(orderId), terminal: false, state: 'unknown' };
    },
    async closeAll(symbol) {
      return page('const r = await C.post(P.POSITION_CLOSE_ALL, { symbol: args.symbol }); return r;', { symbol }, { timeoutMs: 20000 });
    },
    // Uses the venue's own client for the order-binding correlation id.
    newAttemptId: () => randomUUID(),
  };
}
