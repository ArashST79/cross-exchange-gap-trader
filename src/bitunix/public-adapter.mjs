import { readFile } from 'node:fs/promises';
import { clock } from '../strategy.mjs';
import { normalizeBook, validateUniverse } from './market.mjs';

function stream({ url, ready, onMessage, down, signal }) {
  let socket, reconnect, ping;
  const open = () => {
    if (signal.aborted) return;
    const ws = new WebSocket(url);
    socket = ws;
    ws.addEventListener('open', () => {
      if (signal.aborted) return;
      if (ready) {
        ready(ws);
        ping = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ op: 'ping', ping: Math.floor(Date.now() / 1000) }));
        }, 10000);
      }
    });
    ws.addEventListener('message', event => {
      if (signal.aborted) return;
      let row;
      try { row = JSON.parse(event.data); } catch { return; }
      onMessage(row, clock());
    });
    ws.addEventListener('close', () => {
      clearInterval(ping);
      if (!signal.aborted) {
        down();
        reconnect = setTimeout(open, 1000);
      }
    });
  };
  open();
  return () => { clearTimeout(reconnect); clearInterval(ping); socket?.close(); };
}

export default {
  id: 'binance-bitunix',
  venue: 'Bitunix',
  referenceVenue: 'Binance',
  async discover() {
    const saved = JSON.parse(await readFile(new URL('../saved-pairs.json', import.meta.url), 'utf8'));
    return [...(await validateUniverse(saved)).instruments.keys()];
  },
  subscribe({ symbols, book, trade, down, signal }) {
    const stopBooks = stream({ url: 'wss://fapi.bitunix.com/public/', signal, down: () => down('execution'),
      ready: ws => ws.send(JSON.stringify({ op: 'subscribe',
        args: symbols.map(symbol => ({ symbol, ch: 'depth_book5' })) })),
      onMessage(row, at) { const quote = normalizeBook(row, at); if (quote) book(row.symbol, quote); } });
    const streams = symbols.map(symbol => symbol.toLowerCase() + '@aggTrade').join('/');
    const stopTrades = stream({ url: 'wss://fstream.binance.com/market/stream?streams=' + streams,
      signal, down: () => down('reference'), onMessage({ data }, at) {
        if (data?.e === 'aggTrade') trade(data.s,
          { at, price: Number(data.p), exchangeMs: data.T, eventMs: data.E, id: data.a });
      } });
    return () => { stopBooks(); stopTrades(); };
  },
};
