// Offline fixtures for the LBank adapter. No network, no real account access.
// Shapes follow the endpoints used by the supplied micro-handoff.
export class FixtureExchange {
  constructor({ priceTick = 0.1, volumeTick = 0.1, minOrderVolume = 0.1,
    volumeMultiple = 0.001, positionBase = 0, avgPrice = 0, leverage = 1,
    marginMode = 'isolated', includeLeverage = true, includeMarginMode = true,
    includeDirection = true, posiDirection = null, includeOffsetFlag = true,
    includeAvgPrice = true, includeOrderStatus = false } = {}) {
    Object.assign(this, { priceTick, volumeTick, minOrderVolume, volumeMultiple,
      positionBase, avgPrice, leverage, marginMode,
      includeLeverage, includeMarginMode, includeDirection, posiDirection,
      includeOffsetFlag, includeAvgPrice, includeOrderStatus });
    this.orders = [];
    this.trades = [];
    this.requests = [];
    this.ids = 9000;
    this.submitPlan = null;
    this.cancelPlan = null;
    this.transport = { request: async request => this.handle(request) };
  }

  rules() {
    return { priceTick: this.priceTick, volumeTick: this.volumeTick,
      minOrderVolume: this.minOrderVolume, volumeMultiple: this.volumeMultiple };
  }

  positionRows() {
    const row = { InstrumentID: 'BTCUSDT', Position: this.positionBase,
      OpenPrice: this.avgPrice || 0 };
    if (this.includeDirection) row.Direction = this.positionBase < 0 ? '1' : '0';
    if (this.posiDirection !== null) row.PosiDirection = this.posiDirection;
    if (this.includeLeverage) row.Leverage = this.leverage;
    if (this.includeMarginMode) row.MarginMode = this.marginMode;
    return [row];
  }

  handle({ path, method, body = {} }) {
    if (path.startsWith('/cfd/instrment/v1/tradeRuleDetail')) {
      return ok(this.rules());
    }
    if (path.startsWith('/cfd/query/v1.0/Position')) {
      return ok({ data: this.positionRows() });
    }
    if (path.startsWith('/cfd/query/v1.0/Order')) {
      return ok({ data: this.orders.map(row => this.publicOrder(row)) });
    }
    if (path.startsWith('/cfd/query/v1.0/Trade')) {
      // Honour pagination so completeness and page-boundary behaviour can be tested.
      const query = new URL('http://x' + path).searchParams;
      const pageNo = Number(query.get('pageNo') ?? 1);
      const pageSize = Number(query.get('pageSize') ?? 20);
      const start = (pageNo - 1) * pageSize;
      return ok({ data: this.trades.slice(start, start + pageSize) });
    }
    if (path === '/cfd/cff/v1/SendOrderInsert') {
      this.requests.push({ kind: 'send', body });
      const plan = this.submitPlan ? this.submitPlan(body, this) : { code: 200 };
      if (plan.timeout) throw new Error('fixture timeout');
      if (plan.code !== 200) return okStatus(plan.code, null);
      const orderId = plan.noOrderId ? null : (plan.orderId ?? String(++this.ids));
      if (orderId && plan.acceptOrder !== false) {
        this.orders.push({ OrderSysID: orderId, InstrumentID: body.InstrumentID,
          Direction: body.Direction, OffsetFlag: body.OffsetFlag,
          Volume: body.Volume, VolumeRemain: body.Volume, FilledVolume: 0, AvgPrice: null,
          ...(this.includeOrderStatus ? { OrderStatus: 'open' } : {}) });
      }
      if (orderId && plan.fill) this.fill(orderId, plan.fill.quantity ?? body.Volume,
        plan.fill.price ?? body.Price, { remove: false,
          cancelRemainder: plan.cancelRemainder === true });
      if (orderId && plan.removeAfterFill) this.remove(orderId);
      return ok(orderId ? { orderSysID: orderId } : {});
    }
    if (path === '/cfd/position/v1/setMultiLeverage') {
      this.requests.push({ kind: 'leverage', body });
      return ok({});
    }
    if (path === '/cfd/action/v1.0/SendOrderAction') {
      this.requests.push({ kind: 'cancel', body });
      const plan = this.cancelPlan ? this.cancelPlan(body, this) : { code: 200 };
      if (plan.timeout) throw new Error('fixture timeout');
      if (plan.fill) this.fill(body.OrderSysID, plan.fill.quantity, plan.fill.price,
        { remove: plan.removeAfterFill === true });
      if (plan.remove) this.remove(body.OrderSysID);
      return okStatus(plan.code, null);
    }
    throw new Error('fixture_unexpected_path');
  }

  publicOrder(row) {
    const out = { OrderSysID: row.OrderSysID, InstrumentID: row.InstrumentID,
      Direction: row.Direction, Volume: row.Volume, VolumeRemain: row.VolumeRemain,
      FilledVolume: row.FilledVolume };
    if (this.includeOffsetFlag) out.OffsetFlag = row.OffsetFlag;
    if (this.includeAvgPrice && row.AvgPrice !== null) out.AvgPrice = row.AvgPrice;
    if (this.includeOrderStatus && row.OrderStatus) out.OrderStatus = row.OrderStatus;
    return out;
  }

  fill(orderId, quantity, price, { remove = false, cancelRemainder = false } = {}) {
    const row = this.orders.find(item => String(item.OrderSysID) === String(orderId));
    if (!row) throw new Error('fixture_order_not_found');
    const filled = Number(quantity);
    row.FilledVolume = Number((Number(row.FilledVolume ?? 0) + filled).toPrecision(15));
    row.VolumeRemain = cancelRemainder ? 0
      : Math.max(0, Number((Number(row.Volume) - row.FilledVolume).toPrecision(15)));
    row.AvgPrice = Number(price);
    const signed = row.Direction === '0' ? filled : -filled;
    this.positionBase = Number((this.positionBase + signed * this.volumeMultiple).toPrecision(15));
    this.avgPrice = Number(price);
    if (remove) this.remove(orderId);
  }

  remove(orderId) {
    this.orders = this.orders.filter(item => String(item.OrderSysID) !== String(orderId));
  }

  sends() { return this.requests.filter(row => row.kind === 'send'); }
  cancels() { return this.requests.filter(row => row.kind === 'cancel'); }
}

const timing = { auth_sign_ms: 1, fetch_to_headers_ms: 2, response_body_ms: 1,
  node_total_ms: 4, session_setup_ms: 0 };
const ok = data => ({ status: 200, code: 200, data, timing, network: null });
const okStatus = (code, data) => ({ status: 200, code, data, timing, network: null });

export function fakeClock(epoch = 1780000000000) {
  let ms = 0;
  return {
    now: () => ({ wallMs: epoch + ms, monoMs: ms }),
    tick: (amount = 5) => { ms += amount; },
    sleep: async amount => { ms += amount; },
    get ms() { return ms; },
    epoch,
  };
}

export function marketFixture({ binance = 96480, bid = 95950, ask = 96000,
  bidDepth = 1, askDepth = 1, epoch = 1780000000000 } = {}) {
  const market = {};
  return { binance, bid, ask, bidDepth, askDepth, epoch };
}

export function seedMarket(MarketClass, { binance = 96480, bid = 95950, ask = 96000,
  bidDepth = 1, askDepth = 1, epoch = 1780000000000, binanceBid = null, binanceAsk = null } = {}) {
  const market = new MarketClass();
  market.push('BTCUSDT', 'binance', { at: { wallMs: epoch, monoMs: 0 },
    price: binance, exchangeMs: epoch, eventMs: epoch, id: 1 });
  market.push('BTCUSDT', 'lbank', { at: { wallMs: epoch, monoMs: 0 }, bid, ask,
    exchangeMs: epoch, levels: { bids: [[bid, bidDepth]], asks: [[ask, askDepth]] } });
  // Top of book for the exit gap. Defaults sit at the touch so no gap exists.
  market.push('BTCUSDT', 'binanceBook', { at: { wallMs: epoch, monoMs: 0 },
    bid: binanceBid ?? binance, ask: binanceAsk ?? binance + 1, bidQty: 5, askQty: 5,
    exchangeMs: epoch });
  return market;
}

// Test helper: keeps a seeded market "live" against a simulated clock. The real
// market receives fresh frames continuously; fixtures do not, so a 5 s simulated
// hold would otherwise age every quote past its freshness limit.
export function attachClock(market, clock) {
  const original = market.snapshot.bind(market);
  let id = 1000, tick = 0;
  market.snapshot = (symbol, side, targetMs) => {
    const row = market.rows?.get(symbol);
    const book = row?.lbank?.at(-1);
    const trade = row?.binance?.at(-1);
    const binanceBook = row?.binanceBook?.at(-1);
    tick += 1;
    const at = { wallMs: targetMs, monoMs: targetMs - clock.epoch };
    if (book) market.push(symbol, 'lbank', { ...book, at, exchangeMs: targetMs, invalid: false });
    if (binanceBook) market.push(symbol, 'binanceBook', { ...binanceBook, at, exchangeMs: targetMs, invalid: false });
    if (trade) market.push(symbol, 'binance', { ...trade, at, exchangeMs: targetMs, eventMs: targetMs, id: id++ });
    return original(symbol, side, targetMs);
  };
  return market;
}

export function authorizationFixture(overrides = {}) {
  return {
    schema: 'lbank-live-authorization/v1',
    approvalId: 'micro-btc-001',
    operator: 'operator',
    approvedAt: '2026-11-15T11:00:00Z',
    expiresAt: '2026-11-15T13:00:00Z',
    liveEnabled: true,
    unattended: false,
    singleRun: true,
    scope: { symbol: 'BTCUSDT', maxOrderNotionalUsdt: 10, maxBaseQuantity: 0.0001,
      maxTotalNotionalUsdt: 1000, leveragePolicy: 'accept_current',
      leverage: null, marginMode: null },
    grants: { submitOrders: true, cancelOrders: true, setLeverage: false, transferFunds: false },
    execution: { slippageBps: 5, timeInForceVerified: false },
    strategy: { moveThresholdBps: 150, moveWindowMs: 100, minGapBps: 30, maxSpreadBps: 15 },
    exit: { mode: 'timed', holdMs: 3000 },
    ...overrides,
  };
}
