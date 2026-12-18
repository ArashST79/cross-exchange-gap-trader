import { ACTION, ORDERS, POSITIONS, SEND } from './lbank-broker.mjs';

const instrumentConfig = '/cfd/instrment/v1/instrumentConfig?productGroup=SwapU';
const leveragePath = '/cfd/position/v1/setMultiLeverage';
const tradeHistory = '/cfd/query/v1.0/Trade?';
const accountTag = '0';

function completeRows(reply, key) {
  const rows = reply.data?.[key];
  if (reply.code !== 200 || !Array.isArray(rows) ||
    Number(reply.data.sumCount ?? rows.length) !== rows.length || reply.data.cursor) {
    throw new Error('lbank_new_engine_account_read_incomplete');
  }
  return rows;
}

const validNumber = value => value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value));
const orderRow = row => {
  const filled = row.cumExecQty ?? row.cumulativeExecutedQty;
  const volume = row.orderQty ?? row.originalQty;
  const remaining = row.leavesQty ?? (validNumber(volume) && validNumber(filled) ? Number(volume) - Number(filled) : null);
  if (!validNumber(volume) || !validNumber(filled) || !validNumber(remaining) ||
      Number(filled) < 0 || Number(remaining) < 0 || Number(filled) > Number(volume))
    throw Error('lbank_v3_order_counters_invalid');
  return {
    OrderSysID: row.orderId, InstrumentID: row.symbol, Direction: row.side,
    OffsetFlag: [true, 1, '1'].includes(row.reduceOnly) ? '1' : '0',
    Volume: volume, FilledVolume: filled, VolumeRemain: remaining,
    AvgPrice: row.avgPrice ?? row.averagePrice ?? row.orderAvgPrice, OrderStatus: row.orderStatus,
  };
};

// connect() supplies an authenticated client for the selected account and engine.
export function createLbankNewEngineTransport(legacy, { connect, publicRequest = request => legacy.request(request), warmLegacy = true } = {}) {
  if (typeof connect !== 'function') throw new Error('lbank_v3_client_required');
  let client;
  const instruments = new Map();
  const modes = new Map();
  const tierCache = new Map();
  async function tiers(symbol) {
    const cached = tierCache.get(symbol);
    if (cached && Date.now() - cached.at < 90_000) return cached.rows;
    const r = await client('tiers', { instrumentId: symbol });
    if (r.code !== 200 || !Array.isArray(r.data?.list) || !r.data.list.length) throw Error('lbank_v3_tiers_unavailable');
    const rows = r.data.list.map(t => ({ maxLeverage: Number(t.leverageMultiplierLimit), riskLimit: Number(t.riskLimit) }));
    if (rows.some(t => !Number.isSafeInteger(t.maxLeverage) || t.maxLeverage <= 0 || !(t.riskLimit > 0)))
      throw Error('lbank_v3_tiers_invalid');
    tierCache.set(symbol, { rows, at: Date.now() });
    return rows;
  }
  async function allRows(operation, key) {
    const result = [], cursors = new Set();
    let cursor, reply;
    for (let page = 0; page < 50; page++) {
      reply = await client(operation, { category: 2, userTag: accountTag, pageSize: 100,
        ...(operation === 'positions' ? { queryPositionConfig: false } : {}), ...(cursor ? { cursor } : {}) });
      if (reply.code !== 200 || !Array.isArray(reply.data?.[key])) throw Error('lbank_new_engine_account_read_incomplete');
      result.push(...reply.data[key]);
      const next = reply.data.cursor;
      if (!next) {
        completeRows({ ...reply, data: { ...reply.data, [key]: result } }, key);
        return { ...reply, data: { ...reply.data, [key]: result } };
      }
      if (!reply.data[key].length || cursors.has(next)) throw Error('lbank_v3_pagination_incomplete');
      cursors.add(next); cursor = next;
    }
    throw Error('lbank_v3_pagination_incomplete');
  }

  async function positionConfig(symbol, symbolId, leverage) {
    const r = await client('positions', { category: 2, symbolId, queryPositionConfig: true });
    if (r.code !== 200) throw new Error('lbank_new_engine_position_config_failed');
    const rows = completeRows(r, 'perpetualPositions').filter(row => row.symbol === symbol &&
      String(row.userTag || accountTag) === accountTag);
    const indexes = new Set(rows.map(row => Number(row.positionIdx)));
    const net = rows.length === 1 && indexes.has(0) && Number(rows[0].positionMode) === 0;
    const hedge = rows.length === 2 && indexes.has(1) && indexes.has(2) &&
      rows.every(row => Number(row.positionMode) === 3);
    if (!net && !hedge) {
      throw new Error('lbank_new_engine_position_config_unverified');
    }
    if (rows.some(row => !validNumber(row.leverage) || Number(row.leverage) <= 0)) throw Error('lbank_v3_leverage_invalid');
    const mode = net ? 0 : 3;
    modes.set(symbol, mode);
    return { mode, rows, matchesLeverage: rows.every(row => Number(row.leverage) === leverage * 100) };
  }

  return {
    async warm() {
      if (warmLegacy) await legacy.warm();
      await legacy.disableLegacyNetworkTiming?.();
      instruments.clear();
      modes.clear();
      tierCache.clear();
      client = await connect();
      const config = await publicRequest({ path: instrumentConfig });
      if (config.code !== 200 || !Array.isArray(config.data)) throw new Error('lbank_new_engine_instruments_unavailable');
      for (const row of config.data) {
        const symbol = row.instrument?.instrumentID;
        const id = Number(row.futuresInstrumentExtend?.symbol);
        if (symbol && Number.isSafeInteger(id) && id > 0 && row.futuresInstrumentExtend?.tradeIsOpen === true) {
          instruments.set(symbol, id);
        }
      }
      if (!instruments.size) throw new Error('lbank_new_engine_instruments_empty');
    },
    async close() { await legacy.close(); },
    async marginBalance() {
      const r = await client('wallet', { userTag: accountTag, pageIndex: 1, pageSize: 100 });
      const row = r.data?.result?.currencyWalletList?.find(item => item.currency === 'USDT');
      const raw = row?.availableBalance;
      const funds = raw == null || raw === '' ? NaN : Number(raw);
      return r.code === 200 && Number.isFinite(funds) && funds >= 0 ? funds : null;
    },
    async request(request) {
      const { path, body } = request;
      if (path.startsWith('/cfd/instrment/v1/tradeRuleDetail?')) return publicRequest(request);
      if (path === '/cfd/member/v1/getMarginRate') return { code: 200, data: await tiers(body.instrumentID) };
      if (path === '/cfd/action/v1.0/SendQryLeverage') {
        const symbol = body.InstrumentID, symbolId = instruments.get(symbol);
        if (!symbolId) throw Error('lbank_new_engine_instrument_unverified');
        const [config, brackets] = await Promise.all([positionConfig(symbol, symbolId), tiers(symbol)]);
        const long = config.rows.find(r => Number(r.positionIdx) !== 2);
        const short = config.rows.find(r => Number(r.positionIdx) !== 1);
        const maximum = Math.max(...brackets.map(t => t.maxLeverage));
        return { code: 200, data: [{ data: { InstrumentID: symbol,
          LongLeverage: Number(long.leverage) / 100, ShortLeverage: Number(short.leverage) / 100,
          LongMaxLeverage: maximum, ShortMaxLeverage: maximum } }] };
      }
      if (path === POSITIONS) {
        const r = await allRows('positions', 'perpetualPositions');
        const rows = completeRows(r, 'perpetualPositions');
        if (rows.some(row => row.qty == null || row.qty === '' || !Number.isFinite(Number(row.qty)))) {
          throw new Error('lbank_new_engine_position_quantity_unverified');
        }
        return { ...r, data: rows.map(row => ({
          InstrumentID: row.symbol, Position: Math.abs(Number(row.qty)), PositionSide: row.side,
          Leverage: Number(row.leverage) / 100, MarginMode: row.isIsolated ? 'isolated' : 'cross',
          OpenPrice: row.entryPrice ? Number(row.entryPrice) / 100_000_000 : null,
        })) };
      }
      if (path === ORDERS) {
        const r = await allRows('orders', 'orders');
        return { ...r, data: completeRows(r, 'orders').map(orderRow) };
      }
      if (path.startsWith(tradeHistory)) {
        const args = new URLSearchParams(path.slice(tradeHistory.length));
        const endTime = Date.now();
        const r = await client('fills', { category: 2, pageIndex: Number(args.get('pageNo')),
          pageSize: Number(args.get('pageSize')), needSumCount: true, startTime: endTime - 7 * 86400_000, endTime });
        if (r.code !== 200 || !Array.isArray(r.data?.list)) throw new Error('lbank_new_engine_fill_history_unavailable');
        return { ...r, data: r.data.list.map(row => ({
          OrderSysID: row.orderId, InstrumentID: row.symbol, TradeID: row.execId,
          Volume: row.execQty, Price: row.execPrice, Fee: row.execFee, TradeTime: Number(row.execTime) / 1000,
        })) };
      }
      if (path === ACTION) return client('cancel', { orderId: body.OrderSysID });
      if (path === leveragePath) {
        const symbol = body.instrumentID;
        const symbolId = instruments.get(symbol);
        if (!symbolId || body.longLeverage !== body.shortLeverage) throw new Error('lbank_new_engine_instrument_unverified');
        modes.delete(symbol);
        const current = await positionConfig(symbol, symbolId, body.longLeverage);
        if (current.matchesLeverage) {
          modes.set(symbol, current.mode);
          return { code: 200 };
        }
        // The setter accepts whole multiples. Position reads report hundredths.
        const r = await client('leverage', { symbolId, positionIdx: current.mode === 3 ? 1 : 0,
          newBuyLeverageE2: String(body.longLeverage), newSellLeverageE2: String(body.shortLeverage) });
        if (r.code !== 200) return r;
        const verified = await positionConfig(symbol, symbolId, body.longLeverage);
        if (!verified.matchesLeverage) throw new Error('lbank_new_engine_leverage_unverified');
        modes.set(symbol, verified.mode);
        return r;
      }
      if (path === SEND) {
        const symbolId = instruments.get(body.InstrumentID);
        const mode = modes.get(body.InstrumentID);
        if (!symbolId || mode === undefined) throw new Error('lbank_new_engine_order_config_unverified');
        const buy = body.Direction === '0';
        const reduceOnly = body.OffsetFlag === '1';
        const market = body.OrderPriceType === '4';
        const r = await client('create', {
          symbolId, positionIdx: mode === 0 ? 0 : (reduceOnly ? !buy : buy) ? 1 : 2,
          quantity: String(body.Volume), qtyType: 'Quantity', side: buy ? 'Buy' : 'Sell',
          orderType: market ? 'Market' : 'Limit',
          ...(market ? {} : { price: String(body.Price) }),
          timeInForce: market || body.OrderType === '1' ? 'IOC' : 'GTC',
          reduceOnly,
        });
        const id = r.data?.orderId;
        return { ...r, data: { OrderSysID: typeof id === 'string' || Number.isSafeInteger(id) ? String(id) : null } };
      }
      throw new Error('lbank_new_engine_transport_path_unsupported');
    },
  };
}
