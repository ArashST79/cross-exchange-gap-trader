import { CDP, isLbankPage, targets } from './cdp.mjs';

const histories = new Map([
  ['fills', { path: '/lbk-api/future/trading/query_his/query_trade_his', rows: 'list' }],
  ['orders', { path: '/lbk-api/future/trading/query_his/query_orders_his', rows: 'itemList' }],
]);

export function readHistoryPage(cdp, origin, kind, { timeoutMs = 120000, onReady } = {}) {
  const history = histories.get(kind);
  if (!history) throw new Error('Choose fills or orders.');
  const requests = new Set();
  const unsubscribe = [];
  let timer;
  return new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error('No matching history page arrived before timeout.')), timeoutMs);
    unsubscribe.push(cdp.on('Network.responseReceived', ({ requestId, response }) => {
      const url = new URL(response.url);
      if (url.origin === origin && url.pathname === history.path && response.status === 200) requests.add(requestId);
    }));
    unsubscribe.push(cdp.on('Network.loadingFailed', ({ requestId }) => requests.delete(requestId)));
    unsubscribe.push(cdp.on('Network.loadingFinished', async ({ requestId }) => {
      if (!requests.delete(requestId)) return;
      try {
        const { body, base64Encoded } = await cdp.send('Network.getResponseBody', { requestId });
        const reply = JSON.parse(base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body);
        const rows = reply.data?.[history.rows];
        if (Number(reply.code) !== 200 || !Array.isArray(rows)) throw new Error('LBank returned an invalid history page.');
        if (rows.some(row => !row || typeof row !== 'object' || [row.orderId, row.execId].some(
          id => typeof id === 'number' && !Number.isSafeInteger(id)))) throw new Error('Invalid history row or imprecise exchange ID.');
        resolve(rows);
      } catch (error) { reject(error); }
    }));
    cdp.send('Network.enable').then(() => onReady?.()).catch(reject);
  }).finally(() => {
    clearTimeout(timer);
    for (const off of unsubscribe) off();
  });
}

// Observe one page requested by the operator in the exchange UI.
export async function readNewEngineExecutionHistory(kind, options) {
  const pages = (await targets()).filter(tab => tab.type === 'page' && isLbankPage(tab.url) &&
    new URL(tab.url).pathname.split('/').includes('perpetual'));
  if (pages.length !== 1) throw new Error('Open exactly one LBank perpetual trading tab in the configured Chrome.');
  const page = pages[0];
  const cdp = await new CDP(page.webSocketDebuggerUrl).connect();
  try { return await readHistoryPage(cdp, new URL(page.url).origin, kind, options); }
  finally { cdp.close(); }
}
