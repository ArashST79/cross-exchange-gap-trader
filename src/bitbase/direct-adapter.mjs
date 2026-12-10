import { readFile } from 'node:fs/promises';
import { createBitbaseRequestPriority } from './adapter.mjs';
import { PATHS } from './service.mjs';
import { createDirectH2 } from '../live/lbank-direct-h2.mjs';
import { entryMarginPolicy } from '../live/entry-margin.mjs';
import { createDirectOrderStream } from './direct-order-stream.mjs';

const validSymbol = value => typeof value === 'string' && /^[a-z0-9]+_usdt$/.test(value);
const validId = value => typeof value === 'string' && /^\d+$/.test(value);
const settingsPath = '/fapi/user/v1/position/leverage/list';
const openStates = ['NEW', 'OPEN', 'PARTIALLY_FILLED'];
const rejected = new Map([
  ['Exceeds the maximum amount under this leverage ratio', 'venue_leverage_limit'],
  ['The current user triggers risk control, and your operation has been temporarily banned', 'venue_risk_control'],
  ['当前账户存在风险，已被禁止交易，如有疑问请联系客服', 'venue_risk_control'],
]);
const rowList = value => {
  if (!Array.isArray(value)) throw Error('Unexpected Bitbase direct list response');
  return value;
};
const positionSide = side => side.toUpperCase();

function orderRow(row) {
  return { symbol: row.symbol, orderId: row.orderId, state: row.state, side: row.orderSide,
    quantity: Number(row.origQty), filled: Number(row.executedQty), fillPrice: Number(row.avgPrice),
    price: Number(row.price), createdAt: Number(row.createdTime), updatedAt: Number(row.updatedTime) };
}

export async function createDirectBitbaseAdapter({ sessionFile, session, transport,
  readTransport = transport ?? createDirectH2({ authority: 'www.bitbase.com' }),
  writeTransport = transport ?? createDirectH2({ authority: 'www.bitbase.com' }),
  clock = Date.now } = {}) {
  const config = session ?? JSON.parse(await readFile(sessionFile, 'utf8'));
  if (!config?.headers?.authorization || !validId(config.accountId) || !validSymbol(config.symbol) ||
      Object.keys(config.headers).some(key => key.startsWith(':') || key.toLowerCase() === 'host')) {
    throw Error('Invalid Bitbase direct session file');
  }
  const { beginOrderWork, backgroundRead } = createBitbaseRequestPriority();
  const orderStream = createDirectOrderStream(() => request(PATHS.LISTEN_KEY), { clock });
  let snapshot = null;
  let settings = new Map(), marketsBySymbol = new Map(), settingsAt = -Infinity;

  async function request(path, { params, body, recordTiming, timeoutMs = 5000 } = {}) {
    const started = performance.now();
    const headers = { ...config.headers };
    if (headers['trace-ts']) headers['trace-ts'] = String(clock());
    if (body) headers['content-type'] = 'application/x-www-form-urlencoded';
    const query = params ? '?' + new URLSearchParams(params) : '';
    const client = body ? writeTransport : readTransport;
    const result = await client.post({ path: path + query, headers, method: body ? 'POST' : 'GET',
      body: body && new URLSearchParams(body).toString(), signal: AbortSignal.timeout(timeoutMs) });
    const timing = result.timing;
    recordTiming?.({ direct: true, protocol: result.protocol, responseBodyMs: performance.now() - started,
      connectionReused: timing?.connection_reused, connectionWaitMs: timing?.connection_wait_ms,
      streamToWriteFinishMs: timing?.stream_to_write_finish_ms, writeFinishToHeadersMs: timing?.write_finish_to_headers_ms,
      headersToBodyMs: timing?.headers_to_body_ms, requestToHeadersMs: timing?.fetch_to_headers_ms });
    let envelope;
    try { envelope = JSON.parse(result.body); } catch { throw Error('Bitbase direct HTTP ' + result.status); }
    if (result.status === 200 && Object.hasOwn(envelope, 'result') &&
        (envelope.returnCode === undefined || Number(envelope.returnCode) === 0)) return envelope.result;
    const reason = typeof envelope.msgInfo === 'string' ? rejected.get(envelope.msgInfo.trim()) : null;
    const code = String(envelope.returnCode ?? '').match(/^\d+$/)?.[0];
    throw Object.assign(Error('Bitbase direct request rejected (HTTP ' + result.status + (code ? ', code ' + code : '') + ')'), { reason });
  }

  async function positions(symbol) {
    if (symbol !== undefined && symbol !== null && !validSymbol(symbol)) throw Error('Invalid Bitbase position symbol');
    const rows = rowList(await request(PATHS.POSITION_LIST_ACTIVE, { params: symbol ? { symbol } : undefined }));
    return rows.filter(row => !symbol || row.symbol === symbol).map(row => ({
      symbol: row.symbol, side: row.positionSide, quantity: Number(row.positionSize),
      availableToClose: Number(row.availableCloseSize), entryPrice: Number(row.entryPrice),
    }));
  }

  async function markets() {
    const data = await request(PATHS.SYMBOL_CATALOG);
    const result = rowList(Array.isArray(data) ? data : data?.symbols).filter(row => validSymbol(row.symbol)).map(row => ({
      symbol: row.symbol, contractSize: Number(row.contractSize), minQty: Number(row.minQty),
      minNotional: Number(row.minNotional), maxNotional: Number(row.maxNotional), priceTick: Number(row.minStepPrice),
      tradeSwitch: row.tradeSwitch, state: row.state, defaultLeverage: Number(row.initLeverage),
    }));
    marketsBySymbol = new Map(result.map(row => [row.symbol, row]));
    return result;
  }

  async function leverageSettings() {
    const rows = rowList(await request(settingsPath)).map(row => ({
      symbol: row.symbol, side: row.positionSide, leverage: Number(row.leverage),
    }));
    settings = new Map(rows.map(row => [row.symbol + '/' + row.side, row.leverage]));
    settingsAt = clock();
    return [...marketsBySymbol.values()].flatMap(({ symbol }) => ['LONG', 'SHORT'].map(side =>
      ({ symbol, side, leverage: leverageFor(symbol, side) }))).filter(row => row.leverage > 0);
  }

  function leverageFor(symbol, side) {
    return settings.get(symbol + '/' + side) ?? settings.get(symbol + '/BOTH') ?? marketsBySymbol.get(symbol)?.defaultLeverage;
  }

  async function status() {
    const startedAt = clock();
    const [account, balances, active, orders] = await Promise.all([
      request('/fapi/user/v1/account/info'), request(PATHS.BALANCE), positions(),
      Promise.all(openStates.map(state => request(PATHS.ORDER_LIST, { params: { page: 1, size: 1, state } }))),
      startedAt - settingsAt > 30_000 ? leverageSettings() : null, marketsBySymbol.size ? null : markets(),
    ]);
    if (String(account?.accountId) !== config.accountId) throw Error('Bitbase direct session account changed');
    const balance = rowList(balances).find(row => String(row.coin).toLowerCase() === 'usdt');
    const walletBalance = Number(balance?.walletBalance);
    const frozen = Number(balance?.openOrderMarginFrozen ?? 0);
    const openOrders = orders.reduce((sum, page, index) => {
      const total = Number(page?.total);
      if (!Number.isSafeInteger(total) || total < 0 || rowList(page?.items).some(row => row.state !== openStates[index]))
        throw Error('Bitbase direct open-order count unavailable');
      return sum + total;
    }, 0);
    if (!Number.isFinite(walletBalance) || !Number.isFinite(frozen)) throw Error('Bitbase direct balance unavailable');
    const next = { symbol: config.symbol, walletBalance, availableMargin: walletBalance - frozen,
      leverage: leverageFor(config.symbol, 'LONG'), positions: active.length, openOrders, reconnecting: false,
      allowEntry: account.allowTrade === true && account.allowOpenPosition === true };
    if (!snapshot || startedAt >= snapshot.at) snapshot = { ...next, at: startedAt };
    return next;
  }

  return {
    transportMode: 'direct-h2', beginOrderWork, backgroundRead,
    orderStreamStatus: orderStream.state, startOrderUpdates: orderStream.start,
    orderUpdate: orderStream.get, waitForOrderUpdate: orderStream.waitForNew,
    warm: () => writeTransport.warm(),
    async close() {
      orderStream.stop();
      await readTransport.close();
      if (writeTransport !== readTransport) await writeTransport.close();
    },
    status, markets, leverageSettings, positions,
    async researchAccountUid() { return config.accountId; },
    async leverageBrackets() {
      return rowList(await request('/fapi/user/v1/leverage/bracket/list')).filter(row => Array.isArray(row.leverageBrackets))
        .map(row => [row.symbol, row.leverageBrackets.map(tier => ({ minLeverage: Number(tier.minLeverage),
          maxLeverage: Number(tier.maxLeverage), maxNotional: Number(tier.maxNominalValue) }))]);
    },
    async limitEntry({ symbol, side, price, quantity, leverage, requiredMargin, expiresAt, recordTiming,
      recordSkip, timeInForce = 'IOC' }) {
      if (!validSymbol(symbol) || !['long', 'short'].includes(side) || !Number.isFinite(price) || price <= 0 ||
          !Number.isSafeInteger(quantity) || quantity < 1 || !Number.isFinite(leverage) || leverage <= 0 ||
          !Number.isFinite(requiredMargin) || requiredMargin <= 0 || !Number.isFinite(expiresAt) || timeInForce !== 'IOC')
        throw Error('Invalid Bitbase direct entry');
      const skip = reason => { recordSkip?.(reason); return null; };
      if (clock() > expiresAt) return skip('direct_entry_expired');
      if (!snapshot || clock() - snapshot.at > 7_500) return skip('direct_account_snapshot_stale');
      if (!snapshot.allowEntry) return skip('venue_risk_control');
      if (snapshot.positions !== 0 || snapshot.openOrders !== 0) return skip('direct_account_not_flat');
      if (leverageFor(symbol, positionSide(side)) !== leverage) return skip('direct_leverage_mismatch');
      if (requiredMargin > Math.min(snapshot.availableMargin * entryMarginPolicy.maxFraction, entryMarginPolicy.capUsdt))
        return skip('direct_margin_budget_insufficient');
      let orderId;
      try {
        orderId = await request(PATHS.ORDER_CREATE, { recordTiming, timeoutMs: 3000,
          body: { symbol, origQty: quantity, price, orderType: 'LIMIT', timeInForce,
            orderSide: side === 'long' ? 'BUY' : 'SELL', positionSide: positionSide(side) } });
      } catch (error) {
        if (error.reason) return skip(error.reason);
        throw error;
      }
      if (!validId(orderId)) throw Error('Bitbase direct order acknowledgement unavailable');
      return orderId;
    },
    async cancel(orderId, symbol) {
      if (!validId(orderId) || !validSymbol(symbol)) throw Error('Invalid Bitbase order cancellation');
      await request(PATHS.ORDER_CANCEL, { body: { symbol, orderId } });
      return true;
    },
    async orderDetail(symbol, orderId) {
      if (!validSymbol(symbol) || !validId(orderId)) throw Error('Invalid Bitbase order lookup');
      const row = await request(PATHS.ORDER_DETAIL, { params: { symbol, orderId } });
      if (row?.symbol !== symbol || row?.orderId !== orderId) throw Error('Bitbase direct order details unavailable');
      return orderRow(row);
    },
    async orders(symbol, { history = false } = {}) {
      if (!validSymbol(symbol)) throw Error('Invalid Bitbase order symbol');
      const page = await request(history ? PATHS.ORDER_HISTORY : PATHS.ORDER_LIST, { params: { symbol, page: 1, size: 20 } });
      return { hasMore: page?.hasNext === true || Number(page?.total) > page?.items?.length,
        rows: rowList(page?.items).map(orderRow) };
    },
    async closePosition({ symbol, side, quantity }, { recordTiming } = {}) {
      if (!validSymbol(symbol) || !['LONG', 'SHORT'].includes(side) || !Number.isSafeInteger(quantity) || quantity < 1)
        throw Error('Invalid Bitbase direct close');
      const rows = await positions(symbol);
      if (!rows.length) return 'already flat';
      if (rows.length !== 1 || rows[0].side !== side || rows[0].quantity !== quantity || rows[0].availableToClose !== quantity)
        throw Error('Bitbase position changed before direct close');
      if (await request(PATHS.POSITION_CLOSE_ALL, { body: { symbol }, recordTiming }) !== true)
        throw Error('Bitbase direct close acknowledgement unavailable');
      return 'acknowledged';
    },
  };
}
