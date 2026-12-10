// Bitbase browser session over the existing Chrome debugging endpoint.
//
// Why this exists instead of reusing the LBank session:
//
// The LBank adapter connects to the tab's `webSocketDebuggerUrl`, which makes
// Chrome attach a fresh debugger session at the page's top level. That path is
// unreliable for long-lived, heavily instrumented pages: it can be routed to a
// stale debugger session where every engine-level command times out while the
// page itself is responsive. During the 2026-11-27 investigation the Bitbase tab
// looked frozen (Runtime/DOM/Page commands never answered) although a new
// `Target.attachToTarget` session on the same tab executed immediately.
//
// So discovery is HTTP `/json/list` (read-only, no attach) and every command runs
// in its own child session on the browser endpoint. Browser-level commands
// (Target.*) run without a sessionId; page commands carry the child sessionId.
//
// Ordering rules preserved from src/lbank/cdp.mjs:
//   - one command is sent once; nothing is replayed automatically
//   - a timeout or disconnect rejects, it does not silently succeed
//   - handlers see every event for the attached child session
// The page is never navigated or reloaded by this class.
const DEFAULT_HOST = process.env.CDP_HOST || '127.0.0.1';
// Same default as src/bitbase/adapter.mjs: the launcher's dedicated profile.
const DEFAULT_PORT = Number(process.env.BITBASE_CDP_PORT ?? 18800);

export function sameOrigin(url, origin = 'https://www.bitbase.com') {
  try { return new URL(url).origin === origin; } catch { return false; }
}

export function isBitbaseTradeUrl(url) {
  try { const parsed = new URL(url); return parsed.origin === 'https://www.bitbase.com' && parsed.pathname.startsWith('/futures/trade/'); }
  catch { return false; }
}

export async function discover({ host = DEFAULT_HOST, port = DEFAULT_PORT, fetchImpl = fetch } = {}) {
  const response = await fetchImpl(`http://${host}:${port}/json/list`, { signal: AbortSignal.timeout(3000) });
  if (!response.ok) throw new Error('cdp_discovery_http_' + response.status);
  const targets = await response.json();
  return targets.filter(t => t.type === 'page' && isBitbaseTradeUrl(t.url));
}

export class CdpSession {
  constructor({ host = DEFAULT_HOST, port = DEFAULT_PORT, connectTimeoutMs = 5000,
    defaultTimeoutMs = 10000, fetchImpl = fetch } = {}) {
    this.host = host; this.port = port;
    this.connectTimeoutMs = connectTimeoutMs; this.defaultTimeoutMs = defaultTimeoutMs;
    this.fetchImpl = fetchImpl;
    this.ws = null; this.sessionId = null; this.targetId = null;
    this.nextId = 0; this.pending = new Map(); this.handlers = new Map(); this.closed = false;
  }

  async #browserUrl() {
    const response = await this.fetchImpl(`http://${this.host}:${this.port}/json/version`, { signal: AbortSignal.timeout(3000) });
    if (!response.ok) throw new Error('cdp_version_http_' + response.status);
    const version = await response.json();
    if (!version.webSocketDebuggerUrl) throw new Error('cdp_browser_endpoint_missing');
    return version.webSocketDebuggerUrl;
  }

  async connect({ discover: discoverImpl = discover } = {}) {
    if (this.ws) return this;
    const tab = (await discoverImpl({ host: this.host, port: this.port, fetchImpl: this.fetchImpl }))[0];
    if (!tab) throw new Error('no_bitbase_trade_tab');
    await this.#open(await this.#browserUrl());
    try {
      const attached = await this.send('Target.attachToTarget', { targetId: tab.id, flatten: true }, { sessionId: null });
      if (!attached?.sessionId) throw new Error('cdp_attach_failed');
      this.sessionId = attached.sessionId;
      this.targetId = tab.id;
      return this;
    } catch (error) { this.close(); throw error; }
  }

  #open(url) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => { if (!settled) { settled = true; this.close(); reject(new Error('cdp_connect_timeout')); } }, this.connectTimeoutMs);
      const ws = new WebSocket(url);
      this.ws = ws;
      ws.onopen = () => { if (!settled) { settled = true; clearTimeout(timer); resolve(); } };
      ws.onmessage = event => this.#receive(event);
      ws.onerror = () => {
        if (!settled) { settled = true; clearTimeout(timer); reject(new Error('cdp_transport_error')); }
        this.#fail(new Error('CDP transport error; command outcome may be unknown. Do not retry an order.'));
      };
      ws.onclose = () => { this.closed = true; this.#fail(new Error('CDP disconnected; command outcome may be unknown. Do not retry an order.')); };
    });
  }

  #receive(event) {
    let message; try { message = JSON.parse(event.data); } catch { return; }
    const pending = this.pending.get(message.id);
    if (pending) {
      this.pending.delete(message.id); clearTimeout(pending.timer);
      message.error ? pending.reject(new Error('cdp_command_error_' + message.error.code + ' ' + String(message.error.message ?? '').slice(0, 120)))
        : pending.resolve(message.result);
      return;
    }
    if (!message.method) return;
    for (const handler of this.handlers.get(message.method) ?? []) {
      try { handler(message.params ?? {}, message.sessionId ?? null); } catch { /* diagnostics never interrupt execution */ }
    }
  }

  #fail(error) {
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.pending.clear();
  }

  get connected() { return this.ws?.readyState === 1 && !this.closed; }

  send(method, params = {}, { sessionId = this.sessionId, timeoutMs = this.defaultTimeoutMs } = {}) {
    if (!this.connected) return Promise.reject(new Error('cdp_not_connected'));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('cdp_timeout; outcome may be unknown. Do not retry an order.'));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      const frame = { id, method, params };
      if (sessionId) frame.sessionId = sessionId;
      try { this.ws.send(JSON.stringify(frame)); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }

  on(method, handler) {
    if (!this.handlers.has(method)) this.handlers.set(method, new Set());
    this.handlers.get(method).add(handler);
    return () => this.handlers.get(method)?.delete(handler);
  }

  // Health check used by callers that must not run on a wedged tab.
  // Returns true when a trivial evaluation completes.
  async healthy(timeoutMs = 3000) {
    try { return await this.eval('1+1', { timeoutMs }) === 2; } catch { return false; }
  }

  // Recovers a wedged debugger session. Creates a NEW child session on the same
  // tab; does not navigate or reload the page. Returns true on success.
  async reattach(timeoutMs = 8000) {
    if (!this.ws || this.closed) return false;
    try {
      const listing = await this.fetchImpl(`http://${this.host}:${this.port}/json/list`, { signal: AbortSignal.timeout(3000) }).then(r => r.json());
      const tab = listing.find(t => t.type === 'page' && isBitbaseTradeUrl(t.url));
      if (!tab) return false;
      if (this.sessionId) { try { await this.send('Target.detachFromTarget', { sessionId: this.sessionId }, { sessionId: null, timeoutMs: 2000 }); } catch {} }
      const attached = await this.send('Target.attachToTarget', { targetId: tab.id, flatten: true }, { sessionId: null, timeoutMs });
      if (!attached?.sessionId) return false;
      this.sessionId = attached.sessionId;
      this.targetId = tab.id;
      return await this.healthy(timeoutMs);
    } catch { return false; }
  }

  // Evaluates in the page's main world; expression text never appears in errors.
  async eval(expression, { awaitPromise = true, timeoutMs = 15000 } = {}) {
    const result = await this.send('Runtime.evaluate',
      { expression, awaitPromise, returnByValue: true, userGesture: true }, { timeoutMs });
    if (result.exceptionDetails) {
      const text = String(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? '');
      throw new Error('page_evaluation_failed: ' + text.split('\n')[0].slice(0, 200));
    }
    return result.result?.value;
  }

  close() {
    this.closed = true;
    this.#fail(new Error('CDP session closed'));
    try { this.ws?.close(); } catch { /* closing is best effort */ }
    this.ws = null;
  }
}

export function connectBitbase(options = {}) { return new CdpSession(options).connect(); }
