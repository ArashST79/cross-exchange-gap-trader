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

const orderRow = row => ({
  OrderSysID: row.orderId, InstrumentID: row.symbol, Direction: row.side,
  OffsetFlag: Number(row.reduceOnly) === 1 ? '1' : '0',
  Volume: row.orderQty, FilledVolume: row.cumExecQty,
  AvgPrice: row.avgPrice, OrderStatus: row.orderStatus,
});

// connect() supplies an authenticated client for the selected account and engine.
export function createLbankNewEngineTransport(legacy, { connect } = {}) {
  if (typeof connect !== 'function') throw new Error('lbank_v3_client_required');
  let client;
  const instruments = new Map();
  const modes = new Map();

  async function positionConfig(symbol, symbolId, leverage) {
    const r = await client('positions', { category: 2, symbolId, queryPositionConfig: true });
    if (r.code !== 200) throw new Error('lbank_new_engine_position_config_failed');
    const rows = (r.data?.perpetualPositions ?? []).filter(row => row.symbol === symbol &&
      String(row.userTag ?? accountTag) === accountTag);
    const indexes = new Set(rows.map(row => Number(row.positionIdx)));
    const net = rows.length === 1 && indexes.has(0) && Number(rows[0].positionMode) === 0;
    const hedge = rows.length === 2 && indexes.has(1) && indexes.has(2) &&
      rows.every(row => Number(row.positionMode) === 3);
    if (!net && !hedge) {
      throw new Error('lbank_new_engine_position_config_unverified');
    }
    return { mode: net ? 0 : 3, matchesLeverage: rows.every(row => Number(row.leverage) === leverage * 100) };
  }

  return {
    async warm() {
      await legacy.warm();
      await legacy.disableLegacyNetworkTiming?.();
      instruments.clear();
      modes.clear();
      client = await connect();
      const config = await legacy.request({ path: instrumentConfig });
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
      if (path.startsWith('/cfd/instrment/v1/tradeRuleDetail?')) return legacy.request(request);
      if (path === POSITIONS) {
        const r = await client('positions', { category: 2 });
        const rows = completeRows(r, 'perpetualPositions');
        if (rows.some(row => row.qty == null || row.qty === '' || !Number.isFinite(Number(row.qty)))) {
          throw new Error('lbank_new_engine_position_quantity_unverified');
        }
        return { ...r, data: rows.map(row => ({
          InstrumentID: row.symbol, Position: row.qty, PositionSide: row.side,
          Leverage: Number(row.leverage) / 100, MarginMode: row.isIsolated ? 'isolated' : 'cross',
          OpenPrice: row.entryPrice ? Number(row.entryPrice) / 100_000_000 : null,
        })) };
      }
      if (path === ORDERS) {
        const r = await client('orders', { category: 2 });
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
