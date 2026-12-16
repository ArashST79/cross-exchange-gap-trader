import { CdpSession } from '../bitbase/cdp-session.mjs';
import { rejectionDetails } from './rejection.mjs';

export const controlUrl = 'https://www.darkex.com/en/futures/ETHUSDT';
export function controlTabs(tabs) {
  return tabs.filter(t => t.type === 'page' && t.url === controlUrl);
}

// Execute inside the signed-in Darkex page. Only return contract and order fields.
async function webClient(action, args, handler, rejection) {
  if (location.origin !== 'https://www.darkex.com' || location.pathname !== '/en/futures/ETHUSDT') {
    throw Error('Darkex browser navigation interrupted');
  }
  let load;
  window.webpackChunk_N_E.push([[crypto.randomUUID()], {}, require => { load = require; }]);
  const { H: orders, m: market } = load(95583);
  const { qq: direction, Sl: validation } = load(43717);
  const crossMargin = load(97927).qm.Cross;
  if (direction.Open !== 1 || direction.Close !== 2 || validation.IOC !== 2 ||
      validation.GTC !== 1 || crossMargin !== 1) throw Error('Darkex web client changed');
  return handler(action, args, { load, orders, market, direction, validation, crossMargin }, rejection);
}

async function readOrCancel(action, args, { load, orders, market }) {
  const { symbol, orderId } = args;
  function unwrap(response) {
    if (response?.success !== true) throw Error('Darkex rejected ' + action);
    return response.data;
  }
  if (action === 'catalog') {
    return unwrap(await load(87404).c.getFutureList()).filter(p => p.quoteAsset === 'USDT' &&
      p.orderBookType === 'futures' && p.baseAsset + p.quoteAsset === p.symbol).map(p => ({
      symbol: p.symbol, step: p.contractSize, decimals: p.priceDecimalPlaces,
      min: Math.max(p.minQuantity, p.marketMinQuantity, p.contractSize),
      max: Math.min(p.maxQuantity || Infinity, p.marketMaxQuantity || Infinity),
      maxNotional: Math.min(p.maxNotional || Infinity, p.maxNotionalMarket || Infinity),
      minNotional: Math.max(p.minNotional || 0, p.minNotionalMarket || 0),
    }));
  }
  if (action === 'tiers') {
    return unwrap(await load(87404).c.getTier(symbol)).tiers.map(t => ({
      leverage: t.maxLeverage, notional: t.maxNotionalValue,
    }));
  }
  if (action === 'open') return unwrap(await load(92449).Q.getFutureOpenOrders()).map(o => o.orderId);
  if (action === 'account') {
    const data = unwrap(await market.orderBookInit(symbol, 'futures'));
    const account = data.futuresAccount;
    if (account.symbol !== symbol || data.ticker.s !== symbol || !Array.isArray(account.positions) ||
        !Array.isArray(data.openOrders) || !Number.isFinite(account.availableBalance)) throw Error('Unexpected account response');
    return { leverage: data.defaultLeverage, maxLeverage: data.maxLeverage,
      available: account.availableBalance, step: data.contractSize,
      positions: account.positions.map(p => ({ symbol: p.symbol, quantity: p.quantity,
        side: p.orderSide, leverage: p.leverage, margin: p.marginMode, id: p.positionId })),
      openOrders: data.openOrders.map(o => o.orderId) };
  }
  if (action === 'history' || action === 'openDetails') {
    const rows = action === 'history'
      ? unwrap(await orders.futureOrderHistory({ symbol, page: 1, pageSize: 20 })).orders
      : unwrap(await load(92449).Q.getFutureOpenOrders());
    return rows.filter(o => o.symbol === symbol).map(o => ({
      id: o.orderId, createdAt: typeof o.created === 'number' ? o.created : Date.parse(
        /(?:Z|[+-]\d\d:\d\d)$/i.test(o.created) ? o.created : o.created + 'Z'),
      side: o.side ?? o.orderSide, direction: o.orderDirection, quantity: o.quantity, price: o.price,
      filled: o.executedQuantity, average: o.averagePrice, status: o.status, canceled: Boolean(o.canceled),
      leverage: o.leverage, margin: o.marginMode,
    }));
  }
  if (action === 'cancel') {
    if (!Number.isSafeInteger(orderId) || orderId < 1) throw Error('Invalid Darkex order ID');
    unwrap(await orders.cancelFutureOpenOrder(orderId, symbol));
    return true;
  }
  throw Error('Unsupported Darkex action');
}

async function submitOrder(action, args, { orders, crossMargin, direction, validation }, rejection) {
  const { symbol, quantity, price, side } = args;
  if (!Number.isFinite(args.leverage) || args.leverage <= 0 || !['enter', 'close'].includes(action) || ![1, 2].includes(side) ||
      !Number.isFinite(quantity) || quantity <= 0) throw Error('Invalid order');
  const entry = action === 'enter';
  if (entry) {
    if (args.leverage !== 20) return { skipped: 'leverage_20x_unverified' };
    if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(args.budget) ||
        args.budget <= 0 || price * quantity > args.budget * (1 + Number.EPSILON)) return { skipped: 'browser_budget_invalid' };
    if (!Number.isFinite(args.deadline) || Date.now() > args.deadline) return { skipped: 'browser_entry_expired' };
  }
  let response;
  try {
    response = await orders.createFutureOrder(symbol, entry ? side : 3 - side,
      entry ? 1 : 2, String(quantity), entry ? String(price) : '0', entry ? crossMargin : args.margin, args.leverage,
      entry ? direction.Open : direction.Close, entry ? validation.IOC : validation.GTC);
  } catch (error) {
    // Transport failures and ambiguous replies still go to reconciliation.
    const body = error?.response?.data;
    if (body?.success !== false || error.response.status < 400 || error.response.status >= 500 ||
        !Number.isInteger(error.response.status) || error.response.status === 408) throw Error('Order outcome unknown');
    response = body;
  }
  if (response?.success === false) {
    if (response.orderId || response.data?.orderId || response.value?.orderId) throw Error('Conflicting order response');
    return { rejected: true, rejection: rejection(response) };
  }
  const id = response?.success === true ? response.data?.orderId : null;
  if (!Number.isSafeInteger(id) || id < 1) throw Error('Missing order ID');
  return { id };
}

// Build the static scripts once. An entry requires one browser evaluation
// and no account or tier request. No read-side code travels with the order.
const source = fn => fn.toString().replace(/^ +/gm, '');
const prefix = '(' + source(webClient) + ')(';
const orderSuffix = ',(' + source(submitOrder) + '),(' + source(rejectionDetails) + '))';
const readSuffix = ',(' + source(readOrCancel) + '))';
export function venueExpression(action, args) {
  return prefix + JSON.stringify(action) + ',' + JSON.stringify(args) +
    (action === 'enter' || action === 'close' ? orderSuffix : readSuffix);
}

async function connectSession(port) {
  const cdp = new CdpSession({ host: '127.0.0.1', port });
  await cdp.connect({ discover: async () => {
    const tabs = await fetch('http://127.0.0.1:' + port + '/json/list', {
      signal: AbortSignal.timeout(3000),
    }).then(response => response.json());
    const matches = controlTabs(tabs);
    if (matches.length !== 1) throw Error('Keep exactly one signed-in Darkex ETHUSDT control tab open');
    return matches;
  } });
  return cdp;
}

export async function connectVenue(port) {
  const cdp = await connectSession(port);
  return {
    call(action, args = {}) {
      return cdp.eval(venueExpression(action, args), { timeoutMs: 6000 });
    },
    close: () => cdp.close(),
  };
}

// Separate maintenance connection. The live runner never gets a settings writer.
// Changes are restricted to reviewed symbols and only to 20x, once per connection.
async function saveLeverage(action, args, { orders }, rejection) {
  if (action !== 'set20' || !/^[A-Z0-9]+USDT$/.test(args.symbol) ||
      location.pathname !== '/en/futures/ETHUSDT' || orders.updateLeverage?.length !== 2) {
    throw Error('Unexpected leverage interface');
  }
  const response = await orders.updateLeverage(args.symbol, 20);
  if (response?.success === false) return { rejected: true, rejection: rejection(response) };
  if (response?.success !== true) throw Error('Unknown leverage update outcome');
  return { ok: true };
}

export function leverageExpression(symbol) {
  return prefix + '"set20",' + JSON.stringify({ symbol }) + ',(' + source(saveLeverage) +
    '),(' + source(rejectionDetails) + '))';
}

export async function connectLeverageSetup(port, symbols) {
  const remaining = new Set(symbols);
  if (!remaining.size || remaining.size !== symbols.length ||
      symbols.some(s => typeof s !== 'string' || !/^[A-Z0-9]+USDT$/.test(s))) throw Error('Invalid settings scope');
  const cdp = await connectSession(port);
  return {
    read(action, args = {}) {
      if (!['account', 'tiers', 'open', 'catalog'].includes(action)) throw Error('Read operation required');
      return cdp.eval(venueExpression(action, args), { timeoutMs: 6000 });
    },
    save20(symbol) {
      if (!remaining.delete(symbol)) throw Error('Unapproved or duplicate leverage update');
      return cdp.eval(leverageExpression(symbol), { timeoutMs: 6000 });
    },
    close: () => cdp.close(),
  };
}
