
import { connect } from './cdp.mjs';

const BASE = 'https://api.bitunix.com/futures-toc-core/api/private/v1';
const QUANTITY_EPSILON = 1e-12;

function responseRows(response) {
  const data = response?.body?.data;
  const rows = data?.records ?? data;
  if (!(response?.status >= 200 && response.status < 300) ||
      response.body?.code !== 0 || !Array.isArray(rows)) {
    throw new Error('Invalid Bitunix list response');
  }
  return rows;
}

function readQuantity(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const quantity = Number(value);
  return Number.isFinite(quantity) && quantity >= 0 ? quantity : null;
}

export async function open({ connectBrowser = () => connect(Number(process.env.BITUNIX_CDP_PORT ?? 18801), { trackEvents: false }) } = {}) {
  const c = await connectBrowser();
  await c.attachPage('https://www.bitunix.com');
  let cached = null;

  async function keys() {
    if (cached) return cached;
    const h = await c.evaluate("(function(){var m=/one-id=([^;]+)/.exec(document.cookie);var u=/userid=([0-9]+)/.exec(document.cookie);return JSON.stringify({oneId:m?m[1]:'',userid:u?u[1]:''})})()");
    cached = JSON.parse(h || '{}');
    return cached;
  }

  async function getUserid() {
    const k = await keys();
    if (k.userid) return k.userid;
    const j = await c.evaluate("JSON.stringify(Object.keys(localStorage).reduce(function(a,x){a[x]=localStorage.getItem(x);return a},{}))");
    const s = JSON.parse(j || '{}');
    for (const key of Object.keys(s)) {
      const m = /"?(?:userId|userid|uid)"?\s*[:=]\s*"?([0-9]{5,})/.exec(String(s[key]));
      if (m) {
        k.userid = m[1];
        return k.userid;
      }
    }
    return '';
  }

  let lastCall = 0;
  const MIN_GAP = 120;
  let requestHeaders;

  async function initializeHeaders() {
    const k = await keys();
    const uid = await getUserid();
    requestHeaders = JSON.stringify({
      accept: 'application/json',
      'content-type': 'application/json',
      language: 'en_US',
      'accept-language': 'en_US',
      'exchange-language': 'en_US',
      'client-type': 'pc',
      clienttype: 'pc',
      'exchange-client': 'pc',
      'platform-cu': 'pc',
      'x-api-host': 'api.bitunix.com',
      'build-cu': '200000012',
      'one-id': k.oneId || '',
      userid: uid || ''
    });
  }

  function callRaw(path, opts = {}) {
    if (!requestHeaders) return initializeHeaders().then(() => callRaw(path, opts));
    const o = opts;
    const method = o.method || 'POST';
    const qs = o.params ? '?' + new URLSearchParams(o.params).toString() : '';
    const fresh = o.beforeSend?.();
    if (fresh === false) return { notSent: true };
    const data = fresh ? { ...o.data, price: o.marketOrder ? undefined : fresh.price,
      amount: fresh.amount ?? o.data.amount, frontAmount: fresh.amount ?? o.data.frontAmount } : o.data;
    if (fresh?.stopLossPrice !== undefined) {
      // Match the web preset: mark-price trigger and no limit execution price.
      data.stopLossPrice = fresh.stopLossPrice;
      data.stopLossType = 2;
    }
    const body = data ? JSON.stringify(data) : null;
    const url = BASE + path + qs;
    const expire = Number.isFinite(o.fetchDeadlineMs)
      ? "if(Date.now()>=" + o.fetchDeadlineMs + ")return '{\"notSent\":true,\"deadlineExpired\":true}';"
      : '';
    const expr = "(async function(){var h=" + requestHeaders + ";" + expire
      + ";var t0=performance.now();var r=await fetch(" + JSON.stringify(url)
      + ",{method:" + JSON.stringify(method) + ",headers:h,credentials:'include'"
      + (body ? ",body:" + JSON.stringify(body) : '')
      + "});var txt=await r.text();var j=null;try{j=JSON.parse(txt)}catch(e){};"
      + "return JSON.stringify({status:r.status,ms:Math.round(performance.now()-t0),fetchStartedAtMs:performance.timeOrigin+t0,body:j,raw:j?null:txt.slice(0,300)})})()";
    lastCall = Date.now();
    o.onDispatch?.();
    return c.evaluate(expr, true).then(raw => {
      const r = JSON.parse(raw);
      r.path = path;
      if (fresh) r.referencePrice = fresh.referencePrice;
      return r;
    });
  }

  async function call(path, opts) {
    const started = Date.now();
    let wait = Math.max(0, lastCall + MIN_GAP - started);
    const paced = wait > 0;
    for (; wait > 0; wait = lastCall + MIN_GAP - Date.now()) {
      await new Promise(r => setTimeout(r, wait));
    }
    opts?.onPacing?.(paced ? Date.now() - started : 0);
    let res = await callRaw(path, opts);
    for (let i = 0; opts?.retryRateLimit !== false && i < 3 && res?.body?.code === 110006; i++) {
      await new Promise(function (r) { setTimeout(r, 350 * (i + 1)); });
      res = await callRaw(path, opts);
      res.retried = (res.retried || 0) + 1;
    }
    return res;
  }

  async function openPair(symbol, timeoutMs) {
    const t0 = Date.now();
    await c.send('Page.navigate', { url: 'https://www.bitunix.com/contract-trade/' + symbol });
    while (Date.now() - t0 < (timeoutMs || 20000)) {
      const txt = await c.evaluate("document.body.innerText.slice(0,400)");
      if (String(txt).indexOf(symbol) >= 0) return { ok: true, symbol: symbol, ms: Date.now() - t0 };
      await new Promise(function (r) { setTimeout(r, 250); });
    }
    return { ok: false, symbol: symbol, ms: Date.now() - t0 };
  }

  return {
    c,
    call,
    openPair,
    eval: c.evaluate,
    assets: function () { return call('/assets/query', { method: 'GET', params: { accountType: 1 } }); },
    positions: function (symbol) { return call('/position/pending', { method: 'GET', params: symbol ? { symbol: symbol } : {} }); },
    orders: function (extra) { return call('/order/pending/page', { method: 'GET', params: Object.assign({ page: 1, pageSize: 20, side: 0 }, extra || {}) }); },
    pendingStops: function (symbol) {
      return call('/stop-profit-loss/pending', { method: 'GET', params: { symbol, showBreakEven: true } });
    },
    deals: function (extra) { return call('/order/deals/page', { method: 'GET', params: Object.assign({ page: 1, pageSize: 20 }, extra || {}) }); },
    placeLimit: function (p) {
      if (p.effectType == null) throw new Error('effectType required: 1=GTC 2=FOK 3=IOC (never default to GTC)');
      var d = { amount: String(p.amount), side: String(p.side), price: String(p.price), symbol: p.symbol, effectType: p.effectType, reductionOnly: !!p.reductionOnly, couponClose: false, orderUnit: 1, usePercentage: false, frontAmount: String(p.amount) };
      if (p.clientId) d.clientId = String(p.clientId);
      return call('/order/limit', { data: d, retryRateLimit: p.retryRateLimit ?? (Number(p.effectType) !== 3),
        beforeSend: p.beforeSend, onDispatch: p.onDispatch, onPacing: p.onPacing,
        get fetchDeadlineMs() { return p.fetchDeadlineMs; } });
    },
    submitIoc: function (p) { return this.submitLimitEntry({ ...p, effectType: 3 }); },
    submitMarketEntry: function (p) { return this.submitLimitEntry({ ...p, marketOrder: true }); },
    submitLimitEntry: async function (p) {
      if (!p.marketOrder && p.effectType !== 1 && p.effectType !== 3) throw Error('entry_effect_type_required');
      const clientId = p.clientId || ('b' + Date.now());
      let dispatchMs = null;
      let dispatchDeadlineMs;
      let pacingMs = 0;
      let sentPrice = p.price;
      let sentAmount = p.amount;
      let res;
      try {
        const place = p.marketOrder ? this.placeMarket : this.placeLimit;
        res = await place({ symbol: p.symbol, side: p.side, price: p.price, amount: p.amount,
          effectType: p.effectType, retryRateLimit: false, clientId, reductionOnly: p.reductionOnly,
          onDispatch: () => { dispatchMs = Date.now(); },
          get fetchDeadlineMs() { return dispatchDeadlineMs; },
          onPacing: ms => { pacingMs = ms; },
          beforeSend: p.beforeSend && (() => {
            const fresh = p.beforeSend();
            if (fresh === false) return false;
            dispatchDeadlineMs = fresh.fetchDeadlineMs;
            sentPrice = fresh.price;
            sentAmount = fresh.amount ?? p.amount;
            return fresh;
          }) });
      } catch (err) {
        const transportError = String(err.message);
        if (dispatchMs === null) return { clientId, notSent: true, transportError, pacingMs, safeToRetry: false };
        // Shape matches are diagnostic. A missing match cannot rule out a fill.
        const ackMs = Date.now() - dispatchMs;
        const recent = p.ackOnly ? undefined :
          await this.findRecentOrder({ symbol: p.symbol, side: p.side, amount: sentAmount, price: sentPrice, sinceMs: dispatchMs - 5000 });
        return { clientId, ackMs, pacingMs, accepted: false, transportError, reconcile: recent, uncertain: true, safeToRetry: false, settled: false, unresolved: true, filledAmount: null, noFill: false };
      }
      if (res.notSent) return { notSent: true, deadlineExpired: res.deadlineExpired, noFill: false, safeToRetry: false, pacingMs };
      const ackMs = Date.now() - dispatchMs;
      const body = res.body || {};
      const rawOrderId = body.data?.orderId;
      const orderId = (typeof rawOrderId === 'string' || Number.isSafeInteger(rawOrderId)) &&
        /^[1-9][0-9]*$/.test(String(rawOrderId)) ? String(rawOrderId) : null;
      const accepted = res.status >= 200 && res.status < 300 && body.code === 0 && !!orderId;
      const out = { clientId, ackMs, pacingMs, httpStatus: res.status, apiMs: res.ms, browserFetchStartedAtMs: res.fetchStartedAtMs,
        code: body.code, msg: body.msg, orderId, accepted, retried: res.retried || 0, fills: [], safeToRetry: false };

      if (p.ackOnly) return out;
      if (!accepted) {
        out.reconcile = orderId ? await this.reconcile({ orderId, symbol: p.symbol }) :
          await this.findRecentOrder({ symbol: p.symbol, side: p.side, amount: sentAmount, price: sentPrice, sinceMs: dispatchMs - 5000 });
        return { ...out, uncertain: true, settled: false, unresolved: true, filledAmount: null, noFill: false };
      }
      return { ...out, ...await this.observeLimitEntry({ orderId, amount: sentAmount, side: p.side, price: sentPrice,
        referencePrice: res.referencePrice ?? p.referencePrice, dispatchMs, fillTimeoutMs: p.fillTimeoutMs }) };
    },
    observeIoc: function (p) { return this.observeLimitEntry(p); },
    observeLimitEntry: async function (p) {
      const { orderId, dispatchMs = Date.now() } = p;
      const out = {};
      const deadline = Date.now() + (p.fillTimeoutMs || 6000);
      const fills = new Map();
      const orderAmount = readQuantity(p.amount);
      let status = null;
      let history = null;
      let observedFilledAmount = 0;
      let filledAmount = null;
      let firstFillMs = null;
      let tick = 0;
      const collectDeals = async () => {
        try {
          for (const x of responseRows(await this.deals({ pageSize: 50 }))) {
            if (String(x.orderId) !== orderId) continue;
            const id = x.dealId ?? x.id;
            const price = readQuantity(x.price);
            const amount = readQuantity(x.amount);
            if (firstFillMs === null && amount > 0) firstFillMs = Date.now() - dispatchMs;
            if (!id || fills.has(String(id)) || !(price > 0) || !(amount > 0)) continue;
            fills.set(String(id), { price, amount, ctime: x.ctime, dealType: x.dealType, dealId: String(id) });
            observedFilledAmount += amount;
          }
        } catch {
          // Order history can establish the executed quantity while deals are unavailable.
        }
      };
      const finalQuantity = () => {
        if (!this.isTerminal(status) || !(orderAmount > 0)) return null;
        let quantity = readQuantity(history.dealAmount);
        if (quantity === null && status === 'FILLED' &&
            readQuantity(history.amount) === orderAmount) quantity = orderAmount;
        if (quantity === null || quantity > orderAmount + QUANTITY_EPSILON ||
            observedFilledAmount > quantity + QUANTITY_EPSILON) return null;
        if (status === 'FILLED' && (quantity === 0 ||
            Math.abs(quantity - orderAmount) > QUANTITY_EPSILON)) return null;
        if (quantity === 0 && (status.startsWith('PART') || firstFillMs !== null)) return null;
        return quantity;
      };
      while (!p.signal?.aborted && Date.now() < deadline) {
        await collectDeals();
        if (p.signal?.aborted) break;
        // Read terminal history here. The runner checks and cancels pending orders at its deadline.
        if (tick++ % 3 === 0) {
          const row = await this.findOrderRow(orderId, { skipPending: true });
          const st = row?.orderStatus || row?.status;
          if (st) {
            history = row;
            status = String(st).toUpperCase();
          }
        }
        filledAmount = finalQuantity();
        if (filledAmount !== null) {
          if (!p.signal?.aborted && observedFilledAmount < filledAmount && Date.now() < deadline) {
            await collectDeals();
            filledAmount = finalQuantity();
          }
          if (filledAmount !== null) break;
        }
        await new Promise(r => setTimeout(r, 150));
      }
      out.status = status;
      out.positionId = history?.positionId;
      out.settled = filledAmount !== null;
      out.unresolved = !out.settled;
      out.uncertain = out.unresolved;
      out.fills = Array.from(fills.values());
      out.firstFillMs = firstFillMs;
      out.fillVisibleMs = firstFillMs;
      out.filledAmount = filledAmount;
      out.orderAmount = orderAmount;
      out.observedFilledAmount = observedFilledAmount;
      out.fillDetailsComplete = out.settled && (filledAmount === 0 ||
        (observedFilledAmount > 0 && Math.abs(observedFilledAmount - filledAmount) <= QUANTITY_EPSILON));
      out.partial = out.settled ? filledAmount > 0 && filledAmount < orderAmount - QUANTITY_EPSILON : null;
      out.noFill = out.settled && filledAmount === 0;
      if (out.fills.length) {
        out.worstFill = Math.max.apply(null, out.fills.map(x => x.price));
        out.bestFill = Math.min.apply(null, out.fills.map(x => x.price));
        const lim = parseFloat(p.price);
        const observedRespectsLimit = Number(p.side) === 2 ? out.worstFill <= lim + 1e-9 : out.bestFill >= lim - 1e-9;
        out.respectsLimit = observedRespectsLimit && !out.fillDetailsComplete ? null : observedRespectsLimit;
        const ref = parseFloat(p.referencePrice);
        if (ref) out.fillVsReferenceBps = Math.round(((out.fills[0].price - ref) / ref) * 10000 * 10) / 10;
      }
      return out;
    },
    // ---- ack was lost: does an order with this exact shape already exist?
    findRecentOrder: async function (q) {
      if (q.__fail) return { ok: false, found: false, safeToRetry: false, err: 'forced_failure' };
      try {
        const hist = await call('/order/history', { method: 'GET', params: { page: 1, pageSize: 50, side: 0 } });
        const list = responseRows(hist);
        const match = list.filter(x =>
          String(x.symbol) === String(q.symbol) &&
          String(x.side) === String(q.side) &&
          Math.abs(parseFloat(x.amount) - parseFloat(q.amount)) < 1e-12 &&
          Math.abs(parseFloat(x.price) - parseFloat(q.price)) < 1e-9 &&
          (!q.sinceMs || Date.parse(x.ctime) >= q.sinceMs)
        );
        return { ok: true, found: match.length > 0, safeToRetry: false, matches: match.slice(0, 3).map(x => ({ orderId: x.orderId, status: x.orderStatus, ctime: x.ctime, effectType: x.effectType })), scanned: list.length };
      } catch (e) { return { ok: false, found: false, safeToRetry: false, err: String(e.message) }; }
    },
    // ---- terminality + per-order status lookup
    isTerminal: function (status) {
      if (!status) return false;
      var s = String(status).toUpperCase();
      return ['FILLED', 'CANCELED', 'CANCELLED', 'REJECTED', 'EXPIRED', 'PART_FILLED_CANCELED', 'PART_CANCELED', 'PARTIALLY_CANCELED', 'PARTIALLY_FILLED_CANCELED'].indexOf(s) >= 0;
    },
    orderStatus: async function (orderId, opts) {
      const row = await this.findOrderRow(orderId, opts);
      return row?.orderStatus || row?.status || null;
    },
    findOrderRow: async function (orderId, opts) {
      try {
        if (!(opts && opts.skipPending)) {
          const pend = await this.orders({ pageSize: 100 });
          const live = responseRows(pend).find(x => String(x.orderId) === String(orderId));
          if (live) return { ...live, orderStatus: live.orderStatus || live.status || 'NEW' };
        }
        const hist = await call('/order/history', { method: 'GET', params: { page: 1, pageSize: 50, side: 0 } });
        return responseRows(hist).find(x => String(x.orderId) === String(orderId)) ?? null;
      } catch (e) { return null; }
    },
    // ---- look for the venue order ID across pending, history and deals
    reconcile: async function (q) {
      if (q.__fail) return { pending: null, history: null, deal: null, exists: false, failed: true, safeToRetry: false, uncertain: true, err: 'forced_failure' };
      const found = { pending: null, history: null, deal: null, failed: false };
      if (!q.orderId) return { ...found, exists: false, safeToRetry: false, uncertain: true };
      const matchesOrder = x => String(x.orderId) === String(q.orderId);
      try {
        const pend = await this.orders({ pageSize: 100 });
        const pr = responseRows(pend);
        found.pending = pr.find(matchesOrder) ?? null;
        const hist = await call('/order/history', { method: 'GET', params: { page: 1, pageSize: 50, side: 0 } });
        found.history = responseRows(hist).find(matchesOrder) ?? null;
        const d = await this.deals({ pageSize: 50 });
        const dr = responseRows(d);
        found.deal = dr.find(matchesOrder) ?? null;
      } catch (e) { found.err = String(e.message); found.failed = true; }
      found.exists = !!(found.pending || found.history || found.deal);
      found.safeToRetry = false;
      found.uncertain = !found.exists || !!found.failed;
      return found;
    },
    placeMarket: function (p) {
      return call('/order/market', { data: { amount: String(p.amount), side: String(p.side), symbol: p.symbol, reductionOnly: !!p.reductionOnly, couponClose: false, orderUnit: 1, usePercentage: false, frontAmount: String(p.amount) },
        marketOrder: true, retryRateLimit: p.retryRateLimit,
        beforeSend: p.beforeSend, onDispatch: p.onDispatch, onPacing: p.onPacing,
        get fetchDeadlineMs() { return p.fetchDeadlineMs; } });
    },
    cancel: function (orderId, symbol, opts) {
      return call('/order/cancel', { data: { orderId: String(orderId), symbol },
        onDispatch: opts?.onDispatch, retryRateLimit: opts?.retryRateLimit });
    },
    cancelAll: function (side, symbol) { return call('/order/cancel-all', { data: symbol ? { side: side == null ? 0 : side, symbol: symbol } : { side: side == null ? 0 : side } }); },
    closePositionMarket: function (symbol, positionId) { return call('/position/close/market/all', { data: { symbol: symbol, positionId: String(positionId) }, retryRateLimit: false }); },
    close: function () { c.close(); }
  };
}
