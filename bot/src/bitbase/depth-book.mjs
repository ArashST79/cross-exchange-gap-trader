export function createDepthBook(symbol) {
  let asks = new Map(), bids = new Map(), version = null;

  function apply(levels, rows) {
    for (const [price, quantity] of rows) {
      const p = Number(price), q = Number(quantity);
      if (!(p > 0) || !Number.isFinite(q) || q < 0) throw Error('Invalid Bitbase depth level');
      if (q === 0) levels.delete(p);
      else levels.set(p, q);
    }
  }

  return {
    snapshot(row) {
      const versionNumber = Number(row?.u);
      if (row?.s !== symbol || !Number.isSafeInteger(versionNumber) || versionNumber < 1)
        throw Error('Invalid Bitbase depth snapshot');
      asks = new Map();
      bids = new Map();
      apply(asks, row.a);
      apply(bids, row.b);
      version = versionNumber;
    },
    update(row) {
      if (row?.s !== symbol) return false;
      const first = Number(row.fu), last = Number(row.u);
      if (version === null || !Number.isSafeInteger(first) || !Number.isSafeInteger(last) ||
          first < 1 || last < first || first > version + 1) throw Error('Bitbase depth sequence gap');
      if (last <= version) return false;
      apply(asks, row.a);
      apply(bids, row.b);
      version = last;
      return true;
    },
    best() {
      let ask = Infinity, bid = 0;
      for (const price of asks.keys()) ask = Math.min(ask, price);
      for (const price of bids.keys()) bid = Math.max(bid, price);
      return bid > 0 && Number.isFinite(ask) && ask > bid ? { symbol, bid, ask } : null;
    },
  };
}
