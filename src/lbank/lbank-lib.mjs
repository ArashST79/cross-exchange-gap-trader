import { createSession } from "./session.mjs";
import { NetworkTiming } from "./network-timing.mjs";

const SECRET_B64 = process.env.LBANK_WEB_SIGNING_KEY_B64;
let expectedAccountIdentity = null;

export function pinAccountIdentity(uid) {
  const value = typeof uid === 'string' ? uid.trim() : '';
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(value)) throw new Error('account_identity_unavailable');
  if (expectedAccountIdentity !== null && expectedAccountIdentity !== value) {
    const error = new Error('account_identity_changed_before_send');
    error.entryNotSent = true;
    error.definitive = true;
    throw error;
  }
  expectedAccountIdentity = value;
}

// Runs INSIDE the page. Returns JSON string.
export function pagePrelude() {
  if (!SECRET_B64) throw new Error("lbank_browser_signing_key_required");
  return `
  const SECRET = atob(${JSON.stringify(SECRET_B64)});
  const enc = new TextEncoder();
  async function hmac(key, msg) {
    const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const s = await crypto.subtle.sign("HMAC", k, enc.encode(msg));
    const hex = Array.from(new Uint8Array(s)).map(b => b.toString(16).padStart(2, "0")).join("");
    return btoa(String.fromCharCode(...enc.encode(hex)));
  }
  function auth() {
    const root = JSON.parse(localStorage.getItem("persist:root") || "{}");
    const state = root.state || root;
    const authState = state.auth || {};
    const ui = JSON.parse(localStorage.getItem("userInfo") || "{}");
    let dev = "";
    try {
      const sa = JSON.parse(localStorage.getItem("sensorsdata2015jssdkcross") || "{}");
      dev = (sa.identities && sa.identities.lb_deviceid) || "";
    } catch (e) {}
    if (!dev) dev = localStorage.getItem("lb_device_id") || "";
    return { token: authState.token, uid: ui.openId, dev };
  }
  async function api(path, method, body, maxLen) {
    const pageStart = performance.now();
    const { token, uid, dev } = auth();
    const expectedUid = ${JSON.stringify(expectedAccountIdentity)};
    if (expectedUid !== null && String(uid ?? "") !== expectedUid) {
      throw new Error("account_identity_changed_before_send");
    }
    if (!token) throw new Error("account_authentication_missing_before_send");
    const ts = String(Date.now());
    const vc = "20251120";
    const h = {
      "Content-Type": "application/json", "Accept-language": "fa",
      "ex-browser-name": "Chrome", "ex-browser-version": "157.0.0.0",
      "ex-os-name": "Mac OS", "ex-os-version": "10.15.7",
      "ex-client-source": "WEB", "ex-client-type": "WEB", "ex-language": "fa",
      "ex-device-id": dev, "ex-client-version-code": vc, "ex-client-channel": "WEB",
      "ex-uid": uid, "ex-token": token, "source": "4", "versionFlage": "true",
      "businessVersionCode": "202", "ex-timestamp": ts
    };
    h["ex-signature"] = await hmac(SECRET, method + path + ts + navigator.userAgent + vc + "WEB" + "WEB" + dev);
    const t0 = performance.now();
    const opts = { method, headers: h };
    if (method !== "GET" && method !== "HEAD") opts.body = JSON.stringify(body || {});
    const r = await fetch("https://uuapi.rerrkvifj.com" + path, opts);
    const headersAt = performance.now();
    const txt = await r.text();
    const bodyAt = performance.now();
    // Only safe diagnostic headers leave the page. Never return cookies/auth headers.
    const responseHeaders = {};
    for (const name of ["retry-after", "x-request-id", "request-id", "x-trace-id"]) {
      const value = r.headers?.get?.(name) ?? null;
      if (value !== null) responseHeaders[name] = value;
    }
    // Never truncate the response used for decisions. Truncate only a logging copy.
    return JSON.stringify({ ms: Math.round(bodyAt - t0), status: r.status, headers: responseHeaders, body: txt, timing: { auth_sign_ms: t0-pageStart, fetch_started_wall_ms: performance.timeOrigin+t0, fetch_to_headers_ms: headersAt-t0, response_body_ms: bodyAt-headersAt, page_total_ms: bodyAt-pageStart } });
  }
  `;
}

const networkTiming = new NetworkTiming();
const session = createSession({onConnect: async c => {
  networkTiming.attach(c);
  await c.send('Network.enable');
}});
export const warmPage = () => session.warm();
export const closePage = () => session.close();
export const takeNetworkTimings = () => networkTiming.drain();
export const takeNetworkTiming = (path, method, since) => networkTiming.take(path, method, since);
export async function withPage(fn) { return session.run(fn); }

export async function pageRun(code) {
  return withPage(async (cdp) => {
    const expr = `(async () => { ${pagePrelude()} ${code} })()`;
    return await cdp.eval(expr);
  });
}

// Internal account-lock identity. No token or device identifier is returned.
export async function accountIdentity() {
  return pageRun('return auth().uid ?? null;');
}

export async function pageApi(path, method = "POST", body = {}) {
  const started=performance.now();
  return withPage(async (cdp) => {
    const ready=performance.now();
    const expr = `(async () => { ${pagePrelude()} try {
      return await api(${JSON.stringify(path)}, ${JSON.stringify(method)}, ${JSON.stringify(body)});
    } catch (error) {
      if (['account_identity_changed_before_send', 'account_authentication_missing_before_send'].includes(error?.message)) {
        return JSON.stringify({ localError: error.message });
      }
      throw error;
    } })()`;
    const raw = await cdp.eval(expr);
    const result=JSON.parse(raw);
    if (['account_identity_changed_before_send', 'account_authentication_missing_before_send'].includes(result.localError)) {
      const error = new Error(result.localError);
      error.entryNotSent = true;
      error.definitive = true;
      throw error;
    }
    const finished=performance.now();
    result.timing={...result.timing, session_setup_ms:ready-started, evaluate_roundtrip_ms:finished-ready, node_total_ms:finished-started};
    return result;
  });
}

// Strict helper: transport success alone is not business success.
export async function pageApiStrict(path, method = 'GET', body = {}) {
  const response = await pageApi(path, method, body);
  let parsed;
  try { parsed = JSON.parse(response.body); }
  catch { throw new Error('Invalid JSON response; state unknown; do not retry a submitted order'); }
  if (response.status !== 200 || parsed.code !== 200) {
    throw new Error('Exchange request unsuccessful; HTTP ' + response.status + ', code ' + String(parsed.code));
  }
  return { data: parsed.data, timing: response.timing, status: response.status, code: parsed.code };
}

// Read-only warm-up. Does NOT prime the SendOrderInsert CORS cache.
export async function warmReadOnly() {
  await warmPage();
  return pageApiStrict('/cfd/instrment/v1/tradeRuleDetail?productGroup=SwapU&instrument=btcusdt');
}
