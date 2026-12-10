export function bookChangeGap(attempt, rows) {
  const { side, dispatchAt, fillPrice, touch } = attempt;
  if (!attempt.fillPriceVerified || !(fillPrice > 0) || !(touch > 0) ||
      !Number.isFinite(dispatchAt) || !['buy', 'sell'].includes(side)) return null;

  const touchKey = side === 'buy' ? 'ask' : 'bid';
  let change = null;
  for (const row of rows) {
    if (row.venue !== 'lbank' || row.kind !== 'depth' || !Number.isFinite(row.exchangeMs) ||
        !(row.receiptMs >= dispatchAt) || !(row[touchKey] > 0) || row[touchKey] === touch) continue;
    if (!change || row.receiptMs < change.receiptMs) change = row;
  }
  if (!change) return null;

  let reference = null;
  for (const row of rows) {
    if (row.venue !== 'binance' || row.kind !== 'trade' || !(row.price > 0) ||
        !Number.isFinite(row.exchangeMs) || row.exchangeMs > change.exchangeMs) continue;
    if (!reference || row.exchangeMs > reference.exchangeMs ||
        (row.exchangeMs === reference.exchangeMs && row.receiptMs > reference.receiptMs)) reference = row;
  }
  if (!reference) return null;

  const bps = (side === 'buy' ? reference.price / fillPrice - 1 : fillPrice / reference.price - 1) * 10_000;
  return { bps, binancePrice: reference.price, binanceExchangeMs: reference.exchangeMs,
    lbankExchangeMs: change.exchangeMs, lbankReceiptMs: change.receiptMs,
    lbankTouchBefore: touch, lbankTouchAfter: change[touchKey] };
}
