import { connectBitbase } from './cdp-session.mjs';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { traceOrderLatency } from './order-latency.mjs';
import { entryMarginPlan, entryMarginPolicy } from '../live/entry-margin.mjs';
import { createOrderUpdates } from './order-updates.mjs';
const symbolPattern = /^[a-z0-9]+_usdt$/;

// Browser session: connect() attaches a child debugger session on the existing
// tab. Plain page-target attachment tests fine on a fresh tab, but hangs on this
// long-lived trading tab (see docs/bitbase.md).
const createSession = ({ onConnect } = {}) => {
  let current = null, connecting = null;
  return {
    async run(fn) {
      if (!current || !current.connected) {
        connecting ??= connectBitbase().then(async cdp => {
          try {
            await onConnect?.(cdp);
            return cdp;
          } catch (error) {
            cdp.close();
            throw error;
          }
        }).finally(() => { connecting = null; });
        current = await connecting;
      }
      return fn(current);
    },
    close() { try { current?.close(); } catch {} current = null; },
  };
};

// Quantity is in whole venue contracts. Round down so the selected budget is a cap.
export function sizeEntry({ availableMargin, leverage, price, contractSize, minQty, minNotional, maxNotional,
  marginDraw }) {
  if (![availableMargin, leverage, price, contractSize, minQty, minNotional, maxNotional]
    .every(value => Number.isFinite(value) && value > 0) ||
    !(marginDraw >= 0 && marginDraw <= 1)) return null;
  const { minUsdt, maxUsdt } = entryMarginPlan(availableMargin, leverage);
  const budget = minUsdt + (maxUsdt - minUsdt) * marginDraw;
  const contractValue = price * contractSize;
  const quantity = Math.floor(Math.min(budget * leverage, maxNotional) / contractValue);
  const notional = quantity * contractValue;
  return Number.isSafeInteger(quantity) && quantity >= minQty && notional >= minNotional
    ? { quantity, notional, marginBudget: budget, estimatedMargin: notional / leverage } : null;
}

export function createBitbaseAdapter({ port = Number(process.env.BITBASE_CDP_PORT ?? 18800), browserSession } = {}) {
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw Error('Invalid Bitbase CDP port');
  const orderUpdates = createOrderUpdates();
  const session = browserSession ?? createSession({
    onConnect: async cdp => {
      cdp.on('Network.webSocketFrameReceived', orderUpdates.receive);
      await cdp.send('Network.enable', { maxPostDataSize: 4096 });
    },
  });

  // Read-only retry policy: a timed-out evaluation is retried ONCE after
  // re-attaching a fresh debugger session. Order submission never sets retry.
  async function inPage(code, args = {}, { retry = true, beforeEval } = {}) {
    // Use Bitbase's own client in the tab. Session credentials never leave it.
    const expression = `(async () => {
      if (location.origin !== 'https://www.bitbase.com' || !location.pathname.startsWith('/futures/trade/'))
        throw Error('Bitbase futures tab changed');
      const args = ${JSON.stringify(args)};
      const require = window.__next_require__;
      const client = require?.(92920)?.E$;
      const paths = require?.(70547)?.bl;
      if (!client || paths?.ORDER_CREATE !== '/trade/v1/order/create' ||
          paths?.ORDER_CANCEL !== '/trade/v1/order/cancel' ||
          paths?.POSITION_CLOSE_ALL !== '/user/v1/position/close-all')
        throw Error('Bitbase client unavailable');
      ${code}
    })()`;
    try {
      return await session.run(cdp => {
        beforeEval?.(cdp);
        return cdp.eval(expression);
      });
    } catch (error) {
      // A wedged debugger session throws cdp_timeout without the page running
      // anything. Reattach and replay only read-only calls.
      if (!retry || !/cdp_timeout|cdp_disconnected|not_connected/.test(String(error?.message))) throw error;
      const reattached = await session.run(cdp => cdp.reattach?.()).catch(() => false);
      if (!reattached) throw error;
      return session.run(cdp => cdp.eval(expression));
    }
  }

  return {
    close: () => session.close(),
    orderUpdate: orderUpdates.get,
    async watchDepth(onDepth, onDisconnect) {
      return session.run(async cdp => {
        const removeFrame = cdp.on('Network.webSocketFrameReceived', event => {
          try {
            const message = JSON.parse(event.response.payloadData);
            if (message.topic === 'depth_update') {
              for (const row of Array.isArray(message.data) ? message.data : [message.data]) onDepth(row);
            }
          } catch { /* unrelated or malformed frame */ }
        });
        const removeClosed = cdp.on('Network.webSocketClosed', onDisconnect);
        try { await cdp.send('Network.enable'); }
        catch (error) { removeFrame(); removeClosed(); throw error; }
        return () => { removeFrame(); removeClosed(); };
      });
    },
    depthSnapshot(symbol) {
      if (!symbolPattern.test(symbol)) throw Error('Invalid Bitbase symbol');
      return inPage(`
        const row = await client.get(paths.TICKER_DEPTH_LIST, { params: { symbol: args.symbol, level: 1000 } });
        return { s: row.s, u: row.u, a: row.a, b: row.b };
      `, { symbol });
    },
    // Verified via API, not the DOM: /order/list keeps terminal rows, so the
    // open count filters on state; leverage comes from the symbol's own setting.
    status: () => inPage(`
      const tabSymbol = location.pathname.split('/').at(-1);
      const open = await client.get('/fapi/trade/v1/order/list', { params: { symbol: tabSymbol, page: 1, size: 100 } });
      const balance = await client.get('/fapi/user/v1/compat/balance/list');
      const active = await client.get('/fapi/user/v1/position/list/active');
      const lev = await client.get('/fapi/user/v1/position/leverage/list').catch(() => []);
      const usdt = Array.isArray(balance) ? balance.find(b => String(b.coin).toLowerCase() === 'usdt') : null;
      const rows = Array.isArray(open?.items) ? open.items : [];
      const setting = (Array.isArray(lev) ? lev : []).find(r => r.symbol === tabSymbol);
      return {
        symbol: tabSymbol,
        availableMargin: usdt ? Number(usdt.walletBalance) - Number(usdt.openOrderMarginFrozen || 0) : null,
        leverage: setting ? Number(setting.leverage) : null,
        positions: Array.isArray(active) ? active.length : NaN,
        openOrders: rows.filter(r => ['NEW', 'PARTIALLY_FILLED'].includes(r.state)).length,
        reconnecting: false,
      };
    `),
    markets: () => inPage(`
      const data = await client.get(paths.SYMBOL_CONFIG_LIST.replace('/market/', '/market/'));
      const symbols = Array.isArray(data) ? data : data?.symbols;
      if (!Array.isArray(symbols)) throw Error('Bitbase symbol catalog unavailable');
      return symbols.filter(row => /^[a-z0-9]+_usdt$/.test(row.symbol)).map(row => ({
        symbol: row.symbol, contractSize: Number(row.contractSize), minQty: Number(row.minQty),
        minNotional: Number(row.minNotional), maxNotional: Number(row.maxNotional),
        priceTick: Number(row.minStepPrice), tradeSwitch: row.tradeSwitch, state: row.state,
        defaultLeverage: Number(row.initLeverage),
      }));
    `),
    leverageSettings: () => inPage(`
      const rows = await client.get(paths.POSITION_LEVERAGE_LIST);
      if (!Array.isArray(rows)) throw Error('Bitbase leverage settings unavailable');
      return rows.map(row => ({ symbol: row.symbol, side: row.positionSide, leverage: Number(row.leverage) }));
    `),
    async limitEntry({ symbol, side, price, quantity, leverage, requiredMargin, expiresAt, recordTiming, timeInForce = 'GTC' }) {
      if (!symbolPattern.test(symbol) || !['long', 'short'].includes(side) ||
          !Number.isFinite(price) || price <= 0 || !Number.isSafeInteger(quantity) || quantity < 1 ||
          !(Number.isFinite(leverage) && leverage > 0) || !(Number.isFinite(requiredMargin) && requiredMargin > 0) ||
          !Number.isFinite(expiresAt) || !['GTC', 'IOC'].includes(timeInForce))
        throw Error('Invalid Bitbase limit entry');
      const attempt = randomUUID();
      let trace;
      try {
        return await inPage(`
        const { leverage, requiredMargin, expiresAt, attempt, marginPolicy, ...order } = args;
        const outcomes = window.__bitbaseOrderOutcomes ??= new Map();
        while (outcomes.size >= 50) outcomes.delete(outcomes.keys().next().value);
        const skip = () => { outcomes.set(attempt, { status: 'skipped' }); return null; };
        if (Date.now() > expiresAt) return skip();
        const lines = document.body.innerText.split('\\n').map(line => line.trim());
        const index = lines.indexOf('Available');
        const balance = index < 0 ? null : lines[index + 1]?.match(/^([\\d,.]+)\\s*USDT$/);
        const available = Number(balance?.[1].replaceAll(',', ''));
        const tabSymbol = location.pathname.split('/').at(-1);
        const shown = [...document.querySelectorAll('button[class*="orderForm_btn-control"]')]
          .find(button => button.offsetWidth && /^\\d+X$/i.test(button.innerText.trim()));
        if (!lines.includes('Position (0)') || !lines.includes('Open Orders(0)') ||
            lines.includes('Reconnecting...') ||
            (tabSymbol === order.symbol && Number.parseInt(shown?.innerText, 10) !== leverage) ||
            !(Math.min(available * marginPolicy.maxFraction, marginPolicy.capUsdt) >= requiredMargin) ||
            Date.now() > expiresAt) return skip();
        outcomes.set(attempt, { status: 'pending' });
        const result = await client.post(paths.ORDER_CREATE, order, {});
        if (typeof result !== 'string' || !/^\\d+$/.test(result)) throw Error('Bitbase order ID unavailable');
        outcomes.set(attempt, { status: 'acknowledged', orderId: result });
        return result;
        `, { symbol, origQty: quantity, price: String(price), orderType: 'LIMIT', timeInForce,
          orderSide: side === 'long' ? 'BUY' : 'SELL', positionSide: side.toUpperCase(),
          leverage, requiredMargin, expiresAt, attempt, marginPolicy: entryMarginPolicy }, {
          retry: false,
          beforeEval: typeof recordTiming === 'function' ? cdp => {
            trace = traceOrderLatency(cdp, { symbol, side, price, quantity });
          } : undefined,
        });
      } catch (error) {
        // A lost DevTools reply does not justify submitting again. Read the
        // exact attempt's result from the original page when it becomes usable.
        const read = () => inPage('return window.__bitbaseOrderOutcomes?.get(args.attempt) ?? null;', { attempt });
        for (let i = 0; i < 3; i++) {
          let outcome;
          try {
            outcome = await Promise.race([read(), wait(1000).then(() => null)]);
          } catch { /* original result still unknown */ }
          if (outcome?.status === 'acknowledged') return outcome.orderId;
          if (outcome?.status === 'skipped') return null;
        }
        throw error;
      } finally {
        if (trace) {
          recordTiming(trace.read());
          trace.stop();
        }
      }
    },
    async cancel(orderId) {
      if (typeof orderId !== 'string' || !/^\d+$/.test(orderId)) throw Error('Invalid Bitbase order ID');
      return inPage('await client.post(paths.ORDER_CANCEL, args); return true;', { orderId }, { retry: false });
    },
    async orderDetail(symbol, orderId) {
      if (!symbolPattern.test(symbol) || typeof orderId !== 'string' || !/^\d+$/.test(orderId))
        throw Error('Invalid Bitbase order lookup');
      return inPage(`
        const row = await client.get(paths.ORDER_DETAIL, { params: args });
        if (!row || row.symbol !== args.symbol || row.orderId !== args.orderId)
          throw Error('Bitbase order details unavailable');
        return {
          orderId: row.orderId, state: row.state, quantity: Number(row.origQty),
          filled: Number(row.executedQty), fillPrice: Number(row.avgPrice),
          createdAt: row.createdTime, updatedAt: row.updatedTime,
        };
      `, { symbol, orderId });
    },
    async orders(symbol, { history = false } = {}) {
      if (!symbolPattern.test(symbol)) throw Error('Invalid Bitbase symbol');
      return inPage(`
        const page = await client.get(args.history ? paths.ORDER_HISTORY : paths.ORDER_LIST,
          { params: { symbol: args.symbol, page: 1, size: 20 } });
        if (!Array.isArray(page?.items)) throw Error('Bitbase order list unavailable');
        return { hasMore: page.hasNext === true || Number(page.total) > page.items.length,
          rows: page.items.map(row => ({ symbol: row.symbol, orderId: row.orderId, state: row.state,
            createdAt: Number(row.createdTime), updatedAt: Number(row.updatedTime), side: row.orderSide,
            quantity: Number(row.origQty), price: Number(row.price),
            filled: Number(row.executedQty), fillPrice: Number(row.avgPrice), source: 'order_history' })) };
      `, { symbol, history });
    },
    async positions(symbol = null) {
      if (symbol !== null && !symbolPattern.test(symbol)) throw Error('Invalid Bitbase symbol');
      return inPage(`
        const rows = await client.get(paths.POSITION_LIST_ACTIVE, args.symbol ? { params: args } : {});
        if (!Array.isArray(rows)) throw Error('Unexpected Bitbase position response');
        return rows.filter(row => !args.symbol || row.symbol === args.symbol).map(row => ({
          symbol: row.symbol, side: row.positionSide, quantity: Number(row.positionSize),
          availableToClose: Number(row.availableCloseSize), entryPrice: Number(row.entryPrice),
        }));
      `, { symbol });
    },
    async closePosition({ symbol, side, quantity }) {
      if (!symbolPattern.test(symbol) || !['LONG', 'SHORT'].includes(side) ||
          !Number.isSafeInteger(quantity) || quantity < 1) throw Error('Invalid Bitbase close request');
      return inPage(`
        const rows = await client.get(paths.POSITION_LIST_ACTIVE, { params: { symbol: args.symbol } });
        if (!Array.isArray(rows)) throw Error('Unexpected Bitbase position response');
        const positions = rows.filter(row => row.symbol === args.symbol);
        if (positions.length === 0) return 'already flat';
        const row = positions[0];
        if (positions.length !== 1 || row.positionSide !== args.side ||
            Number(row.positionSize) !== args.quantity || Number(row.availableCloseSize) !== args.quantity)
          throw Error('Bitbase position changed before close');
        const acknowledged = await client.post(paths.POSITION_CLOSE_ALL, { symbol: args.symbol });
        if (acknowledged !== true) throw Error('Bitbase close acknowledgement unavailable');
        return 'acknowledged';
      `, { symbol, side, quantity }, { retry: false });
    },
  };
}
