import assert from 'node:assert/strict';
import test from 'node:test';
import { createDirectBitbaseAdapter } from './direct-adapter.mjs';
import { PATHS } from './service.mjs';

async function fixture({ loseAck = false, restricted = false } = {}) {
  let now = 1000, open = false;
  const writes = [];
  const adapter = await createDirectBitbaseAdapter({
    session: { accountId: '42', symbol: 'btc_usdt', headers: { authorization: 'Bearer fixture' } },
    clock: () => now,
    transport: { async post({ path, method, body }) {
      const url = new URL(path, 'https://www.bitbase.com');
      if (method === 'POST') writes.push([url.pathname, Object.fromEntries(new URLSearchParams(body))]);
      let result;
      switch (url.pathname) {
        case '/fapi/user/v1/account/info':
          result = { accountId: 42, allowTrade: true, allowOpenPosition: !restricted }; break;
        case PATHS.BALANCE:
          result = [{ coin: 'USDT', walletBalance: '100', openOrderMarginFrozen: '0' }]; break;
        case PATHS.ORDER_LIST:
          result = { total: 0, items: [] }; break;
        case PATHS.SYMBOL_CATALOG:
          result = { symbols: [{ symbol: 'btc_usdt', initLeverage: 20 }] }; break;
        case PATHS.POSITION_LEVERAGE_LIST:
          result = []; break;
        case PATHS.POSITION_LIST_ACTIVE:
          result = open ? [{ symbol: 'btc_usdt', positionSide: 'LONG', positionSize: '2', availableCloseSize: '2' }] : []; break;
        case PATHS.ORDER_CREATE:
          if (loseAck) throw Error('fixture acknowledgement lost');
          open = true; result = '123'; break;
        case PATHS.ORDER_CANCEL:
          result = true; break;
        case PATHS.POSITION_CLOSE_ALL:
          open = false; result = true; break;
        default: throw Error('Unexpected fixture endpoint');
      }
      return { status: 200, body: JSON.stringify({ returnCode: 0, result }), protocol: 'h2' };
    } },
  });
  return { adapter, writes, advance: ms => { now += ms; },
    entry: { symbol: 'btc_usdt', side: 'long', price: 100, quantity: 2, leverage: 20, requiredMargin: 10, expiresAt: 10000 } };
}

test('direct Bitbase verifies the account and encodes an IOC, cancellation and verified close', async () => {
  const { adapter, writes, entry } = await fixture();
  assert.equal((await adapter.status()).leverage, 20);
  assert.equal(await adapter.limitEntry(entry), '123');
  await adapter.cancel('123', entry.symbol);
  await assert.rejects(adapter.closePosition({ symbol: entry.symbol, side: 'LONG', quantity: 1 }), /position changed/);
  assert.equal(await adapter.closePosition({ symbol: entry.symbol, side: 'LONG', quantity: 2 }), 'acknowledged');
  assert.deepEqual(writes, [
    [PATHS.ORDER_CREATE, { symbol: 'btc_usdt', origQty: '2', price: '100', orderType: 'LIMIT', timeInForce: 'IOC', orderSide: 'BUY', positionSide: 'LONG' }],
    [PATHS.ORDER_CANCEL, { symbol: 'btc_usdt', orderId: '123' }],
    [PATHS.POSITION_CLOSE_ALL, { symbol: 'btc_usdt' }],
  ]);
});

test('direct Bitbase skips stale or restricted accounts and never retries a lost acknowledgement', async () => {
  const stale = await fixture();
  await stale.adapter.status();
  stale.advance(8000);
  assert.equal(await stale.adapter.limitEntry(stale.entry), null);
  assert.equal(stale.writes.length, 0);
  const restricted = await fixture({ restricted: true });
  await restricted.adapter.status();
  assert.equal(await restricted.adapter.limitEntry(restricted.entry), null);
  assert.equal(restricted.writes.length, 0);
  const lost = await fixture({ loseAck: true });
  await lost.adapter.status();
  await assert.rejects(lost.adapter.limitEntry(lost.entry), /acknowledgement lost/);
  assert.equal(lost.writes.length, 1);
});
