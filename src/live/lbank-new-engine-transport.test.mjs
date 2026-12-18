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

test('V3 settings prime both hedge sides; 50x fee orders and partial position accounting retain their units', async () => {
  const calls = [];
  let leverage = 2000;
  const symbol = 'BTCUSDT';
  const transport = createLbankNewEngineTransport({ warm: async () => {}, close: async () => {},
    request: async () => ({ code: 200, data: [{ instrument: { instrumentID: symbol },
      futuresInstrumentExtend: { symbol: 100001, tradeIsOpen: true } }] }) },
    { connect: async () => async (op, body) => {
      calls.push([op, body]);
      if (op === 'leverage') leverage = Number(body.newBuyLeverageE2) * 100;
      return { code: 200, data: {
        tiers: { list: [{ leverageMultiplierLimit: '100', riskLimit: '1000000' }] },
        positions: { perpetualPositions: body.queryPositionConfig
          ? [1, 2].map(positionIdx => ({ symbol, positionIdx, positionMode: 3, leverage, userTag: '0' }))
          : [{ symbol, positionIdx: 2, side: 'SHORT', qty: '-0.01', leverage: '5000', entryPrice: '5000000000000', isIsolated: false }], cursor: '' },
        orders: { orders: [{ orderId: '1234', symbol, side: 'Sell', reduceOnly: true, orderQty: '0.05',
          cumulativeExecutedQty: '0.01', leavesQty: '0.04', averagePrice: '50000', orderStatus: 'PARTIALLY_FILLED' }] },
        create: { orderId: '1234' },
      }[op] };
    } });
  await transport.warm();
  const config = await transport.request({ path: '/cfd/action/v1.0/SendQryLeverage', body: { InstrumentID: symbol } });
  assert.equal(config.data[0].data.LongLeverage, 20);
  assert.equal(config.data[0].data.ShortMaxLeverage, 100);
  // Config reads, not only a leverage mutation, prepare an already-configured instrument.
  await transport.request({ path: SEND, body: { InstrumentID: symbol, Direction: '0', OffsetFlag: '0', OrderPriceType: '0', OrderType: '1', Price: 50000, Volume: 0.01 } });
  assert.equal(calls.at(-1)[1].positionIdx, 1);
  await transport.request({ path: '/cfd/position/v1/setMultiLeverage', body: { instrumentID: symbol, longLeverage: 50, shortLeverage: 50 } });
  assert.equal(calls.find(([op]) => op === 'leverage')[1].newBuyLeverageE2, '50');
  const p = (await transport.request({ path: POSITIONS })).data[0];
  assert.equal(p.Position, 0.01); assert.equal(p.OpenPrice, 50000); assert.equal(p.Leverage, 50); assert.equal(p.PositionSide, 'SHORT');
  const o = (await transport.request({ path: ORDERS })).data[0];
  assert.equal(o.FilledVolume, '0.01'); assert.equal(o.VolumeRemain, '0.04'); assert.equal(o.AvgPrice, '50000'); assert.equal(o.OffsetFlag, '1');
  await assert.rejects(transport.request({ path: '/unknown/private' }), /unsupported/);
});

test('V3 incomplete account pages cannot be mistaken for a flat account', async () => {
  const t = createLbankNewEngineTransport({ warm: async () => {}, request: async () => ({ code: 200,
    data: [{ instrument: { instrumentID: 'BTCUSDT' }, futuresInstrumentExtend: { symbol: 100001, tradeIsOpen: true } }] }) },
    { connect: async () => async () => ({ code: 200, data: { perpetualPositions: [], sumCount: 1, cursor: '' } }) });
  await t.warm();
  await assert.rejects(t.request({ path: POSITIONS }), /account_read_incomplete/);
});
