// Direct HTTP/2 order transport tuned toward the signed-in Chrome session.
// Order submissions leave from Node over real HTTP/2 with Chrome-derived TLS
// options and browser fetch metadata headers, so the venue sees the same
// protocol and header families as the page's own requests. The signed-in
// browser still provides the signing session; queries keep using the browser.
// Node/OpenSSL cannot clone Chrome's exact ClientHello (extension order and
// GREASE differ); this module matches everything the runtime can control.
// Never log response bodies or credentials.

import http2 from 'node:http2';
import zlib from 'node:zlib';

export const DIRECT_AUTHORITY = 'uuapi.rerrkvifj.com';

// Chrome offers h2 first.
export const CHROME_ALPN = ['h2', 'http/1.1'];
// TLS 1.3 suites in Chrome's order, then Chrome's TLS 1.2 order.
export const CHROME_CIPHERS = [
  'TLS_AES_128_GCM_SHA256', 'TLS_AES_256_GCM_SHA384', 'TLS_CHACHA20_POLY1305_SHA256',
  'ECDHE-ECDSA-AES128-GCM-SHA256', 'ECDHE-RSA-AES128-GCM-SHA256',
  'ECDHE-ECDSA-AES256-GCM-SHA384', 'ECDHE-RSA-AES256-GCM-SHA384',
  'ECDHE-ECDSA-CHACHA20-POLY1305', 'ECDHE-RSA-CHACHA20-POLY1305',
  'ECDHE-ECDSA-AES128-SHA', 'ECDHE-RSA-AES128-SHA',
  'ECDHE-ECDSA-AES256-SHA', 'ECDHE-RSA-AES256-SHA',
  'AES128-GCM-SHA256', 'AES256-GCM-SHA384', 'AES128-SHA', 'AES256-SHA',
].join(':');
export const CHROME_SIGALGS = 'ecdsa_secp256r1_sha256:rsa_pss_rsae_sha256:rsa_pkcs1_sha256:' +
  'ecdsa_secp384r1_sha384:rsa_pss_rsae_sha384:rsa_pkcs1_sha384:' +
  'rsa_pss_rsae_sha512:rsa_pkcs1_sha512';
export const CHROME_CURVES = 'X25519:P-256:P-384';
// Chrome SETTINGS frame: 64 KB header table, no server push, 6 MB streams.
export const CHROME_SETTINGS = {
  headerTableSize: 65536, enablePush: false, initialWindowSize: 6291456,
  maxFrameSize: 16384, maxHeaderListSize: 262144,
};
export const CHROME_CONNECTION_WINDOW = 15728640;

const supportsZstd = typeof zlib.zstdDecompressSync === 'function';
// Value Chrome advertises; zstd only when this runtime can also decode it.
export const CHROME_ACCEPT_ENCODING = supportsZstd
  ? 'gzip, deflate, br, zstd' : 'gzip, deflate, br';

const DECOMPRESS = {
  gzip: zlib.gunzipSync, deflate: zlib.inflateSync, br: zlib.brotliDecompressSync,
  ...(supportsZstd ? { zstd: zlib.zstdDecompressSync } : {}),
};

const lowerKeys = headers => Object.fromEntries(
  Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));

export function createDirectH2({
  authority = DIRECT_AUTHORITY,
  connect = http2.connect,
  connectTimeoutMs = 4000,
} = {}) {
  let session = null;
  let connecting = null;
  // Same 15 s keep-alive cadence as the feed sockets in run-lbank-cycle.
  let pinger = null;

  function stopPinger() {
    if (pinger) { clearInterval(pinger); pinger = null; }
  }
  // Protocol-level PING frames; they are not HTTP requests and stay outside
  // Cloudflare request counters while keeping TLS/NAT state hot.
  function startPinger(current) {
    stopPinger();
    pinger = setInterval(() => {
      try { current.ping(() => {}); } catch { /* session closing */ }
    }, 15_000);
    pinger.unref();
  }

  function tlsOptions() {
    return {
      ALPNProtocols: CHROME_ALPN, ciphers: CHROME_CIPHERS, sigalgs: CHROME_SIGALGS,
      ecdhCurve: CHROME_CURVES, servername: authority, connectTimeout: connectTimeoutMs,
    };
  }

  function ensureSession() {
    if (connecting) return connecting;
    if (session) return Promise.resolve(session);
    connecting = new Promise((resolve, reject) => {
      const next = connect(`https://${authority}`, { settings: { ...CHROME_SETTINGS }, ...tlsOptions() });
      const timeout = setTimeout(() => next.destroy(Error('direct_h2_connect_timeout')), connectTimeoutMs).unref();
      next.once('connect', () => {
        clearTimeout(timeout);
        try { next.setLocalWindowSize(CHROME_CONNECTION_WINDOW); } catch { /* older runtime */ }
        session = next;
        connecting = null;
        startPinger(next);
        resolve(next);
      });
      next.once('error', error => {
        clearTimeout(timeout);
        reject(error);
        if (session === next) { session = null; stopPinger(); }
        connecting = null;
      });
      next.once('close', () => {
        clearTimeout(timeout);
        reject(Error('direct_h2_connection_closed'));
        if (session === next) { session = null; stopPinger(); connecting = null; }
      });
    });
    return connecting;
  }

  async function post({ path, headers, body, signal, method = 'POST' }) {
    if (signal?.aborted) throw Error('direct_h2_cancelled');
    const requestedAt = performance.now();
    const connectionReused = session !== null;
    const current = await ensureSession();
    if (signal?.aborted) throw Error('direct_h2_cancelled');
    return await new Promise((resolve, reject) => {
      const started = performance.now();
      let writeFinished, headersAt;
      let status = null;
      let encodings = {};
      let settled = false;
      const finish = (error, result) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        if (error) reject(error);
        else resolve(result);
      };
      const stream = current.request(
        { ':method': method, ':authority': authority, ':scheme': 'https', ':path': path, ...headers },
        { endStream: false });
      const onAbort = () => {
        try { stream.close(http2.constants.NGHTTP2_CANCEL); } catch { /* already closed */ }
        finish(new Error('direct_h2_cancelled'));
      };
      if (signal) {
        if (signal.aborted) return onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
      }
      stream.on('response', responseHeaders => {
        headersAt = performance.now();
        status = responseHeaders[':status'];
        encodings = lowerKeys(responseHeaders);
      });
      stream.once('finish', () => { writeFinished = performance.now(); });
      const chunks = [];
      stream.on('data', chunk => chunks.push(chunk));
      stream.on('error', error => finish(error));
      stream.on('close', () => {
        if (settled) return;
        try {
          const raw = Buffer.concat(chunks);
          const encoding = String(encodings['content-encoding'] ?? '').trim().toLowerCase();
          let text;
          if (encoding && encoding !== 'identity') {
            const decode = DECOMPRESS[encoding];
            if (!decode) return finish(new Error('direct_h2_unsupported_encoding_' + encoding));
            text = decode(raw).toString('utf8');
          } else {
            text = raw.toString('utf8');
          }
          const finished = performance.now();
          finish(null, {
            status, body: text, protocol: 'h2',
            timing: {
              fetch_to_headers_ms: headersAt === undefined ? null : headersAt - requestedAt,
              response_body_ms: finished - started,
              connection_wait_ms: started - requestedAt,
              stream_to_write_finish_ms: writeFinished === undefined ? null : writeFinished - started,
              write_finish_to_headers_ms: headersAt >= writeFinished ? headersAt - writeFinished : null,
              headers_to_body_ms: headersAt === undefined ? null : finished - headersAt,
              connection_reused: connectionReused,
            },
            direct_h2: true,
          });
        } catch (error) {
          finish(error);
        }
      });
      stream.end(body === undefined || body === null ? undefined :
        (typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)));
    });
  }

  return {
    async warm() { await ensureSession(); },
    async ping() {
      const current = await ensureSession();
      return new Promise((resolve, reject) => current.ping((error, duration) => error ? reject(error) : resolve(duration)));
    },
    async close() {
      stopPinger();
      try { session?.close(); } catch { /* best effort */ }
      session = null; connecting = null;
    },
    post,
  };
}
