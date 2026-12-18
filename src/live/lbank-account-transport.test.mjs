import test from 'node:test';
import assert from 'node:assert/strict';
import { createLbankAccountTransport } from './lbank-account-transport.mjs';

test('V2 keeps legacy requests and account identity; V3 never sends private calls to V2', async () => {
  for (const engine of ['V2', 'V3']) {
    let warms = 0, closed = 0, uid = 'account';
    const seen = [];
    const lib = { accountPageRequest: async req => {
      if (['identity', 'metadata'].includes(req.operation)) return { engine, uid };
      assert.equal(req.pinnedUid, 'account'); seen.push(req.operation);
      return { ok: true, data: req.operation === 'catalog' ? [{ instrument: { instrumentID: 'BTCUSDT' },
        futuresInstrumentExtend: { symbol: 100001, tradeIsOpen: true } }]
        : { result: { currencyWalletList: [{ currency: 'USDT', availableBalance: '100' }] } } };
    } };
    const legacy = { warm: async () => { warms++; }, close: async () => { closed++; },
      marginBalance: async () => 50, request: async () => { throw Error('unexpected legacy private request'); } };
    const t = await createLbankAccountTransport({ library: lib, legacyTransport: legacy });
    await t.warm();
    assert.equal(t.engine, engine);
    assert.equal(warms, engine === 'V2' ? 1 : 0);
    assert.equal(await t.marginBalance(), engine === 'V2' ? 50 : 100);
    assert.equal(await t.accountFingerprint(), 'account');
    uid = 'changed'; assert.equal(await t.accountFingerprint(), 'changed');
    await t.close(); assert.equal(closed, 1);
    if (engine === 'V3') assert.deepEqual(seen, ['catalog', 'wallet']);
  }
});
