import { connectBitbase } from './cdp-session.mjs';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { traceOrderLatency } from './order-latency.mjs';
import { entryMarginPolicy } from './entry-sizing.mjs';
export { sizeEntry } from './entry-sizing.mjs';
import { createOrderUpdates } from './order-updates.mjs';
const symbolPattern = /^[a-z0-9]+_usdt$/;
const readShownMargin = String.raw`lines => {
  const index = lines.indexOf('Available');
  const match = index < 0 ? null : lines[index + 1]?.match(/^([\d,.]+)\s*USDT$/);
  return match ? Number(match[1].replaceAll(',', '')) : null;
}`;
const readShownLeverage = String.raw`(() => {
  const buttons = [...document.querySelectorAll('button[class*="orderForm_btn-control"]')]
    .filter(button => button.offsetWidth && /^\d+X$/i.test(button.innerText.trim()));
  return buttons.length === 1 ? Number.parseInt(buttons[0].innerText, 10) : null;
})()`;

// Browser session: connect() attaches a child debugger session on the existing
// tab. Plain page-target attachment tests fine on a fresh tab, but hangs on this
// long-lived trading tab (see docs/bitbase.md).
const createSession = ({ port, onConnect } = {}) => {
  let current = null, connecting = null;
  return {
    async run(fn) {
      if (!current || !current.connected) {
        connecting ??= connectBitbase({ port }).then(async cdp => {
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

export function createBitbaseAdapter({ port = Number(process.env.BITBASE_CDP_PORT ?? 18800), browserSession } = {}) {
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw Error('Invalid Bitbase CDP port');
  const orderUpdates = createOrderUpdates();
  const session = browserSession ?? createSession({
    port,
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
    status: async () => {
      const result = await inPage(`
      const tabSymbol = location.pathname.split('/').at(-1);
      const observedAt = Date.now();
      const open = await client.get('/fapi/trade/v1/order/list', { params: { symbol: tabSymbol, page: 1, size: 100 } });
      const balance = await client.get('/fapi/user/v1/compat/balance/list');
      const active = await client.get('/fapi/user/v1/position/list/active');
      const revision = window.__bitbaseLeverageRevision ?? 0;
      const [lev, mode, identity] = await Promise.all([
        client.get(paths.POSITION_LEVERAGE_LIST).catch(() => null),
        client.get(paths.LEVERAGE_MODE).catch(() => null),
        client.get('/fapi/user/v1/account/info').catch(() => null),
      ]);
      // Ignore a poll that raced a completed change or a newer account poll.
      if (revision !== (window.__bitbaseLeverageRevision ?? 0) || window.__bitbaseMarginSnapshot?.at > observedAt)
        throw Error('Bitbase account refresh superseded');
      const uid = identity?.accountId;
      const accountUid = (typeof uid === 'string' || Number.isSafeInteger(uid)) && /^[1-9][0-9]*$/.test(String(uid)) ? String(uid) : null;
      const usdt = Array.isArray(balance) ? balance.find(b => String(b.coin).toLowerCase() === 'usdt') : null;
      const rows = Array.isArray(open?.items) ? open.items : [];
      const setting = (Array.isArray(lev) ? lev : []).find(r => r.symbol === tabSymbol);
      const walletBalance = usdt ? Number(usdt.walletBalance) : null;
      const availableMargin = usdt ? walletBalance - Number(usdt.openOrderMarginFrozen || 0) : null;
      const snapshot = { availableMargin, at: observedAt, mode: Number(mode?.leverageMode), accountUid,
        settings: Array.isArray(lev) ? lev.filter(row => !row.welfareAccount).map(row =>
          ({ symbol: row.symbol, positionSide: row.positionSide, leverage: Number(row.leverage) })) : null };
      window.__bitbaseMarginSnapshot = snapshot;
      return {
        snapshot,
        symbol: tabSymbol,
        availableMargin,
        walletBalance,
        orderPanelAvailableMargin: (${readShownMargin})(document.body.innerText.split('\\n').map(line => line.trim())),
        leverage: Number(setting?.leverage) > 0 ? Number(setting.leverage) : ${readShownLeverage},
        positions: Array.isArray(active) ? active.length : NaN,
        openOrders: rows.filter(r => ['NEW', 'PARTIALLY_FILLED'].includes(r.state)).length,
        reconnecting: false,
      };
      `);
      const { snapshot, ...account } = result;
      // The private settings cache is not part of the public dashboard payload.
      Object.defineProperty(account, 'leverageSnapshot', { value: snapshot });
      return account;
    },
    markets: () => inPage(`
      const data = await client.get(paths.SYMBOL_CONFIG_LIST.replace('/market/', '/market/'));
      const symbols = Array.isArray(data) ? data : data?.symbols;
      if (!Array.isArray(symbols)) throw Error('Bitbase symbol catalog unavailable');
      return symbols.filter(row => /^[a-z0-9]+_usdt$/.test(row.symbol)).map(row => ({
        symbol: row.symbol, contractSize: Number(row.contractSize), minQty: Number(row.minQty),
        minNotional: Number(row.minNotional), maxNotional: Number(row.maxNotional),
        priceTick: Number(row.minStepPrice), tradeSwitch: row.tradeSwitch, openSwitch: row.openSwitch, state: row.state,
        defaultLeverage: Number(row.initLeverage),
      }));
    `),
    researchAccountUid: () => inPage(`
      const { accountId } = await client.get('/fapi/user/v1/account/info');
      const id = String(accountId);
      return /^(?:[1-9][0-9]*)$/.test(id) &&
        (typeof accountId === 'string' || Number.isSafeInteger(accountId)) ? id : null;
    `),
    leverageBrackets: () => inPage(`
      const rows = await client.get('/fapi/user/v1/leverage/bracket/list');
      if (!Array.isArray(rows)) throw Error('Bitbase leverage brackets unavailable');
      return rows.filter(row => Array.isArray(row.leverageBrackets)).map(row => [row.symbol,
        row.leverageBrackets.map(tier => ({
          minLeverage: Number(tier.minLeverage), maxLeverage: Number(tier.maxLeverage),
          maxNotional: Number(tier.maxNominalValue),
        }))]);
    `),
    // Background work only. No retries after a failed or ambiguous write.
    async adjustLeverage({ symbol, positionSide, leverage, accountUid, mode }) {
      if (!symbolPattern.test(symbol) || !Number.isSafeInteger(leverage) || leverage < 1 ||
          !/^[1-9][0-9]*$/.test(accountUid) ||
          !(mode === 2 ? positionSide === 'BOTH' : mode === 1 && ['LONG', 'SHORT'].includes(positionSide)))
        throw Error('Invalid Bitbase leverage adjustment');
      return inPage(`
        const { symbol, positionSide, leverage, accountUid, mode } = args;
        const snapshot = window.__bitbaseMarginSnapshot;
        if (paths.POSITION_UPDATE_LV !== '/user/v1/position/adjust-leverage' ||
            paths.POSITION_LEVERAGE_LIST !== '/user/v1/position/leverage/list' ||
            !snapshot || Date.now() - snapshot.at > 15000 || snapshot.accountUid !== accountUid ||
            snapshot.mode !== mode || !Array.isArray(snapshot.settings)) return 'unavailable';
        const lines = document.body.innerText.split('\\n').map(line => line.trim());
        if (lines.includes('Reconnecting...')) return 'busy';
        try {
          await client.post(paths.POSITION_UPDATE_LV, { symbol, positionSide, leverage });
          const rows = await client.get(paths.POSITION_LEVERAGE_LIST, { params: { symbol } });
          const settings = rows.filter(r => r.symbol === symbol && !r.welfareAccount);
          const sides = positionSide === 'BOTH' ? ['LONG', 'SHORT'] : [positionSide];
          if (!sides.every(side => settings.some(r => (r.positionSide === side || r.positionSide === 'BOTH') &&
              Number(r.leverage) === leverage))) return 'unverified';
          const current = window.__bitbaseMarginSnapshot;
          if (current?.accountUid !== accountUid || !Array.isArray(current.settings)) return 'unverified';
          current.settings = current.settings.filter(r => r.symbol !== symbol).concat(settings.map(r =>
            ({ symbol, positionSide: r.positionSide, leverage: Number(r.leverage) })));
          return 'verified';
        } catch (error) {
          const detail = error?.response?.data ?? error?.error ?? error;
          const message = String(detail?.message ?? detail?.msg ?? '');
          if (/risk control|temporarily banned/i.test(message)) return 'venue_risk_control';
          if (error?.response?.status === 429 || /rate limit|too many requests/i.test(message)) return 'rate_limited';
          return 'unverified';
        } finally {
          window.__bitbaseLeverageRevision = (window.__bitbaseLeverageRevision ?? 0) + 1;
        }
      `, { symbol, positionSide, leverage, accountUid, mode }, { retry: false });
    },
    async limitEntry({ symbol, side, price, quantity, leverage, defaultLeverage, accountUid, requiredMargin, expiresAt, recordTiming, recordSkip, timeInForce = 'GTC' }) {
      if (!symbolPattern.test(symbol) || !['long', 'short'].includes(side) ||
          !Number.isFinite(price) || price <= 0 || !Number.isSafeInteger(quantity) || quantity < 1 ||
          !(Number.isFinite(leverage) && leverage > 0) || !(Number.isFinite(requiredMargin) && requiredMargin > 0) ||
          !Number.isFinite(expiresAt) || !['GTC', 'IOC'].includes(timeInForce))
        throw Error('Invalid Bitbase limit entry');
      const attempt = randomUUID();
      let trace, evalRequestedAt;
      const reportSkip = outcome => recordSkip?.(outcome.reason, outcome.expiry && {
        evalRequestedAt, ...outcome.expiry,
      });
      try {
        const result = await inPage(`
        const { leverage, defaultLeverage, accountUid, requiredMargin, expiresAt, attempt, marginPolicy, ...order } = args;
        const evalStartedAt = Date.now();
        const outcomes = window.__bitbaseOrderOutcomes ??= new Map();
        while (outcomes.size >= 50) outcomes.delete(outcomes.keys().next().value);
        const skip = (reason, stage) => {
          const outcome = { status: 'skipped', reason };
          if (stage) outcome.expiry = { stage, evalStartedAt, checkedAt: Date.now(), visibility: document.visibilityState };
          outcomes.set(attempt, outcome);
          return outcome;
        };
        if (Date.now() > expiresAt) return skip('browser_entry_expired', 'before_checks');
        const lines = document.body.innerText.split('\\n').map(line => line.trim());
        const margin = window.__bitbaseMarginSnapshot;
        const available = margin && Date.now() - margin.at <= 15_000 ? margin.availableMargin : null;
        if (!accountUid || margin?.accountUid !== accountUid) return skip('browser_account_changed');
        if (!Array.isArray(margin.settings)) return skip('venue_leverage_unverified');
        const configured = margin.settings.find(r => r.symbol === order.symbol &&
          (r.positionSide === order.positionSide || r.positionSide === 'BOTH'));
        if ((configured?.leverage ?? defaultLeverage) !== leverage) return skip('browser_leverage_mismatch');
        const tabSymbol = location.pathname.split('/').at(-1);
        const shown = tabSymbol === order.symbol ? ${readShownLeverage} : null;
        if (lines.includes('Reconnecting...')) return skip('browser_reconnecting');
        if (tabSymbol === order.symbol && shown === null) return skip('browser_leverage_unavailable');
        if (tabSymbol === order.symbol && shown !== leverage) return skip('browser_leverage_mismatch');
        if (!Number.isFinite(available)) return skip('browser_wallet_margin_unavailable_or_stale');
        if (!(available * marginPolicy.maxFraction >= requiredMargin))
          return skip('browser_margin_budget_insufficient');
        if (Date.now() > expiresAt) return skip('browser_entry_expired', 'after_checks');
        outcomes.set(attempt, { status: 'pending' });
        let result;
        try {
          result = await client.post(paths.ORDER_CREATE, order, {});
        } catch (error) {
          const detail = error?.response?.data ?? error;
          const code = detail?.code ?? detail?.errorCode;
          const message = detail?.message ?? detail?.msg;
          if (typeof message === 'string' &&
              message.trim() === 'The current user triggers risk control, and your operation has been temporarily banned') {
            return skip('venue_risk_control');
          }
          if (typeof message === 'string' &&
              message.trim() === 'Exceeds the maximum amount under this leverage ratio') {
            return skip('venue_leverage_limit');
          }
          const summary = [code, message].filter(value =>
            typeof value === 'string' || typeof value === 'number').join(' ').slice(0, 160);
          throw Error('Bitbase entry submission failed' + (summary ? ': ' + summary : ''));
        }
        if (typeof result !== 'string' || !/^\\d+$/.test(result)) throw Error('Bitbase order ID unavailable');
        outcomes.set(attempt, { status: 'acknowledged', orderId: result });
        return result;
        `, { symbol, origQty: quantity, price: String(price), orderType: 'LIMIT', timeInForce,
          orderSide: side === 'long' ? 'BUY' : 'SELL', positionSide: side.toUpperCase(),
          leverage, defaultLeverage, accountUid, requiredMargin, expiresAt, attempt, marginPolicy: entryMarginPolicy }, {
          retry: false,
          beforeEval: cdp => {
            if (typeof recordTiming === 'function') trace = traceOrderLatency(cdp, { symbol, side, price, quantity });
            evalRequestedAt = Date.now();
          },
        });
        if (result?.status === 'skipped') {
          reportSkip(result);
          return null;
        }
        return result;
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
          if (outcome?.status === 'skipped') {
            reportSkip(outcome);
            return null;
          }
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
