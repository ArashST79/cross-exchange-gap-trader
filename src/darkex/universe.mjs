const marketHub = 'https://socket.darkex.com/PublicMarketData';
const delimiter = String.fromCharCode(30);

async function getJson(url, options = {}) {
  const response = await fetch(url, { signal: AbortSignal.timeout(6000), ...options });
  if (!response.ok) throw Error(new URL(url).hostname + ' returned HTTP ' + response.status);
  return response.json();
}

async function discoverDarkexBooks() {
  const { connectionToken } = await getJson(marketHub + '/negotiate?negotiateVersion=1', { method: 'POST' });
  if (!connectionToken) throw Error('Darkex did not return a public market connection token');
  const ws = new WebSocket(marketHub.replace('https:', 'wss:') + '?id=' + encodeURIComponent(connectionToken));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(Error('Darkex did not send its futures catalog'));
      ws.close();
    }, 6000);
    ws.addEventListener('open', () => ws.send(JSON.stringify({ protocol: 'json', version: 1 }) + delimiter));
    ws.addEventListener('close', () => {
      clearTimeout(timer);
      reject(Error('Darkex disconnected before returning its futures catalog'));
    });
    ws.addEventListener('message', ({ data }) => {
      for (const payload of data.split(delimiter).filter(Boolean)) {
        let frame;
        try { frame = JSON.parse(payload); } catch { continue; }
        const books = frame.target === 'Connected' && frame.arguments?.[0]?.availableOrderBooks;
        if (!Array.isArray(books)) continue;
        resolve(books);
        ws.close();
        break;
      }
    });
  });
}

export async function discoverSharedPerpetuals() {
  const [books, catalog] = await Promise.all([
    discoverDarkexBooks(), getJson('https://fapi.binance.com/fapi/v1/exchangeInfo'),
  ]);
  if (!Array.isArray(catalog.symbols)) throw Error('Binance futures catalog is missing');
  const binance = new Set(catalog.symbols.filter(row => row.status === 'TRADING' &&
    row.contractType === 'PERPETUAL' && row.quoteAsset === 'USDT').map(row => row.symbol));
  const darkex = new Set(books.filter(row => row.orderBookType === 2 &&
    /^[A-Z0-9]+USDT$/.test(row.symbol)).map(row => row.symbol));
  const shared = [...darkex].filter(symbol => binance.has(symbol)).sort();
  if (!shared.length) throw Error('No matching Binance and Darkex perpetuals were found');
  return { darkex: darkex.size, shared };
}
