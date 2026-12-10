// Production transport using the logged-in LBank session. Direct order
// inserts sign in Node. Never log response bodies or credentials.
//
// CDP_HOST/CDP_PORT are read when ../../../.../cdp.mjs first loads, so the runner
// sets them before dynamically importing this module.
const LIB = '../lbank/lbank-lib.mjs';

import { createDirectH2, CHROME_ACCEPT_ENCODING } from './lbank-direct-h2.mjs';
import { readFile } from 'node:fs/promises';

const REQUEST_TIMEOUT_MS = Number(process.env.LIVE_REQUEST_TIMEOUT_MS ?? 8000);
const ORDER_ACK_TIMEOUT_MS = 36_000;
const ORDER_INSERT = '/cfd/cff/v1/SendOrderInsert';
const ORDER_URL = 'https://uuapi.rerrkvifj.com' + ORDER_INSERT;

// LBANK_SESSION_FILE replaces the live Chrome read entirely for bulk accounts:
// a harvested {token, uid, deviceId} JSON signs every request from Node.
// The file is re-read periodically so a fresh harvest updates without a restart.
async function readSessionFile(path) {
  const raw = await readFile(path, 'utf8');
  const parsed = JSON.parse(raw);
  if (!parsed?.headers?.['ex-token']) throw new Error('session_file_missing_ex_token');
  return parsed;
}
const SESSION_FILE_PATH = process.env.LBANK_SESSION_FILE ?? null;
const SESSION_FILE_RELOAD_MS = Number(process.env.LBANK_SESSION_RELOAD_MS ?? 30_000);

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
  sessionFile = SESSION_FILE_PATH,
} = {}) {
  const lib = library ?? await import(new URL(LIB, import.meta.url).href);
  let signingSession;
  let sessionReadAt = -Infinity;
  let sessionRefresh;
  let refreshTimer;
  // Session-file mode is always all-direct: without a browser there is no
  // browser-routed traffic, so every signed request leaves through Node.
  const allDirect = Boolean(sessionFile);
  const direct = allDirect || (directOrders && directH2)
    ? h2Client ?? createDirectH2()
    : null;
  // Session warm-up: the first N order submissions of a runner session travel
  // through the signed-in browser so the venue sees established client traffic
  // before any node-direct submissions appear under the same token.
  const warmupEntries = directAfterEntries;
  let browserRoutedSubmissions = 0;

  let fileSession;
  let fileReadAt = -Infinity;
  async function readSessionFileSession() {
    const now = performance.now();
    if (fileSession && now - fileReadAt < SESSION_FILE_RELOAD_MS) return fileSession;
    const parsed = await readSessionFile(sessionFile);
    fileSession = parsed;
    fileReadAt = performance.now();
    return fileSession;
  }

  async function refreshSigningSession() {
    if (!sessionRefresh) {
      sessionRefresh = Promise.resolve().then(() => sessionFile
        ? readSessionFileSession()
        : lib.readSigningSession()).then(session => {
        signingSession = session;
        sessionReadAt = performance.now();
      }).catch(error => {
        signingSession = undefined;
        throw error;
      }).finally(() => { sessionRefresh = undefined; });
    }
    await sessionRefresh;
  }

  async function sendDirectRequest(path, method, body, signal) {
    const started = performance.now();
    if (!signingSession || started - sessionReadAt >= SESSION_MAX_AGE_MS) {
      await refreshSigningSession();
    }
    signal.throwIfAborted();
    const signed = lib.signSessionRequest(signingSession, path, method);
    const headers = directRequestHeaders(signed);
    const sending = performance.now();
    const hasBody = method !== 'GET' && method !== 'HEAD';
    const payload = hasBody ? JSON.stringify(body) : undefined;
    if (direct) {
      const response = await direct.post({
        path, headers, method, body: payload, signal,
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
    const response = await fetchOrder('https://uuapi.rerrkvifj.com' + path, {
      method, headers,
      body: payload, signal, redirect: 'error',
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

  // Session-file sizing: the venue's USDT ledger rows carry a running Balance
  // after every transaction; the newest row's Balance is the wallet figure the
  // order panel would display. The runner only sizes entries while flat, so
  // wallet balance equals spendable margin at sizing time.
  const ACCOUNT_DETAIL = '/cfd/cff/v1/AccountDetail?ProductGroup=SwapU';
  async function marginBalanceDirect() {
    await refreshSigningSession();
    const signed = lib.signSessionRequest(signingSession, ACCOUNT_DETAIL, 'GET');
    const response = await direct.post({
      path: ACCOUNT_DETAIL, headers: directRequestHeaders(signed), method: 'GET',
    });
    let parsed = null;
    try { parsed = JSON.parse(response.body); } catch { parsed = null; }
    if (parsed?.code !== 200) return null;
    const rows = parsed.data?.list?.resultList;
    if (!Array.isArray(rows) || rows.length === 0) return null;
    const newest = rows.reduce((a, b) =>
      (Number(b?.InsertTime ?? 0) > Number(a?.InsertTime ?? 0) ? b : a));
    const value = Number(newest?.Balance);
    return Number.isFinite(value) && value > 0 ? value : null;
  }

  return {
    async researchAccountUid() {
      // Only a non-secret account identifier leaves this transport. Never return
      // the token/session to the recorder. Called once outside order dispatch.
      const session = signingSession ?? await (sessionFile ? readSessionFileSession() : lib.readSigningSession());
      return String(session?.headers?.['ex-uid'] ?? '') || null;
    },
    async warm() {
      if (allDirect) {
        // No browser exists in session-file mode: warm the h2 session and the
        // signing session read, nothing else. A broken session file is fatal
        // and must surface here instead of failing silently at order time.
        if (direct) await direct.warm();
        await refreshSigningSession();
        return;
      }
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
      if (!allDirect) { try { await lib.closePage(); } catch { /* closing is best effort */ } }
    },
    async marginBalance() {
      if (allDirect) return await marginBalanceDirect();
      // Size against spendable futures funds from the order panel.
      const raw = await lib.pageRun(`return (() => {
        const lines = (document.body.innerText || '').split(String.fromCharCode(10)).map(s => s.trim());
        const label = /^(?:available balance|available margin|avail|موجودی قابل استفاده|موجودی در دسترس)\\s*[:：]?\\s*/i;
        const i = lines.findIndex(line => label.test(line));
        if (i < 0) return null;
        let value = lines[i].replace(label, '');
        if (!value) { for (let j = i + 1; j < lines.length; j++) { if (lines[j]) { value = lines[j]; break; } } }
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
      // In session-file mode there is no browser, so everything is direct.
      let useDirect = allDirect || (directOrders && isOrder);
      if (!allDirect && isOrder && directOrders) {
        if (useDirect && warmupEntries > 0 && browserRoutedSubmissions < warmupEntries) useDirect = false;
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
            useDirect ? sendDirectRequest(path, method, body, abort.signal) : lib.pageApi(path, method, body),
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
            if (!allDirect && attempt === 2) { try { await lib.warmPage(); } catch { /* best effort */ } }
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
