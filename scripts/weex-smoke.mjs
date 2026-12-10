// Live smoke test of the Weex adapter: status, price, one micro market round trip.
import { createWeexAdapter } from '../src/weex/adapter.mjs';

const adapter = createWeexAdapter({ directory: 'journals/weex' });
const symbol = 'BTCUSDT';

try {
  const status = await adapter.status();
  console.log('status', JSON.stringify({ balance: status.availableMargin, positions: status.positions, orders: status.openOrders }));

  const rules = await adapter.rules(symbol);
  console.log('rules', JSON.stringify({ contractId: rules.contractId, price: rules.price, taker: rules.takerFeeRate }));

  const leverage = await adapter.adjustLeverage({ symbol, leverage: 20 });
  console.log('leverage', leverage);

  const entry = await adapter.marketEntry({ symbol, side: 'long', size: 0.0001, leverage: 20 });
  console.log('entry', JSON.stringify(entry));
  if (!entry.orderId) throw Error('no order id');

  await new Promise(r => setTimeout(r, 1500));
  const detail = await adapter.orderDetail(entry.orderId);
  console.log('fill', JSON.stringify(detail));

  const close = await adapter.closePosition({ contractId: rules.contractId });
  console.log('close', close);

  await new Promise(r => setTimeout(r, 1500));
  const after = await adapter.status();
  console.log('after', JSON.stringify({ balance: after.availableMargin, positions: after.positions, orders: after.openOrders }));
} finally {
  await adapter.close();
}
