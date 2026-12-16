import { setTimeout as delay } from 'node:timers/promises';
import { CdpSession } from '../bitbase/cdp-session.mjs';

const futuresOrigin = 'https://www.darkex.com/en/futures/';
const limitPriceHook = 'futures-order-form-limit-price-input';
const limitSizeHook = 'futures-order-form-limit-size-input';
const submitHook = side => 'futures-order-form-limit-submit-button-' + side;
const sideLabel = side => {
  if (side === 'buy') return 'Long';
  if (side === 'sell') return 'Short';
  throw Error('Unsupported Darkex order side');
};
const confirmHook = 'futures-order-confirm-modal-confirm-button';

export async function connectDarkex(port = 18802, symbol = 'ETHUSDT') {
  if (!/^[A-Z0-9]+USDT$/.test(symbol)) throw Error('Invalid Darkex perpetual symbol');
  const url = futuresOrigin + symbol;
  const baseAsset = symbol.slice(0, -4);
  const cdp = new CdpSession({ host: '127.0.0.1', port });
  await cdp.connect({ discover: async () => {
    const response = await fetch('http://127.0.0.1:' + port + '/json/list', {
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) throw Error('Chrome discovery returned HTTP ' + response.status);
    const tabs = (await response.json()).filter(page => page.type === 'page' && page.url === url);
    if (tabs.length !== 1) throw Error('Open exactly one ' + symbol + ' futures tab in dedicated Darkex Chrome.');
    return tabs;
  } });

  try {
    let currentUrl;
    for (let attempt = 0; attempt < 30; attempt++) {
      currentUrl = await cdp.eval('location.href');
      if (currentUrl === url) break;
      await delay(200);
    }
    if (currentUrl !== url) throw Error('Darkex did not open the requested ' + symbol + ' page');
  } catch (error) {
    cdp.close();
    throw error;
  }
  async function page(fn, ...args) {
    return cdp.eval(`(() => {
      if (location.href !== ${JSON.stringify(url)}) throw Error('Darkex tab navigated away');
      const visible = e => Boolean(e?.getBoundingClientRect().width);
      const buttons = () => [...document.querySelectorAll('button')].filter(visible);
      const spans = () => [...document.querySelectorAll('span')].filter(visible);
      const hook = name => [...document.querySelectorAll('[data-e2e]')]
        .find(e => visible(e) && e.dataset.e2e === name);
      const text = e => e.innerText.trim().replaceAll(',', '');
      const ancestors = e => {
        const nodes = [];
        for (let i=0; e && i<6; i++, e=e.parentElement) nodes.push(e);
        return nodes;
      };
      return (${fn})(...${JSON.stringify(args)});
    })()`);
  }

  async function snapshotAccount() {
    const requests = new Set();
    let resolve;
    const snapshot = new Promise(done => { resolve = done; });
    const stopResponse = cdp.on('Network.responseReceived', ({ requestId, response }) => {
      if (response.status === 200 && response.url.split('?')[0] ===
          'https://api-orderbook-1.darkex.com/orderbook/futures/init') requests.add(requestId);
    });
    const stopBody = cdp.on('Network.loadingFinished', async ({ requestId }) => {
      if (!requests.has(requestId)) return;
      try {
        const { body } = await cdp.send('Network.getResponseBody', { requestId });
        const { data } = JSON.parse(body);
        if (!Array.isArray(data?.futuresAccount?.positions) || !Array.isArray(data?.openOrders)) return;
        const contractSize = Number(data.contractSize);
        if (!Number.isFinite(contractSize) || contractSize <= 0) return;
        resolve({
          positions: data.futuresAccount.positions.length, openOrders: data.openOrders.length,
          contractSize, maxLeverage: Number(data.maxLeverage),
          symbol,
        });
      } catch {
        // Wait for another initialization response or the timeout.
      }
    });
    const timer = setTimeout(() => resolve(null), 12000);
    try {
      await cdp.send('Network.enable');
      await page(() => true);
      await cdp.send('Page.reload');
      const result = await snapshot;
      if (!result) throw Error('Darkex account state could not be verified');
      return result;
    } finally {
      clearTimeout(timer);
      stopResponse();
      stopBody();
    }
  }

  return {
    close: () => cdp.close(),
    snapshot: snapshotAccount,
    settings: () => page(() => {
      const labels = buttons().map(text);
      return { margin: labels.find(label => label === 'Cross' || label === 'Isolated'),
        leverage: labels.find(label => /^\d+x$/.test(label)) };
    }),
    async account() {
      const { positions, openOrders } = await snapshotAccount();
      return { positions, openOrders };
    },
    ready: (side = 'buy') => page((priceHook, sizeHook, buttonHook) =>
      ['Isolated', '1x'].every(label => buttons().some(e => text(e) === label)) &&
      [priceHook, sizeHook, buttonHook].every(name => hook(name)), limitPriceHook, limitSizeHook, submitHook(side)),
    async submit({ price, quantity, side = 'buy', priceDecimals = 2, quantityDecimals = 3 }) {
      const direction = sideLabel(side);
      const priceText = price.toFixed(priceDecimals), quantityText = quantity.toFixed(quantityDecimals);
      if (Number(priceText) !== price || Number(quantityText) !== quantity || quantity <= 0 || price <= 0) {
        throw Error('Order values do not match the confirmed Darkex precision');
      }
      await page((priceName, sizeName, buyName, priceText, quantityText) => {
        const [priceInput, sizeInput, buy] = [priceName, sizeName, buyName].map(hook);
        if (!priceInput || !sizeInput || !buy ||
            !['Isolated', '1x'].every(label => buttons().some(e => text(e) === label))) throw Error('Order form changed');
        const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        for (const [field, value] of [[priceInput, priceText], [sizeInput, quantityText]]) {
          field.focus();
          set.call(field, value);
          field.dispatchEvent(new Event('input', { bubbles: true }));
          field.blur();
        }
        if (Number(priceInput.value) !== Number(priceText) || Number(sizeInput.value) !== Number(quantityText) ||
            buy.disabled) throw Error('Darkex rejected the form inputs');
        buy.click();
      }, limitPriceHook, limitSizeHook, submitHook(side), priceText, quantityText);
      await delay(250);
      return page((confirmName, priceText, quantityText, symbol, baseAsset, direction) => {
        const confirm = hook(confirmName);
        if (!confirm || confirm.disabled || !ancestors(confirm).some(e =>
          ['Open ' + direction + ' ' + symbol, 'Isolated 1x', priceText + ' USDT', quantityText + ' ' + baseAsset].every(value => text(e).includes(value)))) {
          throw Error('Exact limit order confirmation could not be verified');
        }
        const clickedAt = performance.now();
        confirm.click();
        return clickedAt;
      }, confirmHook, priceText, quantityText, symbol, baseAsset, direction);
    },
    tabs: () => page(() => {
      const count = label => {
        const found = spans().map(text).find(value => value === label || value.startsWith(label + ' ('));
        if (!found) throw Error('Darkex account tab unavailable: ' + label);
        return Number(found.match(/\((\d+)\)$/)?.[1] ?? 0);
      };
      return { positions: count('Positions'), openOrders: count('Open Orders'), observedAt: performance.now() };
    }),
    async cancel({ price, quantity, side = 'buy', priceDecimals = 2, quantityDecimals = 3 }) {
      const direction = sideLabel(side);
      await page(() => {
        const tab = spans().find(e => /^Open Orders \(1\)$/.test(text(e)));
        if (!tab) throw Error('Expected exactly one open order');
        tab.click();
      });
      await delay(250);
      return page((price, quantity, symbol, direction) => {
        const matches = buttons().filter(e => text(e) === 'Cancel' && ancestors(e).some(row =>
          [symbol, direction, '0 / ' + quantity, price, 'Limit'].every(value => text(row).includes(value))));
        if (matches.length !== 1) throw Error('Exact unfilled Darkex order could not be identified');
        const clickedAt = performance.now();
        matches[0].click();
        return clickedAt;
      }, price.toFixed(priceDecimals), quantity.toFixed(quantityDecimals), symbol, direction);
    },
    closeLong(quantity) { return this.closePosition({ quantity, side: 'buy' }); },
    async closePosition({ quantity, side, quantityDecimals = 3 }) {
      const direction = sideLabel(side);
      await page(() => {
        const tab = spans().find(e => text(e) === 'Positions (1)');
        if (!tab) throw Error('Expected exactly one open position');
        tab.click();
      });
      await delay(250);
      await page((quantity, symbol, baseAsset, direction) => {
        const matches = buttons().filter(e => text(e) === 'Market' && ancestors(e).some(row =>
          [symbol, direction, '1x', quantity + ' ' + baseAsset, 'Isolated'].every(value => text(row).includes(value))));
        if (matches.length !== 1) throw Error('Exact Darkex position could not be identified');
        const clickedAt = performance.now();
        matches[0].click();
        return clickedAt;
      }, quantity.toFixed(quantityDecimals), symbol, baseAsset, direction);
      return page((symbol, direction) => {
        const matches = buttons().filter(e => text(e) === 'Confirm' && ancestors(e).slice(0, 4).some(row =>
          text(row).includes('fully close the ' + symbol + ' Perp ' + direction + ' 1x position at market price')));
        if (matches.length !== 1 || matches[0].disabled) throw Error('Exact market close confirmation unavailable');
        const clickedAt = performance.now();
        matches[0].click();
        return clickedAt;
      }, symbol, direction);
    },
  };
}
