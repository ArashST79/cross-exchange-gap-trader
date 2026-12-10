// Weex futures adapter driven through the signed-in browser tab.
//
// The venue's own fetches carry X-SIG = md5("weex" + ts + vs + terminalType +
// appVersion + terminalCode) plus a session U-TOKEN. Neither is secret: both are
// readable from any request the page makes, so the adapter re-signs calls in the
// page instead of holding API keys.
//
// The page is reloaded once per session to harvest that attestation; it is not
// navigated afterwards.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { ContractMap } from './contracts.mjs';

const ORIGIN = 'https://www.weex.com';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const GATEWAY = 'https://http-gateway2.janapw.com';
const APP_VERSION = '2.0.2';
const symbolPattern = /^[A-Z0-9]+-?USDT$/;
const isTradeUrl = url => { try { const u = new URL(url); return u.origin === ORIGIN && u.pathname.startsWith('/futures/'); } catch { return false; } };

const MD5 = `(function(){function m(s){function r(n,c){return n<<c|n>>>32-c}function a(x,y){var b=(x&65535)+(y&65535);return((x>>16)+(y>>16)+(b>>16)&65535)<<16|b&65535}
var hx='0123456789abcdef';function t(n){var s='';for(var i=0;i<4;i++)s+=hx.charAt(n>>i*8+4&15)+hx.charAt(n>>i*8&15);return s}
var bs=[];for(var i=0;i<s.length;i++){var c=s.charCodeAt(i);if(c<128)bs.push(c);else if(c<2048){bs.push(192|c>>6,128|c&63)}else{bs.push(224|c>>12,128|c>>6&63,128|c&63)}}
var bl=bs.length*8;bs.push(128);while(bs.length%64!=56)bs.push(0);for(var i=0;i<8;i++)bs.push(Math.floor(bl/2**(i*8))&255);
var h0=1732584193,h1=-271733879,h2=-1732584194,h3=271733878;
for(var o=0;o<bs.length;o+=64){var w=[];for(var i=0;i<16;i++)w.push(bs[o+i*4]|bs[o+i*4+1]<<8|bs[o+i*4+2]<<16|bs[o+i*4+3]<<24);
var A=h0,B=h1,C=h2,D=h3,F,k;for(var i=0;i<64;i++){if(i<16){F=B&C|~B&D;k=i}else if(i<32){F=D&B|~D&C;k=5*i+1&15}else if(i<48){F=B^C^D;k=3*i+5&15}else{F=C^(B|~D);k=7*i&15}
var tmp=D;D=C;C=B;B=a(B,r(a(a(A,F),a(w[k],T[i])),S[i]));A=tmp}h0=a(h0,A);h1=a(h1,B);h2=a(h2,C);h3=a(h3,D)}
return t(h0)+t(h1)+t(h2)+t(h3)}var S=[7,12,17,22,7,12,17,22,7,12,17,22,7,12,17,22,5,9,14,20,5,9,14,20,5,9,14,20,5,9,14,20,4,11,16,23,4,11,16,23,4,11,16,23,4,11,16,23,6,10,15,21,6,10,15,21,6,10,15,21,6,10,15,21];
var T=[];for(var i=0;i<64;i++)T.push(Math.floor(Math.abs(Math.sin(i+1))*4294967296));return m})()`;

export function createWeexAdapter({ port = Number(process.env.WEEX_CDP_PORT ?? 18800), directory = 'journals/weex', bridge = null } = {}) {
  const contracts = new ContractMap(join(directory, 'contracts.json'));
  let socket, messageId = 0;
  const pending = new Map();
  let attestation; // { vs, terminalCode, token }
  let attestedAt = 0;
  const listeners = [];

  async function target() {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) });
    if (!response.ok) throw Error('cdp_discovery_http_' + response.status);
    const page = (await response.json()).find(t => t.type === 'page' && isTradeUrl(t.url));
    if (!page) throw Error('weex_trade_tab_missing');
    return page;
  }

  function connect() {
    return new Promise(async (resolve, reject) => {
      const page = await target().catch(reject);
      if (!page) return;
      const ws = new WebSocket(page.webSocketDebuggerUrl);
      const timer = setTimeout(() => reject(Error('cdp_connect_timeout')), 5000);
      ws.addEventListener('open', () => { clearTimeout(timer); socket = ws; resolve(); });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(Error('cdp_connect_failed')); });
      ws.addEventListener('close', () => { socket = null; attestation = null; });
      ws.addEventListener('message', event => {
        const message = JSON.parse(event.data);
        if (message.id && pending.has(message.id)) { pending.get(message.id)(message); pending.delete(message.id); }
        for (const listener of listeners) if (message.method === listener.event) listener.handler(message.params);
      });
    });
  }

  async function ensure() { if (!socket) await connect(); }
  async function send(method, params = {}, timeoutMs = 15000) {
    await ensure();
    const id = ++messageId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(Error('cdp_timeout')); }, timeoutMs);
      pending.set(id, message => { clearTimeout(timer); resolve(message); });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }

  // Harvest headers from the page's own traffic after one reload.
  async function attest(attempt = 0) {
    if (attestation) return attestation;
    await ensure();
    await send('Network.enable');
    let settle, wsUrl = '';
    const found = new Promise(resolve => { settle = resolve; });
    const onMessage = event => {
      const message = JSON.parse(event.data);
      if (message.method === 'Network.webSocketCreated' && !wsUrl)
        wsUrl = String(message.params.url);
      if (message.method !== 'Network.requestWillBeSent') return;
      const headers = message.params.request.headers ?? {};
      if (headers['X-SIG'] && headers['U-TOKEN'])
        settle({ vs: headers.vs, terminalCode: headers.terminalCode, token: headers['U-TOKEN'], wsUrl });
    };
    socket.addEventListener('message', onMessage);
    send('Page.reload', {}).catch(() => {});
    const timeout = setTimeout(() => settle(null), 20000);
    const value = await found;
    clearTimeout(timeout);
    socket.removeEventListener('message', onMessage);
    if (!value) {
      if (attempt < 2) { await new Promise(r => setTimeout(r, 600)); return attest(attempt + 1); }
      throw Error('weex_attestation_missing');
    }
    attestation = value;
    return attestation;
  }

  // Every call runs in the page: origin, origin-locked CORS and signature stay there.
  async function inPage(body, args = {}, { retry = true, attempt = 0 } = {}) {
    await ensure();
    const { vs, terminalCode, token } = await attest();
    const expression = `(async () => {
      const md5 = ${MD5};
      const args = ${JSON.stringify(args)};
      const vs = ${JSON.stringify(vs)}, terminalCode = ${JSON.stringify(terminalCode)}, token = ${JSON.stringify(token)};
      const call = async (path, body, method = 'POST') => {
        const ts = Date.now().toString();
        const response = await fetch(${JSON.stringify(GATEWAY)} + path, { method,
          headers: { 'Content-Type': 'application/json;charset=utf-8', 'X-Origin': location.origin,
            terminaltype: '1', vs, appVersion: ${JSON.stringify(APP_VERSION)}, bundleid: '',
            'X-TIMESTAMP': ts, 'X-SIG': md5('weex' + ts + vs + '1' + ${JSON.stringify(APP_VERSION)} + terminalCode),
            terminalCode, 'U-TOKEN': token, language: 'en_US', locale: 'en_US', traceId: crypto.randomUUID() },
          ...(method === 'GET' ? {} : { body: JSON.stringify(body ?? {}) }) });
        const text = await response.text();
        let payload = null;
        try { payload = JSON.parse(text); } catch { throw Error('weex_bad_json_' + response.status); }
        if (response.status === 401 || payload.code === 'GLOBAL_SESSION_EXPIRED') {
          throw Error('weex_session_expired');
        }
        return payload;
      };
      ${body}
    })()`;
    const message = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    const result = message.result;
    if (result?.exceptionDetails) {
      const text = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text;
      if (String(text).includes('weex_session_expired')) attestation = null;
      if (retry && /weex_session_expired|cdp_timeout|Failed to fetch|NetworkError/.test(String(text))) {
        // A stale attestation shows up as a fetch failure, so force a fresh one.
        attestation = null;
        await sleep(400);
        return inPage(body, args, { retry: false });
      }
      throw Error(String(text).split('\n')[0]);
    }
    const value = result?.result?.value;
    if (value === undefined) throw Error('weex_empty_result');
    if (typeof value !== 'string') return value;
    try { return JSON.parse(value); } catch { return value; }
  }

  const money = value => Number(value);

  // Fast path: the page holds a socket to us, so an API call is one local write
  // plus the venue round trip instead of a CDP evaluation.
  async function request(path, body = {}, method = 'POST') {
    if (bridge?.ready) {
      const message = await bridge.call(path, body, method);
      if (message.status === 401) { attestation = null; throw Error('weex_session_expired'); }
      if (!message.text) throw Error('weex_empty_result');
      let payload = null;
      try { payload = JSON.parse(message.text); } catch { throw Error('weex_bad_json_' + message.status); }
      return payload;
    }
    return inPage(`return JSON.stringify(await call(${JSON.stringify(path)}, args.body, args.method))`,
      { body, method }, { retry: false });
  }

  // Their edge answers the CORS preflight slowly and sometimes with 521. Firing
  // it early (in parallel with sizing) means the real order skips that wait.
  async function warm(path) {
    return inPage(`return fetch(${JSON.stringify('https://http-gateway2.janapw.com')} + ${JSON.stringify(path)}, {
      method: 'OPTIONS',
      headers: { 'X-Origin': location.origin, terminaltype: '1', vs: 'warm', appVersion: '2.0.2', bundleid: '',
        'X-TIMESTAMP': '0', 'X-SIG': 'warm', terminalCode: 'warm', 'U-TOKEN': 'warm', language: 'en_US',
        locale: 'en_US', traceId: 'warm' } }).then(r => r.status).catch(() => 0)`, {}, { retry: false });
  }

  async function installBridge() {
    if (!bridge) return false;
    const { vs, terminalCode, token } = await attest();
    await send('Page.enable');
    await send('Page.addScriptToEvaluateOnNewDocument', { source: bridge.script({ vs, terminalCode, token }) });
    const deadline = Date.now() + 10000;
    while (!bridge.ready && Date.now() < deadline) await sleep(120);
    return bridge.ready;
  }

  return {
    async status() {
      const state = await inPage(`
        const [pnl, active] = await Promise.all([
          call('/api/v1/private/contract/assets/pnl/summary', {}),
          call('/api/v1/private/order/getActiveOrderPage2', { pageSize: 100, pageNo: 1 }),
        ]);
        return JSON.stringify({ pnl, active });`, {}, { retry: false });
      const balance = money(state?.pnl?.data?.accountBalance);
      const orders = state?.active?.data?.dataList ?? [];
      const positions = new Set(orders.filter(o => o.status === 'PARTIALLY_FILLED').map(o => o.contractId));
      return { venue: 'weex', availableMargin: Number.isFinite(balance) ? balance : NaN,
        walletBalance: Number.isFinite(balance) ? balance : NaN, positions: positions.size,
        openOrders: orders.length, reconnecting: !socket, accountUid: null,
        openOrderMarginFrozen: 0, leverage: NaN };
    },

    async positions() {
      const payload = await inPage(`
        const page = await call('/api/v1/private/account/v1/getHistoryPositionPage', { pageSize: 20, pageNo: 1 });
        return JSON.stringify(page);`, {}, { retry: false });
      const rows = payload?.data?.dataList ?? payload?.data?.list ?? [];
      return rows.filter(row => row.status === 'OPEN' || Number(row.positionSize) > 0).map(row => ({
        contractId: String(row.contractId ?? ''), symbol: row.contractSymbol ?? null,
        side: row.positionSide ?? row.side, quantity: money(row.positionSize ?? row.size ?? 0),
        entryPrice: money(row.avgOpenPrice ?? row.openPrice ?? 0),
      }));
    },

    // The whole catalogue arrives in one signed call: symbol, tick, size step,
    // min/max size, fees and per-notional leverage tiers. It also feeds the
    // contract map so later orders can address a contract by symbol.
    async markets() {
      const payload = await inPage(`
        const meta = await call('/api/v1/public/meta/getContractMetaData', null, 'GET');
        return JSON.stringify((meta.data?.contractList ?? []).map(row => ({
          contractId: String(row.ci), symbol: row.dcn ?? row.cn?.replace('/', ''),
          tick: Number(row.ts), step: Number(row.ss), minSize: Number(row.mos), maxSize: Number(row.mxos),
          takerFeeRate: Number(row.tfr), makerFeeRate: Number(row.mfr),
          tiers: (row.rl ?? []).map(t => ({ maxLeverage: Number(t.ml), start: Number(t.s), end: Number(t.e) })),
        })));`, {}, { retry: false });
      const rows = Array.isArray(payload) ? payload : [];
      for (const row of rows) if (row.symbol && row.contractId) await contracts.learn(row.symbol, row.contractId).catch(() => {});
      this.catalogue = rows;
      return rows;
    },

    async contract(symbol) {
      const key = String(symbol).toUpperCase().replace(/[^A-Z0-9]/g, '');
      const rows = this.catalogue ?? await this.markets();
      const row = rows.find(entry => String(entry.symbol).toUpperCase() === key);
      if (!row) throw Error('contract_unknown: ' + symbol);
      return row;
    },

    async rules(symbol) {
      const row = await this.contract(symbol);
      const price = await this.markPrice(row.contractId);
      const best = row.tiers?.[0];
      return { symbol: row.symbol, contractId: row.contractId, price, tradeable: price > 0,
        contractSize: 1, minQty: row.minSize, minNotional: row.minSize * price, maxNotional: row.tiers?.at(-1)?.end,
        maxLeverage: best?.maxLeverage, leverageMaxNotional: best?.end,
        takerFeeRate: row.takerFeeRate, makerFeeRate: row.makerFeeRate, tick: row.tick };
    },

    async markPrice(contractId) {
      const payload = await inPage(`
        const latest = await call('/api/v1/public/quote/v1/kline/latest?contractId=' + encodeURIComponent(args.contractId) + '&interval=1m', null, 'GET');
        return JSON.stringify(latest);`, { contractId });
      const row = payload?.data?.dataList?.[0];
      return row ? money(row[3] ?? row[1]) : 0;
    },

    async adjustLeverage({ symbol, leverage }) {
      const contractId = contracts.id(symbol);
      // The venue wants integer long/short leverage, not a single value.
      const payload = await inPage(`
        const result = await call('/api/v1/private/account/updateLeverageSetting',
          { contractId: args.contractId, longLeverage: args.leverage, shortLeverage: args.leverage,
            marginMode: 'SHARED', separatedMode: 'COMBINED' });
        return JSON.stringify(result);`, { contractId, leverage });
      if (payload?.code === 'SUCCESS') return 'verified';
      if (/RISK|ÃƒÆ’Ã‚Â©Ãƒâ€šÃ‚Â£Ãƒâ€¦Ã‚Â½ÃƒÆ’Ã‚Â©ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢Ãƒâ€šÃ‚Â©|ÃƒÆ’Ã‚Â§Ãƒâ€šÃ‚Â¦Ãƒâ€šÃ‚ÂÃƒÆ’Ã‚Â¦Ãƒâ€šÃ‚Â­Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¤Ãƒâ€šÃ‚ÂºÃƒâ€šÃ‚Â¤ÃƒÆ’Ã‚Â¦Ãƒâ€¹Ã…â€œÃƒÂ¢Ã¢â€šÂ¬Ã…â€œ/i.test(payload?.code ?? '')) return 'venue_risk_control';
      return String(payload?.code ?? 'unverified').toLowerCase();
    },

    async marketEntry({ symbol, side, size, leverage }) {
      const contractId = contracts.id(symbol);
      const payload = await request('/api/v1/private/order/createOrder', {
        contractId, size: String(size), price: '0', type: 'MARKET',
        orderSide: side === 'long' ? 'BUY' : 'SELL', positionSide: side.toUpperCase(),
        marginMode: 'SHARED', separatedMode: 'COMBINED', timeInForce: 'GOOD_TIL_CANCEL',
        clientOrderId: randomUUID(), reduceOnly: false, leverage: String(leverage) });
      const code = payload?.code;
      if (code === 'SUCCESS') return { orderId: String(payload.data?.orderId ?? '') };
      // The venue answers in the browser language; match both scripts.
      if (/RISK|é£Žé™©|å­˜åœ¨é£Žé™©|ç¦æ­¢äº¤æ˜“|å·²è¢«ç¦æ­¢äº¤æ˜“/i.test(code ?? '')) return { skipped: 'venue_risk_control' };
      if (/LEVERAGE/i.test(code ?? '')) return { skipped: 'venue_leverage_limit' };
      return { skipped: 'weex_rejected_' + String(code).toLowerCase() };
    },

    async closePosition({ contractId }) {
      const payload = await request('/api/v1/private/order/closeAllPosition', { contractId });
      const rows = payload?.data ?? [];
      return rows.every(row => row.success === true) ? 'acknowledged' : 'partial';
    },

    async orderDetail(orderId) {
      const payload = await request('/api/v1/private/order/v2/getHistoryOrderPage', { pageSize: 20, pageNo: 1 });
      const row = (payload?.data?.dataList ?? []).find(item => String(item.id) === String(orderId));
      if (!row) return null;
      return { orderId: String(row.id), state: row.status, filled: money(row.cumFillSize),
        fillPrice: money(row.latestFillPrice ?? row.price), fee: money(row.cumFillFee) };
    },

    contracts,
    attestation: () => attest(),
    installBridge,
    warm,
    raw: (code, args = {}) => inPage(code, args, { retry: false }),
    addDocumentScript: async source => { await send('Page.enable'); return send('Page.addScriptToEvaluateOnNewDocument', { source }); },
    reload: () => send('Page.reload', {}),
    send: (method, params = {}) => send(method, params),
    enableNetwork: () => send('Network.enable'),
    on: (event, handler) => { listeners.push({ event, handler }); },
    // Exposed for probing payload shapes during bring-up.
    inPageTest: body => inPage(`return JSON.stringify(await call('/api/v1/private/account/updateLeverageSetting', args));`, body),

    async close() { try { socket?.close(); } catch {} socket = null; },
  };
}




















