// Account-authorized LBank SwapU futures adapter.
//
// Transport is injected. Production passes live/lbank-transport.mjs; tests pass
// fixtures. Request field names, serialization, Direction/OffsetFlag values and
// the page-signed POST path are preserved from the supplied micro-handoff.
//
// Verified versus unverified venue semantics are reported by probe() and are
// never silently assumed. Mutation methods refuse without an authorization
// object from live/authorization.mjs.
import { randomUUID } from 'node:crypto';
import { GateError } from './authorization.mjs';
import { clock } from '../strategy.mjs';
import { classifyVenueResponse, sanitizeVenueMessage } from './venue-restrictions.mjs';

const EPS = 1e-12;
const num = value => Number.isFinite(Number(value)) ? Number(value) : null;
const quantityNumber = value =>
  (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')) ? num(value) : null;
const positive = value => Number.isFinite(value) && value > 0;
const list = data => Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : null;
// Production transport includes HTTP status. Older injected fixtures may omit
// it, but an explicit HTTP refusal must never establish a successful read.
const successful = response => response?.code === 200 &&
  (response.status == null || response.status === 200);

const RULES = symbol => '/cfd/instrment/v1/tradeRuleDetail?productGroup=SwapU&instrument=' + encodeURIComponent(symbol.toLowerCase());
const POSITIONS = '/cfd/query/v1.0/Position?ProductGroup=SwapU';
const ORDERS = '/cfd/query/v1.0/Order';
const TRADES = (page, size) => '/cfd/query/v1.0/Trade?pageNo=' + page + '&pageSize=' + size;
const TRADE_PAGE_SIZE = 100;
const TRADE_MAX_PAGES = 10;
const SEND = '/cfd/cff/v1/SendOrderInsert';
const SCHEDULED_ORDER_TYPES = new Map([
  ['market', { OrderPriceType: '4', OrderType: '1', timeInForce: 'market_fak' }],
  ['ioc', { OrderPriceType: '0', OrderType: '1', timeInForce: 'IOC' }],
]);
const ACTION = '/cfd/action/v1.0/SendOrderAction';

function positionRows(row) {
  const raw = row?.Position ?? row?.Volume ?? row?.position;
  return quantityNumber(raw);
}

function rowSide(row) {
  // Observed on this account: PosiDirection "0" = long, "1" = short.
  const posi = String(row?.PosiDirection ?? '').trim();
  if (posi === '0') return 'buy';
  if (posi === '1') return 'sell';
  const raw = row?.Direction ?? row?.PositionSide ?? row?.Side ?? row?.positionSide;
  const text = String(raw ?? '').toLowerCase();
  if (raw === 0 || raw === '0' || text === 'long' || text === 'buy') return 'buy';
  if (raw === 1 || raw === '1' || text === 'short' || text === 'sell') return 'sell';
  const value = positionRows(row);
  // LBank position rows observed in the supervised round-trip exposed a signed
  // Position and a PosiDirection field whose encoding is not yet verified.
  // Fall back to the sign only; a positive position was observed for a long.
  if (value !== null && value > 0) return 'buy';
  if (value !== null && value < 0) return 'sell';
  return null;
}

function rowLeverage(row) {
  return num(row?.Leverage ?? row?.LeverageMultiple ?? row?.lever ?? row?.leverage);
}

function rowMarginMode(row) {
  const raw = row?.MarginMode ?? row?.MarginType ?? row?.marginMode;
  const text = String(raw ?? '').toLowerCase();
  if (text === 'isolated' || raw === 1 && row?.IsIsolated !== undefined) return 'isolated';
  if (text === 'cross' || text === 'crossed') return 'cross';
  if (row?.IsIsolated !== undefined) {
    const flag = Number(row.IsIsolated);
    if (flag === 1) return 'isolated';
    if (flag === 0) return 'cross';
  }
  return null;
}

function orderIdOf(row) {
  const raw = row?.OrderSysID ?? row?.OrderSysId ?? row?.OrderID ?? row?.orderSysID;
  return raw === undefined || raw === null ? null : String(raw);
}

function orderRemain(row) {
  const remain = quantityNumber(row?.VolumeRemain ?? row?.RemainVolume ?? row?.remainVolume);
  if (remain !== null && remain >= 0) return remain;
  const volume = quantityNumber(row?.Volume);
  const filled = quantityNumber(row?.FilledVolume ?? row?.Filled ?? row?.TradeVolume);
  if (volume !== null && volume >= 0 && filled !== null && filled >= 0 && filled <= volume + EPS) {
    return Math.max(0, volume - filled);
  }
  return null; // unknown, counted as open
}

function orderFilled(row) {
  const filled = quantityNumber(row?.FilledVolume ?? row?.Filled ?? row?.TradeVolume);
  if (filled !== null && filled >= 0) return filled;
  const volume = quantityNumber(row?.Volume);
  const remain = orderRemain(row);
  if (volume !== null && remain !== null) return Math.max(0, volume - remain);
  return null;
}

function orderFillPrice(row) {
  return num(row?.AvgPrice ?? row?.AveragePrice ?? row?.TradePrice ?? row?.FillPrice);
}

function orderStatusOf(row) {
  const raw = row?.OrderStatus ?? row?.OrderState ?? row?.Status ?? row?.OrderStatusName ?? row?.orderStatus;
  return raw === undefined || raw === null ? null : String(raw).trim().toLowerCase();
}

// Only explicit textual terminal states are trusted. Numeric status codes are not guessed.
function statusKind(row) {
  const status = orderStatusOf(row);
  if (!status) return null;
  if (/cancel|cancelled|expired|revoked/.test(status)) return 'canceled';
  if (/reject|invalid|error/.test(status)) return 'rejected';
  if (/filled|done|complete/.test(status)) return 'filled';
  if (/partial/.test(status)) return 'partial';
  return 'other';
}

export class LbankFuturesBroker {
  constructor({ transport, journal, authorization = null, volumeMultiple = null,
    now = clock, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
    pollMs = 250, reconcileTimeoutMs = 5000, cancelTimeoutMs = 3000,
    entryFillGraceMs = 0, flatConfirmMs = 400, closeFillGraceMs = 350, capabilities = null,
    ruleTtlMs = 300000, venueSymbols = new Map(), entryGuard = null,
    beforeEntrySend = null } = {}) {
    if (!transport || typeof transport.request !== 'function') throw new Error('transport_required');
    if (!journal || typeof journal !== 'function') throw new Error('journal_required');
    if (beforeEntrySend !== null && typeof beforeEntrySend !== 'function') throw new Error('invalid_before_entry_send');
    this.transport = transport;
    this.journal = journal;
    this.authorization = authorization;
    this.volumeMultiple = volumeMultiple;
    this.venueSymbols = venueSymbols;
    this.entryGuard = entryGuard;
    this.beforeEntrySend = beforeEntrySend;
    this.now = now;
    this.sleep = sleep;
    this.pollMs = pollMs;
    this.reconcileTimeoutMs = reconcileTimeoutMs;
    this.cancelTimeoutMs = cancelTimeoutMs;
    this.entryFillGraceMs = entryFillGraceMs;
    // A close that is canceled the instant it rests cannot fill on a moving book.
    this.closeFillGraceMs = closeFillGraceMs;
    this.flatConfirmMs = flatConfirmMs;
    this.entryGraceApplied = new Set();
    this.ruleTtlMs = ruleTtlMs;
    this.capabilities = capabilities ?? {
      timeInForceVerified: false,
      fillLookupVerified: false,
      reduceOnlyVerified: false,
      clientOrderIdSupported: false,
      leverageFieldVerified: false,
      positionSideVerified: false,
      nativeIoc: false,
    };
    this.rulesCache = new Map();
    this.seen = new Map();
    this.cancelAttempted = new Set();
    this.partialReported = new Map();
    this.mutationRevision = 0;
    this.ruleReads = new Map();
    this.fillReads = new Map();
    this.fillLedger = new Map();
  }

  get timeInForce() {
    return this.capabilities.nativeIoc === true ? 'IOC' : 'emulated_by_cancel';
  }

  #approved() {
    if (!this.authorization?.approved) throw new GateError('authorization_not_approved');
    return this.authorization;
  }

  cachedRules(symbol) {
    const cached = this.rulesCache.get(symbol);
    return cached && this.now().wallMs - cached.at < this.ruleTtlMs ? cached.rules : null;
  }

  async rules(symbol, { refresh = false } = {}) {
    const cached = refresh ? null : this.cachedRules(symbol);
    if (cached) return cached;
    const revision = this.mutationRevision;
    const key = `${revision}:${symbol}`;
    if (this.ruleReads.has(key)) return this.ruleReads.get(key);
    const work = this.#readRules(symbol, revision);
    this.ruleReads.set(key, work);
    try { return await work; }
    finally { if (this.ruleReads.get(key) === work) this.ruleReads.delete(key); }
  }

  async #readRules(symbol, revision) {
    const response = await this.transport.request({ path: RULES(this.venueSymbols.get(symbol) ?? symbol), method: 'GET', priority: 'background' });
    const data = successful(response) ? response.data : null;
    if (!data || typeof data !== 'object') throw new Error('rules_unavailable');
    const priceTick = num(data.priceTick);
    const volumeTick = num(data.volumeTick);
    const minVolume = num(data.minOrderVolume);
    const multiple = num(data.volumeMultiple ?? data.contractMultiplier) ?? num(this.volumeMultiple);
    if (![priceTick, volumeTick, minVolume, multiple].every(positive)) throw new Error('invalid_instrument_rules');
    if (volumeTick < minVolume - EPS) throw new Error('invalid_instrument_rules');
    const rules = { priceTick, volumeTick, minVolume, contractMultiplier: multiple,
      maxVolume: num(data.maxOrderVolume), riskLimit: num(data.availAmtRiskLimit),
      minNotional: num(data.minOrderCost) };
    // A rule read begun before a mutation must not overwrite newer readiness.
    if (revision === this.mutationRevision) this.rulesCache.set(symbol, { at: this.now().wallMs, rules });
    return rules;
  }

  async positions({ gapMs = null } = {}) {
    const response = await this.transport.request({ path: POSITIONS, method: 'GET', gapMs, priority: 'critical' });
    const rows = successful(response) ? list(response.data) : null;
    if (!rows) {
      const error = new Error('positions_unavailable');
      error.venueCode = response?.code ?? null;
      error.httpStatus = response?.status ?? null;
      throw error;
    }
    return rows;
  }

  // Order-linked fills from venue trade history. This is the only authoritative
  // source of execution quantity and price; the order row aggregates and the
  // position query cannot supply a fill price.
  // Fills are deduplicated by trade ID and paginated to the end of history. A
  // single 100-row page would silently lose an order's fills during busy periods,
  // and duplicate rows would inflate both quantity and fees.
  async fillsForOrder(orderId, { symbol = null, maxPages = TRADE_MAX_PAGES } = {}) {
    if (typeof orderId !== 'string' || orderId.length === 0) return { fills: [], complete: false };
    const key = JSON.stringify([this.mutationRevision, orderId, symbol, maxPages]);
    if (this.fillReads.has(key)) return this.fillReads.get(key);
    const work = this.#readFills(orderId, { symbol, maxPages });
    this.fillReads.set(key, work);
    try { return await work; }
    finally { if (this.fillReads.get(key) === work) this.fillReads.delete(key); }
  }

  async #readFills(orderId, { symbol, maxPages }) {
    const ledgerKey = JSON.stringify([orderId, symbol]);
    let byTradeId = this.fillLedger.get(ledgerKey);
    if (!byTradeId) {
      byTradeId = new Map();
      this.fillLedger.set(ledgerKey, byTradeId);
      // The journal is the durable history; keep the in-memory lookup bounded.
      if (this.fillLedger.size > 2000) this.fillLedger.delete(this.fillLedger.keys().next().value);
    }
    let complete = false;
    for (let page = 1; page <= maxPages; page++) {
      let response = null;
      try { response = await this.transport.request({ path: TRADES(page, TRADE_PAGE_SIZE), method: 'GET', priority: 'critical' }); }
      catch { return { fills: [...byTradeId.values()], complete: false, reason: 'trade_history_unavailable' }; }
      const rows = successful(response) ? list(response.data) : null;
      if (!rows) return { fills: [...byTradeId.values()], complete: false, reason: 'trade_history_unavailable' };
      for (const row of rows) {
        if (String(row?.OrderSysID ?? '') !== orderId) continue;
        if (symbol && String(row?.InstrumentID ?? '').toUpperCase() !== String(this.venueSymbols.get(symbol) ?? symbol).toUpperCase()) continue;
        const tradeId = String(row?.TradeID ?? row?.BusinessNo ?? '');
        if (tradeId.length === 0) continue;
        const quantity = num(row?.Volume);
        const price = num(row?.Price);
        if (!positive(quantity) || !positive(price)) continue;
        byTradeId.set(tradeId, { id: tradeId, price, quantity,
          fee: num(row?.Fee) ?? null,
          exchangeExecutionMs: Number.isFinite(Number(row?.TradeTime)) ? Number(row.TradeTime) * 1000 : null,
          source: 'venue_trade_history', aggregate: false });
      }
      if (rows.length < TRADE_PAGE_SIZE) { complete = true; break; }
    }
    return { fills: [...byTradeId.values()], complete };
  }

  async openOrders({ gapMs = null } = {}) {
    const response = await this.transport.request({ path: ORDERS, method: 'GET', gapMs, priority: 'critical' });
    const rows = successful(response) ? list(response.data) : null;
    if (!rows) {
      const error = new Error('orders_unavailable');
      error.venueCode = response?.code ?? null;
      error.httpStatus = response?.status ?? null;
      throw error;
    }
    return rows.map(row => ({
      orderId: orderIdOf(row), instrument: row?.InstrumentID ?? row?.InstrumentId ?? null,
      side: rowSide(row), reduceOnlyFlag: row?.OffsetFlag === '1' || row?.OffsetFlag === 1,
      volume: quantityNumber(row?.Volume), remaining: orderRemain(row), filled: orderFilled(row),
      fillPrice: orderFillPrice(row), raw: row,
    })); // Keep rows without an ID: they still count as open exposure.
  }

  async account(symbol) {
    // Both facts are required. The shared transport scheduler accounts for both
    // requests; concurrency does not bypass the configured query budget.
    const [positions, orders] = await Promise.all([
      this.positions(), this.openOrders(),
    ]);
    if (positions.some(row => positionRows(row) === null)) {
      throw new Error('position_quantity_unverified');
    }
    const active = positions.filter(row => {
      const quantity = positionRows(row);
      return quantity !== null && Math.abs(quantity) > EPS;
    });
    // Read leverage/margin fields from any row for the instrument, including a flat row.
    const row = positions.find(item => String(item?.InstrumentID ?? item?.InstrumentId ?? '').toUpperCase() === (this.venueSymbols.get(symbol) ?? symbol).toUpperCase()) ?? null;
    const quantity = row ? positionRows(row) ?? 0 : 0;
    const side = row ? rowSide(row) : null;
    const openOrderCount = orders.filter(order => order.remaining === null || order.remaining > EPS).length;
    const multiple = num(this.volumeMultiple);
    if (!positive(multiple)) throw new Error('contract_multiplier_unverified');
    return {
      flat: active.length === 0,
      openOrderCount,
      leverage: row ? rowLeverage(row) : null,
      marginMode: row ? rowMarginMode(row) : null,
      // A flat row still carries a PosiDirection; it is meaningless at zero size
      // and must not look like a one-sided position to the strategy.
      positionSide: row && Math.abs(quantity) > EPS ? side : null,
      // Venue-reported average entry price, used when trade history has not caught
      // up yet. It is authoritative venue data, not a reconstruction.
      positionOpenPrice: row ? (num(row?.OpenPrice ?? row?.AvgPrice ?? row?.OpenAvgPrice) ?? null) : null,
      // Strategy sizes in contracts; venue positions are base units.
      positionQuantity: Math.abs(quantity) / multiple,
      positionBase: Math.abs(quantity),
      accountPositionCount: active.length,
      rulesKnown: true,
    };
  }

  #assertOrderWithinLimits({ symbol, side, price, quantity, reduceOnly }) {
    const auth = this.#approved();
    const allowed = Array.isArray(auth.scope?.symbols) ? auth.scope.symbols : [auth.scope?.symbol];
    if (!allowed.includes(symbol)) throw new GateError('authorization_symbol_mismatch');
    if (!positive(price) || !positive(quantity)) throw new GateError('order_size_or_price_invalid');
    const multiple = num(this.volumeMultiple) ?? null;
    if (!positive(multiple)) throw new GateError('contract_multiplier_unverified');
    const baseQuantity = quantity * multiple;
    const notional = baseQuantity * price;
    if (!reduceOnly && baseQuantity > auth.scope.maxBaseQuantity + EPS) throw new GateError('authorization_base_quantity_exceeded');
    if (!reduceOnly && notional > auth.scope.maxOrderNotionalUsdt + EPS) throw new GateError('authorization_order_notional_exceeded');
    if (notional > auth.scope.maxTotalNotionalUsdt + EPS) throw new GateError('authorization_total_notional_exceeded');
    return { baseQuantity, notional };
  }

  async submitIoc(request) {
    const auth = this.#approved();
    if (auth.grants.submitOrders !== true) throw new GateError('authorization_submit_not_granted');
    const { clientOrderId, symbol, side, price, quantity, reduceOnly = false, orderKind } = request;
    if (!reduceOnly) {
      this.entryGuard?.assertCanOpen();
      this.beforeEntrySend?.();
    }
    if (typeof clientOrderId !== 'string' || !/^[\w-]{1,120}$/.test(clientOrderId)) throw new GateError('client_order_id_invalid');
    if (side !== 'buy' && side !== 'sell') throw new GateError('order_side_invalid');
    if (typeof reduceOnly !== 'boolean') throw new GateError('reduce_only_flag_invalid');
    this.#assertOrderWithinLimits({ symbol, side, price, quantity, reduceOnly });
    const scheduled = SCHEDULED_ORDER_TYPES.get(orderKind);
    const marketStop = orderKind === 'market' && reduceOnly && request.stopLoss === true &&
      request.phase?.startsWith('close');
    const entryIoc = orderKind === 'ioc' && request.phase === 'open' && !reduceOnly;
    if (orderKind !== undefined && (!scheduled || (!marketStop && !entryIoc && (request.random !== true || reduceOnly)))) {
      throw new GateError('scheduled_order_kind_invalid');
    }
    if (scheduled && auth.grants.cancelOrders !== true) throw new GateError('authorization_cancel_not_granted');
    const timeInForce = scheduled?.timeInForce ?? this.timeInForce;

    // Supervised multi-symbol mode removed the entry TIF gate. The adapter
    // still reports emulated_by_cancel and cancels any resting remainder.
    if (reduceOnly && auth.grants.cancelOrders !== true && this.timeInForce === 'emulated_by_cancel') {
      throw new GateError('authorization_cancel_not_granted');
    }

    const body = {
      InstrumentID: this.venueSymbols.get(symbol) ?? symbol,
      ExchangeID: 'Exchange',
      Direction: side === 'buy' ? '0' : '1',
      OffsetFlag: reduceOnly ? '1' : '0',
      OrderPriceType: scheduled?.OrderPriceType ?? '0',
      OrderType: scheduled?.OrderType ?? '0',
      ...(orderKind === 'market' ? {} : { Price: price }),
      Volume: quantity,
      orderProportion: '0.0000',
    };
    const journalStarted = this.now();
    await this.journal({ event: 'order_send_attempt', clientOrderId, phase: request.phase ?? null,
      symbol, side, reduceOnly, price, quantity, body, orderType: body.OrderType,
      orderPriceType: body.OrderPriceType, offsetFlag: body.OffsetFlag, direction: body.Direction,
      timeInForce });
    const started = this.now();
    let response;
    try {
      // Recheck after the journal await: a concurrent account read may have
      // discovered an explicit restriction while the intent was being saved.
      if (!reduceOnly) {
        this.entryGuard?.assertCanOpen();
        this.beforeEntrySend?.();
      }
      this.mutationRevision++;
      response = await this.transport.request({ path: SEND, method: 'POST', body,
        priority: reduceOnly ? 'critical' : 'normal' });
      await this.entryGuard?.observe(response, { path: SEND, method: 'POST' });
    } catch (error) {
      if (error?.entryNotSent === true) {
        error.definitive = true;
        await this.journal({ event: 'order_send_returned', clientOrderId, ok: false,
          reason: error.code ?? 'request_not_sent', entryNotSent: true,
          durationMs: this.now().monoMs - started.monoMs });
        throw error;
      }
      await this.journal({ event: 'order_send_returned', clientOrderId, ok: false,
        reason: 'transport_outcome_unknown', durationMs: this.now().monoMs - started.monoMs });
      const gateError = new GateError('order_transport_outcome_unknown');
      gateError.definitive = false;
      throw gateError;
    } finally {
      // Reads begun while the mutation was pending cannot be reused by the
      // first reconciliation after its acknowledgement (or uncertain outcome).
      this.mutationRevision++;
    }
    const returned = this.now();
    const timing = timingOf(response, started, returned);
    timing.wire.preSendJournalMs = started.monoMs - journalStarted.monoMs;
    if (Number.isFinite(request.dispatch?.monoMs)) {
      timing.wire.dispatchToTransportMs = started.monoMs - request.dispatch.monoMs;
    }
    const browserStart = response?.network?.wall_time_ms;
    const browserToSend = response?.network?.phases?.request_event_to_send_ms;
    const fetchStart = response?.timing?.fetch_started_wall_ms;
    // Renderer and network timestamps can have different wall-clock offsets.
    // Publish the split only when both timestamps fit within the measured handoff.
    if (Number.isFinite(fetchStart) && Number.isFinite(started.wallMs) &&
        Number.isFinite(browserStart) && started.wallMs <= fetchStart && fetchStart <= browserStart) {
      timing.wire.transportToFetchMs = fetchStart - started.wallMs;
      timing.wire.fetchToBrowserRequestMs = browserStart - fetchStart;
    }
    if (Number.isFinite(browserStart) && Number.isFinite(browserToSend) &&
        Number.isFinite(request.dispatch?.wallMs)) {
      const estimate = browserStart + browserToSend - request.dispatch.wallMs;
      if (estimate >= 0) timing.wire.dispatchToSendMs = estimate;
    }
    const accepted = successful(response);
    const evidence = classifyVenueResponse(response);
    const orderId = orderIdOf(response?.data) ?? orderIdOf(response?.data?.data);
    await this.journal({ event: 'order_send_returned', clientOrderId, ok: accepted && Boolean(orderId),
      code: response?.code ?? null, httpStatus: response?.status ?? null, orderId, timing,
      venueCategory: evidence.category, venueMessage: evidence.message,
      requestId: response?.requestId ?? null, retryAfterMs: response?.retryAfterMs ?? null,
      durationMs: returned.monoMs - started.monoMs });
    if (!accepted) return { accepted: false, orderId, timing, wire: timing.wire,
      timeInForce, reason: evidence.blocksEntries ? evidence.reason : 'venue_rejected',
      venueCode: response?.code ?? null, httpStatus: response?.status ?? null,
      venueMessage: evidence.message, venueCategory: evidence.category };
    if (!orderId) {
      const data = response?.data;
      const keys = data && typeof data === 'object' && !Array.isArray(data)
        ? Object.keys(data).slice(0, 40) : [];
      const nested = data?.data && typeof data.data === 'object' && !Array.isArray(data.data)
        ? Object.keys(data.data).slice(0, 40) : [];
      // Field names only; never response values or credentials.
      await this.journal({ event: 'order_ack_without_id', clientOrderId, code: response?.code ?? null,
        httpStatus: response?.status ?? null, keys, nestedKeys: nested });
      const gateError = new GateError('order_ack_without_order_id');
      gateError.definitive = false;
      throw gateError;
    }
    this.seen.set(orderId, { orderId, volume: quantity, remaining: null, filled: null,
      fillPrice: null, observedAt: returned.wallMs });
    return { accepted: true, orderId, timing, wire: timing.wire, timeInForce };
  }

  async cancelOrder(orderId, { clientOrderId = null, reason = 'ioc_remainder' } = {}) {
    const auth = this.#approved();
    if (auth.grants.cancelOrders !== true) throw new GateError('authorization_cancel_not_granted');
    if (typeof orderId !== 'string' || !/^[\w-]{1,120}$/.test(orderId)) throw new GateError('order_id_invalid');
    this.cancelAttempted.add(orderId);
    await this.journal({ event: 'order_cancel_request', clientOrderId, orderId, reason, at: this.now() });
    const started = this.now();
    let response;
    try {
      this.mutationRevision++;
      response = await this.transport.request({ path: ACTION, method: 'POST',
        body: { ActionFlag: '1', OrderSysID: orderId }, priority: 'critical' });
    } catch (error) {
      if (error?.entryNotSent === true) {
        // Nothing reached the venue. Keep a later, verified resting-order
        // reconciliation eligible to make its normal cancellation decision.
        this.cancelAttempted.delete(orderId);
        const reason = error.code ?? 'cancel_request_not_sent';
        await this.journal({ event: 'order_cancel_result', clientOrderId, orderId,
          state: 'not_sent', reason, entryNotSent: true,
          durationMs: this.now().monoMs - started.monoMs });
        return { state: 'not_sent', orderId, reason, entryNotSent: true };
      }
      await this.journal({ event: 'order_cancel_result', clientOrderId, orderId, state: 'unknown',
        reason: 'cancel_transport_unknown', durationMs: this.now().monoMs - started.monoMs });
      return { state: 'unknown', orderId };
    } finally {
      this.mutationRevision++;
    }
    const returned = this.now();
    const accepted = successful(response);
    await this.journal({ event: 'order_cancel_ack', clientOrderId, orderId, accepted, code: response?.code ?? null,
      httpStatus: response?.status ?? null, venueMessage: sanitizeVenueMessage(response?.message),
      timing: timingOf(response, started, returned) });
    // A rejected cancel is not finality: the order may have filled first.
    return { state: accepted ? 'accepted' : 'rejected', orderId, code: response?.code ?? null };
  }

  async cancelAndReconcile(orderId, { clientOrderId = null, requestedQuantity = null, symbol = null, phase = null, reason = 'ioc_remainder', cancelReply = null } = {}) {
    const first = cancelReply ?? await this.cancelOrder(orderId, { clientOrderId, reason });
    if (first.state === 'unknown') return { state: 'unknown', orderId, reason: 'cancel_transport_unknown' };
    const deadline = this.now().monoMs + this.cancelTimeoutMs;
    let last = null, readFailures = 0;
    while (true) {
      let orders = null;
      try { orders = await this.openOrders(); readFailures = 0; }
      catch (error) { readFailures++; await this.journal({ event: 'order_read_failed', clientOrderId, orderId,
        reason: 'open_orders_read_failed', stage: 'cancel_reconcile',
        venueCode: error?.venueCode ?? null, httpStatus: error?.httpStatus ?? null,
        message: String(error?.message ?? error).slice(0, 80), attempt: readFailures }); }
      if (orders === null) {
        if (this.now().monoMs >= deadline) {
          await this.journal({ event: 'order_unknown', clientOrderId, orderId,
            reason: 'order_read_unavailable' });
          return { state: 'unknown', orderId, reason: 'order_read_unavailable', remaining: null };
        }
        await this.sleep(Math.min(1500, this.pollMs * 2 ** Math.min(readFailures, 3)));
        continue;
      }
      const row = orders.find(order => order.orderId === orderId) ?? null;
      if (!row) {
        // Removed from the open list; distinguish filled from canceled by fills/position below.
        return await this.#resolveAbsent(orderId, { clientOrderId, requestedQuantity, symbol, phase });
      }
      last = row;
      if (row.filled !== null && row.filled > EPS && this.partialReported.get(orderId) !== row.filled) {
        this.partialReported.set(orderId, row.filled);
        await this.journal({ event: 'order_partial', clientOrderId, orderId,
          filledQuantity: row.filled, remaining: row.remaining, price: row.fillPrice,
          reason: 'cancel_race_partial' });
      }
      if (row.remaining !== null && row.remaining <= EPS) {
        return this.#resolvedFromRow(row, { phase, clientOrderId });
      }
      if (this.now().monoMs >= deadline) break;
      await this.sleep(this.pollMs);
    }
    await this.journal({ event: 'order_cancel_result', clientOrderId, orderId, state: 'unknown',
      reason: 'cancel_finality_timeout', remaining: last?.remaining ?? null });
    return { state: 'unknown', orderId, reason: 'cancel_finality_timeout', remaining: last?.remaining ?? null };
  }

  async reconcile(request) {
    const { clientOrderId, symbol, side, quantity, reduceOnly = false, phase = null, orderKind } = request;
    const { orderId } = request;
    if (!orderId) {
      // LBank supplies no client-order ID. Matching an unknown order by attributes
      // would guess identity; never cancel or terminate on that guess.
      await this.journal({ event: 'order_unknown', clientOrderId,
        reason: 'order_id_missing_no_client_id', symbol, side, quantity, reduceOnly, phase });
      return { clientOrderId, terminal: false, remainingOpen: null, fills: [],
        state: 'unknown', reason: 'order_id_missing_no_client_id' };
    }
    if(phase==='open'&&request.cycleCancel){
      // Once this public cycle ends, cancel immediately without the old grace
      // period or an initial status query. ACK may arrive after the cycle.
      while(!request.cycleCancel.due())await this.sleep(5);
      const options={clientOrderId,requestedQuantity:quantity,symbol,phase,reason:'cycle_ended'};
      if(request.cycleCancel.ackOnly){
        const cancelReply=await this.cancelOrder(orderId,{clientOrderId,reason:'cycle_ended'});
        if(cancelReply.state==='accepted'){
          const audit=this.cancelAndReconcile(orderId,{...options,cancelReply}).then(result=>({clientOrderId,terminal:result.state==='canceled'||result.state==='filled',remainingOpen:result.state==='canceled'||result.state==='filled'?false:null,fills:result.fills??[],terminalReason:result.state,fillPriceSource:result.fillPriceSource??null,aggregate:result.aggregate===true,noExposure:result.noExposure===true}));
          return {clientOrderId,terminal:false,cancelAccepted:true,remainingOpen:null,fills:[],audit};
        }
        const result=await this.cancelAndReconcile(orderId,{...options,cancelReply});
        return {clientOrderId,terminal:result.state==='canceled'||result.state==='filled',remainingOpen:result.state==='canceled'||result.state==='filled'?false:null,fills:result.fills??[],terminalReason:result.state,noExposure:result.noExposure===true};
      }
      const result=await this.cancelAndReconcile(orderId,options);
      const terminal=result.state==='canceled'||result.state==='filled';
      return {clientOrderId,terminal,remainingOpen:terminal?false:null,fills:result.fills??[],terminalReason:result.state,fillPriceSource:result.fillPriceSource??null,aggregate:result.aggregate===true,noExposure:result.noExposure===true};
    }
    if (phase === 'open' && Number.isFinite(request.cancelAtMonoMs)) {
      const remaining = request.cancelAtMonoMs - this.now().monoMs;
      const options = { clientOrderId, requestedQuantity: quantity, symbol, phase };
      if (remaining > 0) {
        const deadline = this.sleep(remaining).then(() => null);
        // A slow status lookup must not hold up cancellation of a known order.
        const orders = await Promise.race([deadline, this.openOrders().catch(() => null)]);
        if (orders) {
          const row = orders.find(order => order.orderId === orderId);
          if (!row) {
            return this.#resolveAbsent(orderId, options);
          } else if (row.remaining !== null && row.remaining <= EPS) {
            return this.#resolvedFromRow(row, options);
          }
        }
        await deadline;
      }
      const result = await this.cancelAndReconcile(orderId, { ...options, reason: 'entry_timeout' });
      const terminal = result.state === 'canceled' || result.state === 'filled';
      return { clientOrderId, terminal, remainingOpen: terminal ? false : null,
        fills: result.fills ?? [], terminalReason: result.state,
        fillPriceSource: result.fillPriceSource ?? null, aggregate: result.aggregate === true,
        noExposure: result.noExposure === true };
    }
    const graceMs = phase === 'open'
      ? (orderKind === undefined ? this.entryFillGraceMs : 0)
      : (typeof phase === 'string' && phase.startsWith('close') && orderKind !== 'market' ? this.closeFillGraceMs : 0);
    const deadline = this.now().monoMs + this.reconcileTimeoutMs;
    let graceUntil = null;
    let readFailures = 0;
    while (true) {
      let orders = null;
      try { orders = await this.openOrders(); readFailures = 0; }
      catch (error) { readFailures++; await this.journal({ event: 'order_read_failed', clientOrderId, orderId,
        reason: 'open_orders_read_failed', stage: 'reconcile',
        venueCode: error?.venueCode ?? null, httpStatus: error?.httpStatus ?? null,
        message: String(error?.message ?? error).slice(0, 80), attempt: readFailures }); }
      if (orders === null) {
        if (this.now().monoMs >= deadline) {
          await this.journal({ event: 'order_unknown', clientOrderId, orderId,
            reason: 'order_read_unavailable' });
          return { clientOrderId, terminal: false, remainingOpen: null, fills: [],
            state: 'unknown', reason: 'order_read_unavailable' };
        }
        await this.sleep(Math.min(1500, this.pollMs * 2 ** Math.min(readFailures, 3)));
        continue;
      }
      const row = orders.find(order => order.orderId === orderId) ?? null;
      if (!row) return await this.#resolveAbsent(orderId, { requestedQuantity: quantity, symbol, phase, clientOrderId });
      this.seen.set(orderId, { ...row, observedAt: this.now().wallMs });
      if (row.remaining !== null && row.remaining <= EPS) {
        return this.#resolvedFromRow(row, { phase, clientOrderId });
      }
      if (row.filled !== null && row.filled > EPS && this.partialReported.get(orderId) !== row.filled) {
        this.partialReported.set(orderId, row.filled);
        await this.journal({ event: 'order_partial', clientOrderId, orderId,
          filledQuantity: row.filled, remaining: row.remaining, price: row.fillPrice });
      }
      // Give a marketable entry a short fill window before canceling. The old
      // immediate cancel could kill an order before LBank matched it.
      if (graceMs > 0 && !this.entryGraceApplied.has(orderId)) {
        this.entryGraceApplied.add(orderId);
        graceUntil = this.now().monoMs + graceMs;
      }
      const remainingGrace = graceUntil === null ? 0 : graceUntil - this.now().monoMs;
      if (remainingGrace > 0) {
        await this.sleep(Math.min(this.pollMs, remainingGrace));
        continue;
      }
      // A resting remainder is canceled exactly once. This is required both for
      // emulated IOC and for a supposedly-native IOC order that unexpectedly rests.
      if (!this.cancelAttempted.has(orderId)) {
        const result = await this.cancelAndReconcile(orderId, { clientOrderId, requestedQuantity: quantity, symbol, phase });
        if (result.state === 'canceled' || result.state === 'filled' || result.state === 'partially_filled') {
          return { clientOrderId, terminal: result.state !== 'partially_filled',
            remainingOpen: result.state === 'partially_filled', fills: result.fills ?? [],
            terminalReason: result.state === 'filled' ? 'filled' : 'canceled',
            fillPriceSource: result.fillPriceSource ?? null, aggregate: result.aggregate === true };
        }
        await this.journal({ event: 'order_unknown', clientOrderId, orderId,
          reason: result.reason ?? 'cancel_unresolved' });
        return { clientOrderId, terminal: false, remainingOpen: null, fills: [],
          state: 'unknown', reason: result.reason ?? 'cancel_unresolved' };
      }
      if (this.now().monoMs >= deadline) {
        await this.journal({ event: 'order_unknown', clientOrderId, orderId,
          reason: 'reconcile_timeout', remaining: row.remaining });
        return { clientOrderId, terminal: false, remainingOpen: true, fills: [],
          reason: 'order_still_open' };
      }
      await this.sleep(this.pollMs);
    }
  }

  // Restart reconciliation: never submits, may cancel a known resting remainder.
  async resolveExisting({ orderId = null, clientOrderId = null, symbol = null,
    side = null, quantity = null, reduceOnly = false } = {}) {
    if (!orderId) {
      await this.journal({ event: 'order_unknown', clientOrderId,
        reason: 'order_id_missing_no_client_id', phase: 'recovery' });
      return { state: 'unknown', reason: 'order_id_missing_no_client_id' };
    }
    const result = await this.reconcile({ clientOrderId, orderId, symbol, side, quantity, reduceOnly, phase: 'recovery' });
    const state = result.terminal
      ? result.terminalReason === 'filled' ? 'filled'
        : result.terminalReason === 'rejected' ? 'rejected' : 'canceled'
      : 'unknown';
    return { ...result, state, orderId };
  }

  #resolvedFromRow(row, { phase = null, clientOrderId = null } = {}) {
    const fills = [];
    const filled = row.filled;
    const price = row.fillPrice;
    if (filled !== null && filled > EPS) {
      if (!positive(price)) {
        return { clientOrderId, terminal: false, remainingOpen: false, fills: [],
          state: 'unknown', reason: 'fill_price_unverified', fillPriceSource: null };
      }
      fills.push({ id: row.orderId + '-aggregate', price, quantity: filled,
        aggregate: true, source: 'order_row_aggregate' });
      return { clientOrderId, terminal: true, remainingOpen: false, fills,
        state: 'filled', terminalReason: 'filled',
        fillPriceSource: 'order_row_aggregate', aggregate: true, phase };
    }
    // Zero fill is terminal only when the venue states a terminal status.
    const kind = statusKind(row.raw ?? row);
    if (filled !== null && filled <= EPS && (kind === 'canceled' || kind === 'rejected')) {
      return { clientOrderId, terminal: true, remainingOpen: false, fills: [],
        state: kind, terminalReason: kind, fillPriceSource: null, aggregate: false, phase };
    }
    return { clientOrderId, terminal: false, remainingOpen: false, fills: [],
      state: 'unknown',
      reason: filled === null ? 'fill_quantity_unavailable' : 'zero_fill_terminal_status_unavailable',
      phase };
  }

  async #resolveAbsent(orderId, { requestedQuantity = null, symbol = null, phase = null, clientOrderId = null } = {}) {
    // Ask the venue what actually executed before inferring anything from an
    // absent order row. Fill quantity and price exist only in trade history.
    // Trade history lags the order row by a few hundred ms. Look a bounded number
    // of times before concluding the outcome is unknown, so a normal fill is
    // resolved as filled instead of forcing the recovery path.
    let history = null;
    if (symbol) {
      for (let attempt = 0; attempt < 3; attempt++) {
        history = await this.fillsForOrder(orderId, { symbol });
        if (history?.fills?.length) break;
        if (attempt < 2) await this.sleep(250 * (attempt + 1));
      }
    }
    const historyFills = history?.fills ?? [];
    if (historyFills.length > 0) {
      const total = historyFills.reduce((sum, fill) => sum + fill.quantity, 0);
      const tolerance = positive(requestedQuantity) ? requestedQuantity * 1e-9 + 1e-12 : 0;
      if (positive(requestedQuantity) && total > requestedQuantity + tolerance) {
        // More executed quantity than we asked for is a real discrepancy. Never
        // clip it: report the fills and let the strategy halt and reconcile.
        await this.journal({ event: 'fill_quantity_exceeds_request', clientOrderId, orderId, symbol, phase,
          requestedQuantity, filledQuantity: total, excess: +(total - requestedQuantity).toFixed(8),
          fillCount: historyFills.length, historyComplete: history.complete === true,
          source: 'venue_trade_history' });
        return { clientOrderId, terminal: false, remainingOpen: null, fills: historyFills,
          state: 'unknown', reason: 'fills_exceed_request', fillPriceSource: 'venue_trade_history', phase };
      }
      await this.journal({ event: 'order_fills_recovered', clientOrderId, orderId, symbol, phase,
        fillCount: historyFills.length, filledQuantity: total, requestedQuantity,
        historyComplete: history.complete === true, source: 'venue_trade_history' });
      return { clientOrderId, terminal: true, remainingOpen: false, state: 'filled', fills: historyFills,
        terminalReason: 'filled', fillPriceSource: 'venue_trade_history', aggregate: false, phase };
    }
    if (history && history.complete === false) {
      // Pagination stopped before the end of history: absence of fills here is
      // not evidence of no fill, so the outcome stays unknown.
      await this.journal({ event: 'order_unknown', clientOrderId, orderId, symbol, phase,
        reason: 'trade_history_incomplete', requestedQuantity });
      return { clientOrderId, terminal: false, remainingOpen: null, fills: [], state: 'unknown',
        reason: 'trade_history_incomplete', phase };
    }
    const seen = this.seen.get(orderId);
    if (seen) {
      const filled = seen.filled ?? (seen.volume !== null && seen.remaining !== null
        ? Math.max(0, seen.volume - seen.remaining) : null);
      if (filled !== null && filled > EPS && positive(seen.fillPrice)) {
        return { clientOrderId, terminal: true, remainingOpen: false, state: 'filled',
          fills: [{ id: orderId + '-aggregate', price: seen.fillPrice, quantity: filled,
            aggregate: true, source: 'last_seen_order' }],
          terminalReason: 'filled', fillPriceSource: 'last_seen_order', aggregate: true, phase };
      }
      const kind = statusKind(seen.raw ?? seen);
      if (filled !== null && filled <= EPS && (kind === 'canceled' || kind === 'rejected')) {
        return { clientOrderId, terminal: true, remainingOpen: false, state: kind, fills: [],
          terminalReason: kind, fillPriceSource: null, aggregate: false, phase };
      }
    }
    // No order row and no authoritative fill record. A verified flat account with
    // no open order proves there is no exposure, which is the fact risk decisions
    // depend on; an unknown fill price alone must not turn a clean cancel into an
    // incident that halts trading.
    let account = null;
    try { account = symbol ? await this.account(symbol) : null; } catch { account = null; }
    const isExit = typeof phase === 'string' && phase.startsWith('close');
    if (account !== null && account.flat === true && account.openOrderCount === 0) {
      if (isExit) {
        // For a reduce-only close, flat with no open order is the intended end
        // state: the exit completed. The aggregate fill price is unavailable, so
        // no fill is invented; the position facts are what matter here.
        await this.journal({ event: 'exit_closed_price_unverified', clientOrderId, orderId,
          reason: 'flat_account_no_open_orders', requestedQuantity });
        return { clientOrderId, terminal: true, remainingOpen: false, state: 'filled',
          fills: [], terminalReason: 'filled', fillPriceSource: null, aggregate: false,
          priceUnverified: true, closedFlat: true, phase };
      }
      // An entry is not proven unfilled by one flat read: LBank's position view
      // lands a beat after matching. Re-read after a short gap before concluding
      // there is no exposure.
      await this.sleep(this.flatConfirmMs);
      let again = null;
      try { again = await this.account(symbol); } catch { again = null; }
      if (again !== null && again.flat === true && again.openOrderCount === 0 &&
          !positive(again.positionQuantity)) {
        await this.journal({ event: 'order_unfilled_confirmed', clientOrderId, orderId,
          reason: 'flat_account_no_open_orders_confirmed', hadOrdinalRow: seen !== undefined && seen !== null,
          requestedQuantity });
        return { clientOrderId, terminal: true, remainingOpen: false, state: 'canceled',
          fills: [], terminalReason: 'canceled', fillPriceSource: null, aggregate: false,
          noExposure: true, phase };
      }
      await this.journal({ event: 'order_unknown', clientOrderId, orderId,
        reason: 'flat_read_not_confirmed', roomForLateFill: true,
        positionKnown: again !== null, flat: again?.flat ?? null,
        positionSide: again?.positionSide ?? null, positionQuantity: again?.positionQuantity ?? null,
        requestedQuantity });
      return { clientOrderId, terminal: false, remainingOpen: null, fills: [], state: 'unknown',
        reason: 'flat_read_not_confirmed', positionKnown: again !== null, flat: again?.flat ?? null,
        positionSide: again?.positionSide ?? null, positionQuantity: again?.positionQuantity ?? null, phase };
    }
    await this.journal({ event: 'order_unknown', clientOrderId, orderId,
      reason: seen ? 'terminal_status_unavailable' : 'order_history_or_fill_lookup_unavailable',
      positionKnown: account !== null, flat: account?.flat ?? null,
      positionSide: account?.positionSide ?? null, positionQuantity: account?.positionQuantity ?? null,
      requestedQuantity });
    return { clientOrderId, terminal: false, remainingOpen: null, state: 'unknown', fills: [],
      reason: seen ? 'terminal_status_unavailable' : 'order_history_or_fill_lookup_unavailable', positionKnown: account !== null,
      flat: account?.flat ?? null, positionSide: account?.positionSide ?? null,
      positionQuantity: account?.positionQuantity ?? null, phase };
  }

  // Read-only capability probe. Never mutates account state.
  async probe(symbol = 'BTCUSDT') {
    const blockers = [];
    let rules = null, positions = null, orders = null;
    try { rules = await this.rules(symbol); } catch { blockers.push('instrument_rules_unavailable'); }
    try { positions = await this.positions(); } catch { blockers.push('positions_unavailable'); }
    try { orders = await this.openOrders(); } catch { blockers.push('open_orders_unavailable'); }
    const positionSample = positions?.find(row => Math.abs(Number(row?.Position ?? row?.Volume ?? 0)) > 0) ?? positions?.[0] ?? null;
    const orderSample = orders?.[0] ?? null;
    const leverageFieldVerified = Boolean(positionSample && rowLeverage(positionSample) !== null);
    const positionSideVerified = Boolean(positionSample && rowSide(positionSample) !== null);
    // The open-order list is not a fill history. Absence is never proof of a fill
    // or a cancel, and OffsetFlag presence alone does not prove reduce-only.
    const fillLookupVerified = false;
    const reduceOnlyVerified = false;
    const microBase = num(this.authorization?.scope?.maxBaseQuantity) ?? 0.0001;
    const minimumUnit = rules ? rules.volumeTick * rules.contractMultiplier : null;
    const microRepresentable = positive(minimumUnit) && microBase + 1e-15 >= minimumUnit &&
      Math.abs(microBase / minimumUnit - Math.round(microBase / minimumUnit)) < 1e-9;
    if (!leverageFieldVerified) blockers.push('leverage_field_unverified');
    if (!positionSideVerified) blockers.push('position_side_unverified');
    if (!fillLookupVerified) blockers.push('fill_lookup_unverified');
    if (!reduceOnlyVerified) blockers.push('reduce_only_flag_unverified');
    if (!microRepresentable) blockers.push('micro_quantity_not_representable');
    // The supplied SendOrderInsert body has no client-order-ID field.
    blockers.push('client_order_id_unsupported');
    // The supplied SendOrderInsert body has no explicit time-in-force field.
    blockers.push('time_in_force_unverified');
    const capabilities = {
      nativeIoc: false,
      timeInForceVerified: false,
      clientOrderIdSupported: false,
      fillLookupVerified,
      reduceOnlyVerified,
      leverageFieldVerified,
      positionSideVerified,
      instrumentRulesVerified: Boolean(rules && positive(rules.priceTick) && positive(rules.volumeTick) && positive(rules.minVolume)),
      contractMultiplierVerified: Boolean(rules?.contractMultiplier > 0 && this.volumeMultiple !== null),
      minimumBaseUnit: minimumUnit,
      microRepresentable,
    };
    return { symbol, checkedAt: new Date(this.now().wallMs).toISOString(), capabilities,
      blockers, rules, minimumBaseUnit: minimumUnit, microBaseQuantity: microBase, sample: { positionFields: positionSample ? Object.keys(positionSample).slice(0, 40) : [],
        orderFields: orderSample ? Object.keys(orderSample.raw).slice(0, 40) : [] },
      ready: blockers.length === 0 };
  }

  // Reuse one current position snapshot during startup. Skip a write only when
  // the venue explicitly reports BOTH configured directions at the target.
  // A single position's leverage does not establish the opposite-side setting.
  async ensureLeverage(symbol, leverage, { positions = null } = {}) {
    this.entryGuard?.assertCanOpen();
    this.#assertLeverageAllowed(symbol, leverage);
    const rows = positions ?? await this.positions();
    const instrument = String(this.venueSymbols.get(symbol) ?? symbol).toUpperCase();
    const matching = rows.filter(row => String(row?.InstrumentID ?? row?.InstrumentId ?? '').toUpperCase() === instrument);
    const explicit = matching.some(row =>
      num(row?.longLeverage ?? row?.LongLeverage) === leverage &&
      num(row?.shortLeverage ?? row?.ShortLeverage) === leverage);
    const long = matching.filter(row => String(row?.PosiDirection) === '0');
    const short = matching.filter(row => String(row?.PosiDirection) === '1');
    const bothSides = long.length > 0 && short.length > 0 &&
      [...long, ...short].every(row => rowLeverage(row) === leverage);
    if (explicit || bothSides) {
      await this.journal({ event: 'leverage_change_skipped', symbol, leverage,
        reason: 'both_directions_already_verified', at: this.now() });
      return { leverage, changed: false, at: this.now() };
    }
    return { ...await this.setLeverage(symbol, leverage), changed: true };
  }

  #assertLeverageAllowed(symbol, leverage) {
    const auth = this.#approved();
    if (auth.grants.setLeverage !== true) throw new GateError('authorization_leverage_change_not_granted');
    const allowed = Array.isArray(auth.scope?.symbols) ? auth.scope.symbols : [auth.scope?.symbol];
    if (!allowed.includes(symbol)) throw new GateError('authorization_symbol_mismatch');
    if (auth.scope.leveragePolicy === 'accept_current') {
      if (!(Number.isInteger(leverage) && leverage >= 10 && leverage <= 50)) {
        throw new GateError('supervised_leverage_out_of_range');
      }
    } else if (leverage !== auth.scope.leverage) {
      throw new GateError('authorization_leverage_mismatch');
    }
  }

  // Leverage mutation still requires the existing explicit local grant.
  async setLeverage(symbol, leverage) {
    this.entryGuard?.assertCanOpen();
    this.#assertLeverageAllowed(symbol, leverage);
    await this.journal({ event: 'leverage_change_request', symbol, leverage, at: this.now() });
    this.entryGuard?.assertCanOpen();
    this.rulesCache.delete(symbol);
    this.mutationRevision++;
    let response;
    try {
      response = await this.transport.request({ path: '/cfd/position/v1/setMultiLeverage', method: 'POST',
        body: { instrumentID: this.venueSymbols.get(symbol) ?? symbol, longLeverage: leverage, shortLeverage: leverage },
        priority: 'background' });
      await this.entryGuard?.observe(response, { path: '/cfd/position/v1/setMultiLeverage', method: 'POST' });
    } finally {
      this.mutationRevision++;
      // Also remove a rule result that finished during the pending write.
      this.rulesCache.delete(symbol);
    }
    const accepted = successful(response);
    await this.journal({ event: 'leverage_change_result', symbol, leverage, accepted,
      code: response?.code ?? null, venueMessage: sanitizeVenueMessage(response?.message), at: this.now() });
    if (!accepted) throw new Error('leverage_change_rejected');
    return { leverage, at: this.now() };
  }
}

function timingOf(response, started, returned) {
  const timing = response?.timing ?? {};
  const network = response?.network ?? null;
  const number = key => {
    const value = Number(timing[key]);
    return Number.isFinite(value) && value >= 0 ? value : null;
  };
  const wire = {
    dispatchToSendMs: null, // populated for sends with a matching Chrome trace
    browserRequestToSendMs: Number.isFinite(network?.phases?.request_event_to_send_ms)
      ? network.phases.request_event_to_send_ms : null,
    browserPreflightMs: network?.preflight_ms ?? null,
    sendToHeadersMs: Number.isFinite(network?.phases?.send_end_to_first_headers_ms)
      ? network.phases.send_end_to_first_headers_ms : null,
    signToFetchMs: number('auth_sign_ms'),
    fetchToHeadersMs: number('fetch_to_headers_ms'),
    bodyReadMs: number('response_body_ms'),
    nodeTotalMs: number('node_total_ms'),
    sessionSetupMs: number('session_setup_ms'),
  };
  return {
    dispatchToAckMs: returned.monoMs - started.monoMs,
    wire,
    venueReportedMs: Number.isFinite(timing.node_total_ms) ? timing.node_total_ms : null,
    network: network ? {
      protocol: network.protocol ?? null,
      connection_reused: network.connection_reused ?? null,
      send_ms: network.phases?.send_ms ?? null,
      send_end_to_first_headers_ms: network.phases?.send_end_to_first_headers_ms ?? null,
      dns_ms: network.phases?.dns_ms ?? null,
      connect_including_tls_ms: network.phases?.connect_including_tls_ms ?? null,
    } : null,
  };
}

export { RULES, POSITIONS, ORDERS, SEND, ACTION };
