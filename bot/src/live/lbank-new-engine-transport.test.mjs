import test from 'node:test';
import assert from 'node:assert/strict';
import { ACTION, SEND, ORDERS, POSITIONS } from './lbank-broker.mjs';
import { createLbankNewEngineTransport } from './lbank-new-engine-transport.mjs';

test('new-engine routes IOC, cancellation, fills and a reduce-only short close through the same client', async () => {
  const symbol = 'EULUSDT';
  const calls = [];
  let leverage = '20000';
  const legacy = {
    warm: async () => {},
    request: async ({ path }) => {
      assert.match(path, /instrumentConfig/);
      return { code: 200, data: [{ instrument: { instrumentID: symbol },
        futuresInstrumentExtend: { symbol: 100372, tradeIsOpen: true } }] };
    },
    close: async () => {},
  };
  const transport = createLbankNewEngineTransport(legacy, { connect: async () => async (op, body) => {
    calls.push([op, body]);
    if (op === 'leverage') leverage = '2000';
    const data = {
      positions: { perpetualPositions: body.queryPositionConfig ? [1, 2].map(positionIdx =>
        ({ symbol, positionIdx, positionMode: 3, leverage })) : [] },
      create: { orderId: '18446744073709551614' },
      orders: { orders: [] },
      fills: { list: [{ symbol, orderId: '18446744073709551614', execId: '1', execQty: '5',
        execPrice: '1.40', execTime: '1796076121442' }] },
    }[op];
    return { code: 200, data };
  } });
  await transport.warm();
  await transport.request({ path: '/cfd/position/v1/setMultiLeverage',
    body: { instrumentID: symbol, longLeverage: 20, shortLeverage: 20 } });
  assert.deepEqual(calls.find(([op]) => op === 'leverage'), ['leverage',
    { symbolId: 100372, positionIdx: 1, newBuyLeverageE2: '20', newSellLeverageE2: '20' }]);
  const order = await transport.request({ path: SEND,
    body: { InstrumentID: symbol, Direction: '1', OffsetFlag: '0', OrderPriceType: '0', OrderType: '1', Price: 1.4, Volume: 5 } });
  const orderId = order.data.OrderSysID;
  assert.equal(orderId, '18446744073709551614');
  await transport.request({ path: ACTION, body: { OrderSysID: orderId } });
  const fills = await transport.request({ path: '/cfd/query/v1.0/Trade?pageNo=1&pageSize=100' });
  assert.equal(fills.data[0].OrderSysID, orderId);
  await transport.request({ path: SEND,
    body: { InstrumentID: symbol, Direction: '0', OffsetFlag: '1', OrderPriceType: '4', OrderType: '1', Volume: 5 } });
  assert.deepEqual((await transport.request({ path: POSITIONS })).data, []);
  assert.deepEqual((await transport.request({ path: ORDERS })).data, []);
  assert.deepEqual(calls.filter(([op]) => op === 'create'), [
    ['create', { symbolId: 100372, positionIdx: 2, quantity: '5', qtyType: 'Quantity', side: 'Sell',
      orderType: 'Limit', price: '1.4', timeInForce: 'IOC', reduceOnly: false }],
    ['create', { symbolId: 100372, positionIdx: 2, quantity: '5', qtyType: 'Quantity', side: 'Buy',
      orderType: 'Market', timeInForce: 'IOC', reduceOnly: true }],
  ]);
  assert.deepEqual(calls.find(([op]) => op === 'cancel'), ['cancel', { orderId }]);
  await transport.close();
});
