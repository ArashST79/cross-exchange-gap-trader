import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { lbankAccountPage } from './v3-page.mjs';

function page({ mode = 2, uid = 'test-account' } = {}) {
  let writes = 0;
  const methods = ['postFutureTradingQueryLivingQueryWallet', 'postFutureTradingQueryLivingQueryPositions',
    'postFutureTradingQueryLivingQueryOrders', 'postFutureTradingQueryHisQueryTradeHis',
    'postFutureTradingQueryHisQueryOrdersHis', 'postTradingContractApiOrderCreate',
    'postTradingContractApiOrderCancel', 'postTradingContractApiPositionSetLeverage'];
  const sdk = Object.fromEntries(methods.map(name => [name, async () => {
    if (name === 'postTradingContractApiOrderCreate') writes++;
    return { orderId: '18446744073709551614' };
  }]));
  const context = vm.createContext({ location: { origin: 'https://www.lbank.com', pathname: '/perpetual/btcusdt' },
    localStorage: { getItem: () => '{}' }, performance, Date,
    __lbankKharakiV3_v1: { writes: new Map(), load: id => id === 573107
      ? { getAccountMode: () => mode, globalState: { get: fn => fn({ userInfo: { openId: uid } }) } } : sdk } });
  return { context, sdk, writes: () => writes, switchAccount: next => { uid = next; },
    call: input => vm.runInContext(`(${lbankAccountPage.toString()})(${JSON.stringify(input)})`, context) };
}

test('V3 read uses the current account; repeated write ID sends exactly once', async () => {
  const p = page();
  assert.equal((await p.call({ operation: 'metadata' })).engine, 'V3');
  const req = { operation: 'create', params: { quantity: '1' }, id: 'same', pinnedUid: 'test-account' };
  await Promise.all([p.call(req), p.call(req)]);
  assert.equal(p.writes(), 1);
  p.switchAccount('other');
  await assert.rejects(p.call(req), /account_changed/);
  assert.equal(p.writes(), 1);
});
test('V3 preserves a business rejection and does not retry it', async () => {
  const p = page();
  p.sdk.postTradingContractApiOrderCreate = async () => { throw { code: 20003 }; };
  const r = await p.call({ operation: 'create', id: 'once', pinnedUid: 'test-account' });
  assert.equal(r.ok, false); assert.equal(r.code, 20003);
});
test('V2 identity remains compatible; other account types are not misidentified as V3 futures', async () => {
  const p = page({ mode: 3 });
  await assert.rejects(p.call({ operation: 'metadata' }), /v3_futures_account_required/);
  p.context.location.pathname = '/futures/btcusdt';
  p.context.localStorage.getItem = key => JSON.stringify(key === 'userInfo'
    ? { accountMode: 1, openId: 'old-account' } : { state: { auth: { token: 'fixture' } } });
  const r = await p.call({ operation: 'identity' });
  assert.equal(r.engine, 'V2'); assert.equal(r.uid, 'old-account');
});
