// Production transport using the logged-in LBank session. Direct order
// inserts sign in Node. Never log response bodies or credentials.
//
// CDP_HOST/CDP_PORT are read when ../../../.../cdp.mjs first loads, so the runner
// sets them before dynamically importing this module.
const LIB = '../lbank/lbank-lib.mjs';

import { createDirectH2, CHROME_ACCEPT_ENCODING } from './lbank-direct-h2.mjs';

const REQUEST_TIMEOUT_MS = Number(process.env.LIVE_REQUEST_TIMEOUT_MS ?? 8000);
const ORDER_ACK_TIMEOUT_MS = 36_000;
const ORDER_INSERT = '/cfd/cff/v1/SendOrderInsert';
const ORDER_URL = 'https://uuapi.rerrkvifj.com' + ORDER_INSERT;

// Chrome adds fetch-metadata and client-hint headers after the script-set ones.
// Only when the session cannot report them (older fixtures) are guesses omitted.
export function directRequestHeaders(signed) {
  const out = {};
  const add = (name, value) => { if (value !== undefined) out[name] = value; };
  // Script-set headers first, in the page's own order.
  for (const [name, value] of Object.entries(signed.headers)) out[name.toLowerCase()] = value;
  add('accept', '*/*');
  add('accept-encoding', CHROME_ACCEPT_ENCODING);
  add('origin', signed.origin);
  add('priority', 'u=1, i');
  add('referer', signed.referer);
  const uaData = signed.uaData;
  if (Array.isArray(uaData?.brands) && uaData.brands.length) {
    add('sec-ch-ua', uaData.brands.map(brand => `"${brand.brand}";v="${brand.version}"`).join(', '));
    add('sec-ch-ua-mobile', uaData.mobile ? '?1' : '?0');
    if (uaData.platform) add('sec-ch-ua-platform', `"${uaData.platform}"`);
  }
  add('sec-fetch-dest', 'empty');
  add('sec-fetch-mode', 'cors');
  add('sec-fetch-site', 'cross-site');
  add('user-agent', signed.userAgent);
  return out;
}
const SESSION_REFRESH_MS = 2_000;
const SESSION_MAX_AGE_MS = 5_000;
// LBank rate-limits its query endpoints; a 250 ms reconcile poll alone is enough
// to earn 429s. Query calls are spaced, order submission never is.
const QUERY_MIN_GAP_MS = Number(process.env.LIVE_QUERY_MIN_GAP_MS ?? 130);
let lastQueryAt = 0;

export async function createLbankTransport({
  library, requestTimeoutMs = REQUEST_TIMEOUT_MS, orderAckTimeoutMs = ORDER_ACK_TIMEOUT_MS,
  directOrders = process.env.LBANK_DIRECT_ORDERS === '1',
  directH2 = process.env.LBANK_DIRECT_H2 === '1',
  fetchOrder = fetch, h2Client,
  directAfterEntries = Math.max(0, Number(process.env.LBANK_DIRECT_AFTER_ENTRIES ?? 0) | 0),
} = {}) {
  const lib = library ?? await import(new URL(LIB, import.meta.url).href);
  let signingSession;
  let sessionReadAt = -Infinity;
  let sessionRefresh;
  let refreshTimer;
  const direct = directOrders && directH2
    ? h2Client ?? createDirectH2()
    : null;
  // Session warm-up: the first N order submissions of a runner session travel
  // through the signed-in browser so the venue sees established client traffic
  // before any node-direct submissions appear under the same token.
  const warmupEntries = directAfterEntries;
  let browserRoutedSubmissions = 0;

  async function refreshSigningSession() {
    if (!sessionRefresh) {
      sessionRefresh = Promise.resolve().then(() => lib.readSigningSession()).then(session => {
        signingSession = session;
        sessionReadAt = performance.now();
      }).catch(error => {
        signingSession = undefined;
        throw error;
      }).finally(() => { sessionRefresh = undefined; });
    }
    await sessionRefresh;
  }

  async function sendDirectOrder(body, signal) {
    const started = performance.now();
    if (!signingSession || started - sessionReadAt >= SESSION_MAX_AGE_MS) {
      await refreshSigningSession();
    }
    signal.throwIfAborted();
    const signed = lib.signSessionRequest(signingSession, ORDER_INSERT, 'POST');
    const headers = directRequestHeaders(signed);
    const sending = performance.now();
    if (direct) {
      const response = await direct.post({
        path: ORDER_INSERT, headers, body: JSON.stringify(body), signal,
      });
      const finished = performance.now();
      const bodyMs = Number(response.timing?.response_body_ms);
      return { status: response.status, body: response.body,
        protocol: response.protocol, timing: {
        auth_sign_ms: sending - started,
        fetch_started_wall_ms: performance.timeOrigin + sending,
        fetch_to_headers_ms: Number.isFinite(bodyMs) ? finished - sending - bodyMs : finished - sending,
        response_body_ms: bodyMs,
        node_total_ms: finished - started,
        direct_h2: true,
      } };
    }
    const response = await fetchOrder(ORDER_URL, {
      method: 'POST', headers,
      body: JSON.stringify(body), signal, redirect: 'error',
    });
    const headersAt = performance.now();
    const text = await response.text();
    const finished = performance.now();
    return { status: response.status, body: text, timing: {
      auth_sign_ms: sending - started,
      fetch_started_wall_ms: performance.timeOrigin + sending,
      fetch_to_headers_ms: headersAt - sending,
      response_body_ms: finished - headersAt,
      node_total_ms: finished - started,
    } };
  }

  return {
    async warm() {
      await lib.warmPage();
      if (!directOrders || refreshTimer) return;
      if (direct) await direct.warm();
      try { await refreshSigningSession(); } catch { /* a later refresh can recover */ }
      refreshTimer = setInterval(() => { void refreshSigningSession().catch(() => {}); }, SESSION_REFRESH_MS);
      refreshTimer.unref();
    },
    async close() {
      clearInterval(refreshTimer);
      refreshTimer = undefined;
      signingSession = undefined;
      try { await direct?.close(); } catch { /* closing is best effort */ }
      try { await lib.closePage(); } catch { /* closing is best effort */ }
    },
    async marginBalance() {
      // Size against spendable futures funds from the order panel.
      const raw = await lib.pageRun(`return (() => {
        const lines = (document.body.innerText || '').split(String.fromCharCode(10)).map(s => s.trim());
        const label = /^(?:available balance|available margin|موجودی قابل استفاده|موجودی در دسترس)\\s*[:：]?\\s*/i;
        const i = lines.findIndex(line => label.test(line));
        if (i < 0) return null;
        const value = lines[i].replace(label, '') || lines[i + 1] || '';
        const m = value.match(/^([0-9,]+(?:[.][0-9]+)?)/);
        return m ? m[1] : null;
      })()`);
      const value = Number(String(raw ?? '').replaceAll(',', ''));
      return Number.isFinite(value) && value > 0 ? value : null;
    },

    async request({ path, method = 'GET', body = {}, gapMs = null }) {
      const isQuery = String(path).startsWith('/cfd/query/');
      // Keep the original submission alive through the CDP command deadline.
      // Without its reply, there is no verified venue ID to cancel.
      const isOrder = method === 'POST' && path === ORDER_INSERT;
      // Warm-up routing: count browser-routed submissions; once the threshold
      // is met, later submissions leave through the node-direct transport.
      let useDirect = directOrders && isOrder;
      if (useDirect && warmupEntries > 0) {
        if (browserRoutedSubmissions < warmupEntries) useDirect = false;
      }
      if (isOrder && directOrders) {
        if (!useDirect) browserRoutedSubmissions++;
        else browserRoutedSubmissions = Math.max(browserRoutedSubmissions, warmupEntries);
      }
      const timeoutMs = isOrder ? orderAckTimeoutMs : requestTimeoutMs;
      // Read-only queries retry; a submitted order never does, because a retry
      // could duplicate an order whose first attempt actually reached the venue.
      const maxAttempts = isQuery ? 4 : 1;
      let lastReason = 'transport_unavailable';
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (isQuery) {
          // gapMs 0 is reserved for a paired read (positions + orders) that the
          // caller issues together; spacing two calls we need simultaneously was
          // costing more than the venue latency itself.
          const gap = gapMs === null ? QUERY_MIN_GAP_MS : gapMs;
          const wait = gap - (Date.now() - lastQueryAt);
          if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
          lastQueryAt = Date.now();
        }
        // A hung CDP call must never stall the order path: the reconciler would sit
        // inside openOrders() with no pending timer and the process could exit
        // silently while an order was still in flight.
        let timer = null;
        let response = null;
        const abort = useDirect ? new AbortController() : null;
        try {
          response = await Promise.race([
            useDirect ? sendDirectOrder(body, abort.signal) : lib.pageApi(path, method, body),
            new Promise((_, reject) => {
              timer = setTimeout(() => {
                const error = new Error('transport_request_timeout');
                reject(error);
                abort?.abort(error);
              }, timeoutMs);
            }),
          ]);
        } catch (error) {
          lastReason = String(error?.message ?? error) === 'transport_request_timeout'
            ? 'transport_request_timeout' : 'transport_error';
        } finally {
          if (timer) clearTimeout(timer);
        }
        if (response !== null) {
          let parsed = null;
          try { parsed = JSON.parse(response.body); } catch { parsed = null; }
          if (parsed !== null) {
            const retryable = response.status === 429 || response.status >= 500 ||
              (Number(parsed.code) === 429);
            if (!retryable || attempt === maxAttempts) {
              const network = useDirect ? null : lib.takeNetworkTiming(path.split('?')[0], method, response.timing?.fetch_started_wall_ms);
              return {
                status: response.status,
                code: parsed.code,
                data: parsed.data,
                timing: response.timing,
                network,
              };
            }
            lastReason = 'venue_throttled_' + (parsed.code ?? response.status);
          } else {
            lastReason = 'non_json_response_' + response.status;
            // A non-JSON body usually means the signed page lost its state. Re-warm
            // once before giving up, then keep the normal spacing.
            if (attempt === 2) { try { await lib.warmPage(); } catch { /* best effort */ } }
          }
        }
        if (attempt < maxAttempts) {
          await new Promise(resolve => setTimeout(resolve, Math.min(2000, 300 * 2 ** (attempt - 1))));
        }
      }
      throw new Error(lastReason);
    },
  };
}
