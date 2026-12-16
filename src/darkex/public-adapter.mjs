import { clock } from '../strategy.mjs';

const hub = 'https://socket.darkex.com/PublicMarketData';
const separator = String.fromCharCode(30);


function updateSide(side, rows) {
  for (const [priceText, quantityText] of rows) {
    const price = Number(priceText);
    const quantity = Number(quantityText);
    if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(quantity) || quantity < 0) continue;
    if (quantity === 0) side.delete(price);
    else side.set(price, quantity);
  }
}

export function reconnecting(connect, down, signal) {
  let socket, retry;
  const controller = new AbortController();
  async function start() {
    try {
      socket = await connect(controller.signal);
      if (controller.signal.aborted) {
        socket.close();
        return;
      }
      socket.addEventListener('close', lost, { once: true });
    } catch (error) {
      if (!controller.signal.aborted) console.error(error.message);
      lost();
    }
  }
  function lost() {
    if (controller.signal.aborted) return;
    down();
    retry = setTimeout(start, 1000);
  }
  function stop() {
    controller.abort();
    clearTimeout(retry);
    socket?.close();
    signal.removeEventListener('abort', stop);
  }
  signal.addEventListener('abort', stop, { once: true });
  if (!signal.aborted) void start();
  return stop;
}

export async function connectDarkex(symbols, book, feedDown, signal, includeDepth = true) {
  const response = await fetch(hub + '/negotiate?negotiateVersion=1', {
    method: 'POST', signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
  });
  if (!response.ok) throw Error('Darkex negotiation HTTP ' + response.status);
  const { connectionToken } = await response.json();
  if (!connectionToken) throw Error('Darkex negotiation omitted its connection token');
  const ws = new WebSocket(hub.replace('https:', 'wss:') + '?id=' + encodeURIComponent(connectionToken));
  const send = frame => ws.send(JSON.stringify(frame) + separator);
  const states = new Map();
  let deadline = setTimeout(() => ws.close(), 8000);
  const ping = setInterval(() => {
    if (ws.readyState === WebSocket.OPEN) send({ type: 6 });
  }, 10000);
  ws.addEventListener('close', () => {
    clearTimeout(deadline);
    clearInterval(ping);
  }, { once: true });
  ws.addEventListener('open', () => send({ protocol: 'json', version: 1 }));
  ws.addEventListener('message', ({ data }) => {
    if (signal.aborted) return;
    const at = clock();
    for (const payload of data.split(separator).filter(Boolean)) {
      const frame = JSON.parse(payload);
      if (frame.target === 'Connected') {
        for (const symbol of symbols) {
          send({ type: 1, invocationId: symbol, target: 'Subscribe',
            arguments: ['darkex.com', symbol, 2, 50] });
        }
        continue;
      }
      if (frame.target === 'Error' || frame.error) {
        console.error('Darkex subscription:', frame.arguments?.[0]?.message ?? frame.error);
        ws.close();
        return;
      }
      const row = frame.arguments?.[0];
      const symbol = row?.p;
      if (!symbols.includes(symbol) || row.o !== 'futures' || !Number.isSafeInteger(row.s) ||
          !Number.isSafeInteger(row.t) || !Array.isArray(row.b) || !Array.isArray(row.a)) continue;
      let { sequence, bids, asks } = states.get(symbol) ?? {};
      if (frame.target === 'OrderBookSnapshot') {
        bids = new Map();
        asks = new Map();
      } else if (frame.target === 'OrderBookUpdate') {
        if (sequence !== undefined && row.s <= sequence) continue;
        if (sequence === undefined || row.s !== sequence + 1) {
          feedDown();
          ws.close();
          return;
        }
      } else continue;
      states.set(symbol, { sequence: row.s, bids, asks });
      clearTimeout(deadline);
      deadline = setTimeout(() => ws.close(), 8000);
      updateSide(bids, row.b);
      updateSide(asks, row.a);
      if (!includeDepth) {
        let bid = 0, ask = Infinity;
        for (const price of bids.keys()) if (price > bid) bid = price;
        for (const price of asks.keys()) if (price < ask) ask = price;
        if (bid > 0 && Number.isFinite(ask) && ask > bid) book(symbol, { at, exchangeMs: row.t, bid, ask });
        else feedDown();
        continue;
      }
      const levels = {
        bids: [...bids].sort(([a], [b]) => b - a).slice(0, 50),
        asks: [...asks].sort(([a], [b]) => a - b).slice(0, 50),
      };
      const bid = levels.bids[0]?.[0], ask = levels.asks[0]?.[0];
      if (bid > 0 && ask > bid) book(symbol, { at, exchangeMs: row.t, bid, ask, levels });
      else feedDown();
    }
  });
  return ws;
}

export function darkexPublicAdapter(symbol) {
return {
  id: 'binance-darkex',
  venue: 'Darkex',
  referenceVenue: 'Binance',
  discover: () => [symbol],
  subscribe({ book, trade, referenceBook, down, signal }) {
    const stopDarkex = reconnecting(s => connectDarkex([symbol], book, () => down('execution'), s),
      () => down('execution'), signal);
    const stopBinance = reconnecting(s => {
      const ws = new WebSocket('wss://fstream.binance.com/market/stream?streams=' + symbol.toLowerCase() + '@aggTrade');
      let lastId;
      ws.addEventListener('message', ({ data: raw }) => {
        if (s.aborted) return;
        const { data } = JSON.parse(raw);
        if (data?.e !== 'aggTrade') return;
        if (lastId !== undefined && data.a !== lastId + 1) down('reference');
        lastId = data.a;
        trade(symbol, { at: clock(), price: Number(data.p), exchangeMs: data.T, eventMs: data.E, id: data.a });
      });
      return ws;
    }, () => down('reference'), signal);
    const stopReferenceBook = referenceBook && reconnecting(s => {
      const ws = new WebSocket('wss://fstream.binance.com/public/stream?streams=' + symbol.toLowerCase() + '@bookTicker');
      ws.addEventListener('message', ({ data: raw }) => {
        if (s.aborted) return;
        const { data } = JSON.parse(raw);
        if (data?.s === symbol) referenceBook(symbol, {
          at: clock(), exchangeMs: data.E, bid: Number(data.b), ask: Number(data.a),
        });
      });
      return ws;
    }, () => down('referenceBook'), signal);
    return () => { stopDarkex(); stopBinance(); stopReferenceBook?.(); };
  },
};
}

export default darkexPublicAdapter('BTCUSDT');
