// Production transport: page-signed requests from the logged-in LBank tab.
// Request payloads/signing are unchanged. Never log bodies or credentials.
import { RequestScheduler, beforeSendError } from './request-scheduler.mjs';

const LIB = '../lbank/lbank-lib.mjs';
const REQUEST_TIMEOUT_MS = Number(process.env.LIVE_REQUEST_TIMEOUT_MS ?? 8000);
const ORDER_ACK_TIMEOUT_MS = 36_000;
const ORDER_INSERT = '/cfd/cff/v1/SendOrderInsert';
// These are local pacing settings, not purported exchange surveillance limits.
const QUERY_MIN_GAP_MS = Number(process.env.LIVE_QUERY_MIN_GAP_MS ?? 130);
const ALL_REQUEST_MIN_GAP_MS = Number(process.env.LIVE_ALL_REQUEST_MIN_GAP_MS ?? 0);
const QUERY_MAX_QUEUE = Number(process.env.LIVE_QUERY_MAX_QUEUE ?? 128);
const sharedSchedulers = new WeakMap();
const sharedEpochs = new WeakMap();

export function sanitizeVenueMessage(value) {
  if (typeof value !== 'string') return null;
  return value
    .replace(/https?:\/\/[^\s<>"']+/gi, '[url]')
    .replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g, '[email]')
    .replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [redacted]')
    .replace(/((?:authorization|cookie|token|api[-_ ]?key|signature|secret|password|session(?:id)?|ex-uid|uid|account[-_ ]?id)["']?\s*(?::|=|\bis\b)\s*)["']?([^\s,;"']+)["']?/gi,
      (_, prefix, value) => prefix + (/^(?:expired|invalid|required|missing|revoked|blocked|restricted|banned|denied)[.!]?$/i.test(value) ? value : '[redacted]'))
    .replace(/\b[A-Za-z0-9_+/=-]{32,}\b/g, '[redacted]')
    .replace(/\b\d{8,}\b/g, '[id]')
    .replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 320) || null;
}

export function retryAfterMilliseconds(value, now = Date.now()) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value).trim();
  if (!text) return null;
  const seconds = Number(text);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(seconds * 1000));
  const date = Date.parse(text);
  return Number.isFinite(date) ? Math.max(0, date - now) : null;
}

function responseMetadata(response, parsed) {
  const rawHeaders = response?.headers && typeof response.headers === 'object' ? response.headers : {};
  const headers = Object.fromEntries(Object.entries(rawHeaders).map(([key, value]) => [key.toLowerCase(), value]));
  const retryAfterMs = retryAfterMilliseconds(headers['retry-after']);
  const requestIdRaw = headers['x-request-id'] ?? headers['request-id'] ?? headers['x-trace-id'];
  const requestId = typeof requestIdRaw === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(requestIdRaw) ? requestIdRaw : null;
  const rawCode = parsed?.code;
  const code = typeof rawCode === 'number' && Number.isFinite(rawCode) ? rawCode
    : typeof rawCode === 'string' && /^[A-Za-z0-9_.:-]{1,32}$/.test(rawCode) ? rawCode : null;
  return {
    status: Number(response?.status) || null,
    code,
    message: sanitizeVenueMessage(parsed?.message ?? parsed?.msg ?? parsed?.errorMessage),
    requestId, retryAfterMs,
    headers: { ...(retryAfterMs !== null ? { 'retry-after': String(headers['retry-after']) } : {}),
      ...(requestId ? { 'x-request-id': requestId } : {}) },
  };
}

export async function createLbankTransport({
  library, requestTimeoutMs = REQUEST_TIMEOUT_MS, orderAckTimeoutMs = ORDER_ACK_TIMEOUT_MS,
  scheduler, queryMinGapMs = QUERY_MIN_GAP_MS, allRequestMinGapMs = ALL_REQUEST_MIN_GAP_MS,
  maxQueue = QUERY_MAX_QUEUE, maxQueueWaitMs = requestTimeoutMs, observer = null,
  retryBaseMs = 300,
} = {}) {
  const lib = library ?? await import(new URL(LIB, import.meta.url).href);
  if (!scheduler) {
    scheduler = sharedSchedulers.get(lib);
    if (!scheduler) {
      scheduler = new RequestScheduler({ queryMinGapMs, allRequestMinGapMs, maxQueue, maxQueueWaitMs });
      sharedSchedulers.set(lib, scheduler);
    }
  }
  if (!(Number.isFinite(retryBaseMs) && retryBaseMs >= 0)) throw new Error('invalid_retry_delay');
  let observe = observer;
  const epoch = sharedEpochs.get(lib) ?? { value: 0 };
  sharedEpochs.set(lib, epoch);
  const inFlightReads = new Map();
  let closed = false;

  async function emit(event) {
    // Restriction persistence must finish before a business response is returned.
    // A failed observer is propagated; callers reconcile uncertain write outcomes.
    if (observe) await observe(event);
  }

  async function perform({ path, method, body, gapMs, priority, maxWaitMs }) {
    const isRead = method === 'GET' || method === 'HEAD';
    const isQuery = isRead && path.startsWith('/cfd/query/');
    const timeoutMs = method === 'POST' && path === ORDER_INSERT ? orderAckTimeoutMs : requestTimeoutMs;
    const maxAttempts = isQuery ? 4 : 1;
    let lastReason = 'transport_unavailable';
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      // This callback starts pageApi synchronously inside a granted read slot.
      // Writes still reserve and start immediately, without an async queue.
      const dispatch = async slot => {
        if (closed) throw beforeSendError('transport_closed');
        const startedAt = Date.now();
        const start = performance.now();
        let timer = null;
        let response = null;
        let localError = null;
        try {
          response = await Promise.race([
            lib.pageApi(path, method, body),
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error('transport_request_timeout')), timeoutMs);
            }),
          ]);
        } catch (error) {
          if (error?.entryNotSent === true && error?.definitive === true &&
              ['account_identity_changed_before_send', 'account_authentication_missing_before_send'].includes(error?.message)) {
            localError = beforeSendError(error.message);
          }
          lastReason = localError?.message ?? (String(error?.message ?? error) === 'transport_request_timeout'
            ? 'transport_request_timeout' : 'transport_error');
        } finally {
          if (timer) clearTimeout(timer);
        }
        return { slot, startedAt, start, response, localError };
      };
      const { slot, startedAt, start, response, localError } = isRead
        ? await scheduler.acquireQuery({ minGapMs: Math.max(0, Number(gapMs) || 0), priority, dispatch,
          ...(maxWaitMs === undefined ? {} : { maxWaitMs }) })
        : await dispatch(scheduler.acquireMutation());
      let parsed = null;
      if (response !== null) {
        try { parsed = JSON.parse(response.body); } catch { /* status still matters for non-JSON errors */ }
      }
      const metadata = responseMetadata(response, parsed);
      if (localError) {
        metadata.message = localError.message === 'account_identity_changed_before_send'
          ? 'Account identity changed; authentication context requires review'
          : 'Authentication missing; login required';
      }
      const event = { event: 'transport_response', path: path.split('?')[0], method, attempt,
        ...metadata, startedAt, at: Date.now(), durationMs: performance.now() - start,
        queueWaitMs: slot.waitMs, ...(response === null ? { reason: lastReason } : {}) };
      const rateLimited = metadata.status === 429 || Number(metadata.code) === 429;
      const retryable = rateLimited || metadata.status >= 500;
      const fallbackDelay = Math.min(2000, retryBaseMs * 2 ** (attempt - 1));
      if (rateLimited) scheduler.defer(metadata.retryAfterMs ?? fallbackDelay);
      await emit(event);
      if (localError) throw localError;

      if (response !== null && (parsed !== null || [401, 403, 429].includes(metadata.status))) {
        if (!retryable || attempt === maxAttempts) {
          const network = lib.takeNetworkTiming?.(path.split('?')[0], method, response.timing?.fetch_started_wall_ms) ?? null;
          return { ...metadata, data: parsed?.data ?? null, timing: response.timing, network };
        }
        lastReason = 'venue_throttled_' + (metadata.code ?? metadata.status);
      } else if (response !== null) {
        lastReason = 'non_json_response_' + response.status;
        // Re-warm only an ambiguous non-JSON read response, never 401/403/429.
        if (isRead && !retryable && attempt === 2) {
          try { await lib.warmPage(); } catch { /* best effort */ }
        }
      }
      if (attempt < maxAttempts) {
        // A long Retry-After is enforced by the scheduler; its bounded queue
        // prevents one call from sleeping indefinitely inside reconciliation.
        if (!rateLimited && fallbackDelay > 0) await new Promise(resolve => setTimeout(resolve, fallbackDelay));
      }
    }
    throw new Error(lastReason);
  }

  return {
    async warm() { await lib.warmPage(); },
    async close() {
      closed = true;
      inFlightReads.clear();
      try { await lib.closePage(); } catch { /* closing is best effort */ }
    },
    setObserver(fn) {
      if (fn !== null && typeof fn !== 'function') throw new Error('invalid_transport_observer');
      observe = fn;
    },
    async accountIdentity() {
      const raw = typeof lib.accountIdentity === 'function'
        ? await lib.accountIdentity() : await lib.pageRun('return auth().uid ?? null;');
      const uid = typeof raw === 'string' ? raw.trim()
        : Number.isSafeInteger(raw) && raw > 0 ? String(raw) : '';
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) throw new Error('account_identity_unavailable');
      if (typeof lib.pinAccountIdentity === 'function') lib.pinAccountIdentity(uid);
      return uid;
    },
    async marginBalance() {
      const raw = await lib.pageRun(`return (() => {
        const lines = (document.body.innerText || '').split(String.fromCharCode(10)).map(s => s.trim());
        const i = lines.findIndex(line => line === 'موجودی مارجین' || line === 'Margin Balance');
        if (i < 0) return null;
        const next = lines[i + 1] || '';
        const m = next.match(/([0-9,]+(?:[.][0-9]+)?)/);
        return m ? m[1] : null;
      })()`);
      const value = Number(String(raw ?? '').replaceAll(',', ''));
      return Number.isFinite(value) && value > 0 ? value : null;
    },
    request({ path, method = 'GET', body = {}, gapMs = null, priority = 'normal',
      maxWaitMs, coalesce = true }) {
      if (closed) return Promise.reject(beforeSendError('transport_closed'));
      method = String(method).toUpperCase();
      const isRead = method === 'GET' || method === 'HEAD';
      if (!isRead) {
        // Never reuse a pre-mutation account snapshot after an order/cancel/change.
        epoch.value++;
        inFlightReads.clear();
      }
      const key = isRead && coalesce ? epoch.value + ':' + method + ':' + path : null;
      if (key !== null && inFlightReads.has(key)) return inFlightReads.get(key);
      const request = perform({ path, method, body, gapMs, priority, maxWaitMs });
      if (!isRead) {
        // Reads begun while a write was in flight can still represent its old
        // state. Invalidate once more on settlement, including unknown outcomes.
        const invalidate = () => { epoch.value++; inFlightReads.clear(); };
        request.then(invalidate, invalidate);
      }
      if (key !== null) {
        inFlightReads.set(key, request);
        const cleanup = () => { if (inFlightReads.get(key) === request) inFlightReads.delete(key); };
        request.then(cleanup, cleanup);
      }
      return request;
    },
  };
}
