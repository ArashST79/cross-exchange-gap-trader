// Weex depth feed, run inside the trading page.
//
// Their market socket only accepts a browser connection (Node gets 521 from the
// edge) and needs the session `vs` token, so the page owns the socket and Node
// drains a book buffer over CDP.
//
// Channel: depth.v2.<contractId>.<depth>_<tick>. Payload frames carry a list of
// updates whose levels are [size, price]; a zero size removes the level.

export const socketUrl = vs => 'wss://ws-gateway1.weex.com/api/v1/public/ws?vs=' + vs;

const SETUP = `(() => {
  if (window.__weexFeed) return 'ready';
  const books = new Map();
  const channels = new Set();
  let socket = null, retry = null;

  const book = id => {
    let entry = books.get(id);
    if (!entry) { entry = { bids: new Map(), asks: new Map() }; books.set(id, entry); }
    return entry;
  };
  const apply = (side, level) => {
    const size = Number(level[0]), price = Number(level[1]);
    if (!Number.isFinite(price) || price <= 0) return;
    if (!(size > 0)) side.delete(price); else side.set(price, size);
  };
  const handle = message => {
    if (message.event !== 'payload' || !String(message.channel || '').startsWith('depth.')) return;
    const parts = String(message.channel).split('.');
    const entry = book(parts[2]);
    const frames = Array.isArray(message.data) ? message.data : [message.data];
    for (const frame of frames) {
      for (const level of (frame && frame.asks) || []) apply(entry.asks, level);
      for (const level of (frame && frame.bids) || []) apply(entry.bids, level);
    }
  };

  // The server stops honouring subscriptions past ~100 channels per socket, so
  // channels are spread over a pool of sockets with room each.
  const POOL_MAX = 40;
  const pools = [];
  const pool = url => {
    let entry = pools.find(item => item.count < POOL_MAX && item.socket.readyState <= 1);
    if (entry) return entry;
    const socket = new WebSocket(url);
    entry = { socket, count: 0, channels: new Set() };
    pools.push(entry);
    socket.addEventListener('open', () => { for (const channel of entry.channels) socket.send(JSON.stringify({ event: 'subscribe', channel })); });
    socket.addEventListener('message', event => {
      if (typeof event.data !== 'string') return;
      let message = null;
      try { message = JSON.parse(event.data); } catch { return; }
      handle(message);
    });
    socket.addEventListener('close', () => { entry.closed = true; if (window.__weexFeed && !window.__weexFeed.closing) retry = setTimeout(() => {}, 0); });
    socket.addEventListener('error', () => { try { socket.close(); } catch {} });
    return entry;
  };

  window.__weexFeed = {
    connect(url) { window.__weexUrl = url; if (!pools.length) pool(url); return 'opened'; },
    subscribe(channel) {
      const entry = pool(window.__weexUrl);
      if (entry.channels.has(channel)) return 'subscribed';
      channels.add(channel);
      entry.count++;
      entry.channels.add(channel);
      if (entry.socket.readyState === 1) entry.socket.send(JSON.stringify({ event: 'subscribe', channel }));
      return 'subscribed';
    },
    drain() {
      const rows = [];
      for (const [id, entry] of books) {
        const bid = entry.bids.size ? Math.max(...entry.bids.keys()) : null;
        const ask = entry.asks.size ? Math.min(...entry.asks.keys()) : null;
        if (bid && ask) rows.push({ contractId: id, bid, ask, at: Date.now() });
      }
      return rows;
    },
    close() { this.closing = true; clearTimeout(retry); for (const entry of pools) { try { entry.socket.close(); } catch {} } pools.length = 0; return 'closed'; },
  };
  return 'installed';
})()`;

export async function startWeexFeed(adapter, { onDepth = () => {}, intervalMs = 50, log = () => {} } = {}) {
  const { vs } = await adapter.attestation();
  await adapter.raw('return ' + SETUP);
  await adapter.raw('return window.__weexFeed.connect(' + JSON.stringify(socketUrl(vs)) + ')');
  const channels = new Set();
  let stopped = false;

  const pump = (async () => {
    while (!stopped) {
      const rows = await adapter.raw('return JSON.stringify(window.__weexFeed.drain())').catch(() => null);
      if (rows) {
        try {
          const list = Array.isArray(rows) ? rows : JSON.parse(rows);
          for (const row of list) {
            const update = { contractId: String(row.contractId), bid: row.bid, ask: row.ask,
              exchangeMs: row.at, receivedAt: Date.now() };
            (api.onDepth ?? onDepth)(update);
          }
        } catch { log('feed_parse_failed'); }
      }
      await new Promise(resolve => setTimeout(resolve, intervalMs));
    }
  })();

  const api = {
    onDepth: null,
    async subscribe(contractId, tick = '0.1', depth = 200) {
      const channel = `depth.v2.${contractId}.${depth}_${tick}`;
      if (channels.has(channel)) return channel;
      channels.add(channel);
      await adapter.raw('return window.__weexFeed.subscribe(' + JSON.stringify(channel) + ')');
      return channel;
    },
    get channels() { return channels.size; },
    async close() {
      stopped = true;
      await pump.catch(() => {});
      await adapter.raw('return window.__weexFeed.close()').catch(() => {});
    },
  };
  return api;
}





