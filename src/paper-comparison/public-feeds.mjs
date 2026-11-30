// Only unauthenticated public market streams. No browser or trading API.
const BINANCE = 'wss://fstream.binance.com';
const LBANK = 'wss://uuws.rerrkvifj.com/ws/v3?ws_schema=3';
const context = '{"bvc":"202","isUsd":1}';

export function decodePublicFrame(raw) {
  const value = typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8');
  if (value === 'pong' || value === '"pong"') return null;
  if (value.length > 4 * 1024 * 1024) throw new Error('public_frame_too_large');
  try { return JSON.parse(value); }
  catch { return JSON.parse(Buffer.from(value, 'base64').toString('utf8')); }
}

export function lbankDepthEvent(frame, pair, at) {
  if (frame?.x !== 3 || ![3, 4].includes(frame.z)) return null;
  const valid = rows => Array.isArray(rows) && rows.length === 25 && rows.every(row =>
    Array.isArray(row) && row.length === 2 && row.every(value => Number.isFinite(Number(value)) && Number(value) > 0)) &&
    new Set(rows.map(row => Number(row[0]))).size === rows.length;
  const exchangeMs = Number(frame.w), multiplier = Number(pair.lbank.volumeMultiple);
  if (!valid(frame.b) || !valid(frame.s) || !Number.isSafeInteger(exchangeMs) || exchangeMs <= 0 ||
      at - exchangeMs > 750 || exchangeMs - at > 500 || multiplier !== 1) return null;
  const bids = frame.b.map(([p, q]) => [Number(p), Number(q) * multiplier]).sort((a, b) => b[0] - a[0]);
  const asks = frame.s.map(([p, q]) => [Number(p), Number(q) * multiplier]).sort((a, b) => a[0] - b[0]);
  if (bids[0][0] >= asks[0][0]) return null;
  return { type: 'lbankBook', symbol: pair.symbol, at, exchangeMs, bids, asks };
}

export function createPublicFeeds({ pairs, onEvent, onStatus = () => {}, now = Date.now,
  WebSocketImpl = globalThis.WebSocket, schedule = setTimeout, cancel = clearTimeout } = {}) {
  if (typeof WebSocketImpl !== 'function') throw new Error('public_websocket_unavailable');
  let closed = false;
  const sockets = new Set(), timers = new Set(), intervals = new Set();
  const stats = { connections: 0, connected: 0, reconnects: 0, parseErrors: 0, messages: 0 };
  const later = (fn, ms) => {
    const timer = schedule(() => { timers.delete(timer); if (!closed) fn(); }, ms);
    timers.add(timer); return timer;
  };
  function connection({ url, symbols, venue, decode, onOpen = null, delay = 0 }) {
    let failures = 0;
    const connect = () => {
      if (closed) return;
      let ws;
      try { ws = new WebSocketImpl(url); } catch { failures++; stats.reconnects++; later(connect, Math.min(30_000, 1000 * 2 ** Math.min(failures, 5))); return; }
      sockets.add(ws); stats.connections++;
      ws.binaryType = 'arraybuffer';
      let connected = false, ping = null;
      ws.addEventListener('open', () => {
        if (closed) { ws.close(); return; }
        connected = true; stats.connected++; onStatus({ ...stats });
        if (onOpen) {
          onOpen(ws);
          ping = setInterval(() => { if (!closed && ws.readyState === 1) ws.send('ping'); }, 15_000);
          intervals.add(ping);
        }
      });
      ws.addEventListener('message', event => {
        if (closed) return;
        try {
          const accepted = decode(decodePublicFrame(event.data), now(), ws);
          if (accepted) { stats.messages++; failures = 0; }
        } catch { stats.parseErrors++; }
      });
      ws.addEventListener('error', () => { /* close/reconnect and the no-data deadline handle failures */ });
      ws.addEventListener('close', () => {
        sockets.delete(ws); if (connected) stats.connected--;
        if (ping !== null) { clearInterval(ping); intervals.delete(ping); }
        if (closed) return;
        for (const symbol of symbols) onEvent({ type: 'disconnect', symbol, venue, at: now() });
        stats.reconnects++; failures++;
        onStatus({ ...stats });
        later(connect, Math.min(30_000, 1000 * 2 ** Math.min(failures, 5)));
      });
    };
    later(connect, delay);
  }
  for (let offset = 0; offset < pairs.length; offset += 80) {
    const group = pairs.slice(offset, offset + 80);
    const mapping = new Map(group.map(pair => [pair.binance.symbol, pair.symbol]));
    const symbols = group.map(pair => pair.symbol);
    for (const book of [true, false]) {
      const streams = group.map(pair => encodeURIComponent(pair.binance.symbol.toLowerCase()) + (book ? '@bookTicker' : '@aggTrade')).join('/');
      connection({ url: BINANCE + (book ? '/stream?streams=' : '/market/stream?streams=') + streams,
        symbols, venue: book ? 'binanceBook' : 'binance',
        decode(frame, at) {
          const d = frame?.data, symbol = mapping.get(d?.s);
          if (!symbol) return false;
          if (book) {
            const bid = Number(d.b), ask = Number(d.a), exchangeMs = Number(d.E);
            if (!(bid > 0 && ask > bid && Number.isSafeInteger(exchangeMs))) return false;
            onEvent({ type: 'binanceBook', symbol, at, exchangeMs, bid, ask, bidQty: Number(d.B), askQty: Number(d.A) });
          } else {
            if (d.e !== 'aggTrade' || !(Number(d.p) > 0) || ![d.a, d.E, d.T].every(Number.isSafeInteger)) return false;
            onEvent({ type: 'binanceTrade', symbol, at, exchangeMs: d.T, eventMs: d.E, id: d.a, price: Number(d.p) });
          }
          return true;
        } });
    }
  }
  pairs.forEach((pair, index) => {
    let instrumentKey = null, lastExchangeMs = 0;
    const subscribe = (ws, x, i) => ws.send(JSON.stringify({ x, y: String(x * 1_000_000_000 + 1), a: { i }, e: context, z: 1 }));
    connection({ url: LBANK, symbols: [pair.symbol], venue: 'lbank', delay: index * 120,
      onOpen(ws) { instrumentKey = null; lastExchangeMs = 0; subscribe(ws, 23, pair.lbank.symbol); },
      decode(frame, at, ws) {
        if (!instrumentKey && frame?.x === 23) {
          const instrument = frame.d?.find(row => row.a === pair.lbank.symbol);
          if (Number.isFinite(Number(instrument?.c)) && Number(instrument.c) > 0) {
            instrumentKey = pair.lbank.symbol + '_' + String(instrument.c).replace(/e(-?)0+(\d+)/, 'e$1$2') + '_25';
            subscribe(ws, 3, instrumentKey);
          }
        }
        if (!instrumentKey) return false;
        const event = lbankDepthEvent(frame, pair, at);
        if (!event || event.exchangeMs < lastExchangeMs) return false;
        lastExchangeMs = event.exchangeMs;
        onEvent(event); return true;
      } });
  });
  return {
    snapshot: () => ({ ...stats }),
    close() {
      if (closed) return;
      closed = true;
      for (const timer of timers) cancel(timer);
      for (const timer of intervals) clearInterval(timer);
      timers.clear(); intervals.clear();
      for (const ws of sockets) { try { ws.close(); } catch {} }
      sockets.clear(); stats.connected = 0;
    },
  };
}
