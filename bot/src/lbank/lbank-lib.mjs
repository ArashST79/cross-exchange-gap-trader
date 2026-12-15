import { createHmac } from "node:crypto";
import { findPage, targets, isLbankPage } from './cdp.mjs';
import { createSession } from "./session.mjs";
import { NetworkTiming } from "./network-timing.mjs";
import { createPageApi } from "./page-api.mjs";

const SECRET_B64 = process.env.LBANK_WEB_SIGNING_KEY_B64;

// Runs INSIDE the page. Returns JSON string.
export function pagePrelude() {
  if (!SECRET_B64) throw new Error("lbank_browser_signing_key_required");
  return `
  const SECRET = atob(${JSON.stringify(SECRET_B64)});
  const enc = new TextEncoder();
  let signingKey;
  function prepareSigningKey() {
    return signingKey ??= crypto.subtle.importKey("raw", enc.encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  }
  async function hmac(msg) {
    const s = await crypto.subtle.sign("HMAC", await prepareSigningKey(), enc.encode(msg));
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
  function sessionHeaders() {
    const { token, uid, dev } = auth();
    if (!token) throw new Error("no token - log in to LBank in this tab");
    const vc = "20251120";
    const h = {
      "Content-Type": "application/json", "Accept-language": "fa",
      "ex-browser-name": "Chrome", "ex-browser-version": "157.0.0.0",
      "ex-os-name": "Mac OS", "ex-os-version": "10.15.7",
      "ex-client-source": "WEB", "ex-client-type": "WEB", "ex-language": "fa",
      "ex-device-id": dev, "ex-client-version-code": vc, "ex-client-channel": "WEB",
      "ex-uid": uid, "ex-token": token, "source": "4", "versionFlage": "true",
      "businessVersionCode": "202"
    };
    return h;
  }
  async function signedHeaders(path, method) {
    const h = sessionHeaders();
    const ts = String(Date.now());
    const vc = h["ex-client-version-code"];
    const dev = h["ex-device-id"];
    h["ex-timestamp"] = ts;
    h["ex-signature"] = await hmac(method + path + ts + navigator.userAgent + vc + "WEB" + "WEB" + dev);
    return h;
  }
  async function api(path, method, body) {
    const pageStart = performance.now();
    const h = await signedHeaders(path, method);
    const t0 = performance.now();
    const opts = { method, headers: h };
    if (method !== "GET" && method !== "HEAD") opts.body = JSON.stringify(body || {});
    const r = await fetch("https://uuapi.rerrkvifj.com" + path, opts);
    const headersAt = performance.now();
    const txt = await r.text();
    const bodyAt = performance.now();
    // Never truncate the response used for decisions. Truncate only a logging copy.
    return JSON.stringify({ ms: Math.round(bodyAt - t0), status: r.status, body: txt, timing: { auth_sign_ms: t0-pageStart, fetch_started_wall_ms: performance.timeOrigin+t0, fetch_to_headers_ms: headersAt-t0, response_body_ms: bodyAt-headersAt, page_total_ms: bodyAt-pageStart } });
  }
  `;
}

const networkTiming = new NetworkTiming();
const pageApis = new WeakMap();
let classicOnly = false, boundUid = null;
export function selectClassicFutures() { classicOnly = true; }
export function bindClassicAccount(uid) { boundUid = uid; }
export function singleFuturesTab(tabs) {
  const matches=tabs.filter(t=>t.type==='page' && isLbankPage(t.url) &&
    new URL(t.url).pathname.split('/').includes('futures'));
  if(matches.length!==1) throw Error('expected_one_lbank_futures_tab');
  return matches[0];
}
const session = createSession({
  discover:async()=>classicOnly ? singleFuturesTab(await targets()) : findPage(),
  onConnect: async c => {
  const { frameTree } = await c.send('Page.getFrameTree');
  pageApis.set(c, createPageApi(c, frameTree.frame.id,
    () => `(async () => { ${pagePrelude()} await prepareSigningKey(); return api; })()`));
  networkTiming.attach(c);
  await Promise.all([c.send('Page.enable'), c.send('Runtime.enable'), c.send('Network.enable')]);
}});
export async function warmPage() {
  const c = await session.warm();
  if (SECRET_B64) await pageApis.get(c).prepare();
  return c;
}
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

export async function pageApi(path, method = "POST", body = {}) {
  const started=performance.now();
  return withPage(async (cdp) => {
    const ready=performance.now();
    const raw = await pageApis.get(cdp).request(path, method, body, boundUid);
    const result=JSON.parse(raw);
    const finished=performance.now();
    result.timing={...result.timing, session_setup_ms:ready-started, evaluate_roundtrip_ms:finished-ready, node_total_ms:finished-started};
    return result;
  });
}

// Session headers are returned only to the local caller and are never logged.
export function readSigningSession() {
  return pageRun(`return {
    headers: sessionHeaders(),
    userAgent: navigator.userAgent, origin: location.origin,
    referer: location.href,
    uaData: navigator.userAgentData ? {
      brands: navigator.userAgentData.brands,
      mobile: navigator.userAgentData.mobile,
      platform: navigator.userAgentData.platform,
    } : null,
  };`);
}

export function signSessionRequest(session, path, method) {
  if (!SECRET_B64) throw new Error("lbank_browser_signing_key_required");
  const { headers, userAgent } = session;
  const timestamp = String(Date.now());
  const input = method + path + timestamp + userAgent + headers["ex-client-version-code"]
    + headers["ex-client-source"] + headers["ex-client-type"] + headers["ex-device-id"];
  const key = Buffer.from(SECRET_B64, "base64").toString("latin1");
  const hex = createHmac("sha256", key).update(input).digest("hex");
  return { ...session, headers: { ...headers, "ex-timestamp": timestamp,
    "ex-signature": Buffer.from(hex).toString("base64") } };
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
