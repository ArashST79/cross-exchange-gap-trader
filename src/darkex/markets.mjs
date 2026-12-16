import { connectDarkex, reconnecting } from './public-adapter.mjs';
import { clock } from '../strategy.mjs';

export function subscribeMarkets(symbols, { trade, reference, book, down, signal }) {
  const cleanups = [];
  for (let offset = 0; offset < symbols.length; offset += 25) {
    const group = symbols.slice(offset, offset + 25);
    const invalidate = feed => group.forEach(symbol => down(symbol, feed));
    const reset = () => invalidate('darkex');
    cleanups.push(reconnecting(s => connectDarkex(group, book, reset, s, false), reset, signal));
    for (const [channel, path] of [['aggTrade', 'market'], ['bookTicker', 'public']]) {
      const streams = group.map(s => s.toLowerCase() + '@' + channel).join('/');
      cleanups.push(reconnecting(s => {
        const ws = new WebSocket('wss://fstream.binance.com/' + path + '/stream?streams=' + streams);
        ws.addEventListener('message', event => {
          if (s.aborted) return;
          const { data } = JSON.parse(event.data);
          if (!group.includes(data?.s)) return;
          const at = clock();
          if (channel === 'aggTrade') trade(data.s, { at, id: data.a, exchangeMs: data.T, price: Number(data.p) });
          else reference(data.s, { at, exchangeMs: data.E, bid: Number(data.b), ask: Number(data.a) });
        });
        return ws;
      }, () => invalidate(channel), signal));
    }
  }
  return () => cleanups.forEach(stop => stop());
}
