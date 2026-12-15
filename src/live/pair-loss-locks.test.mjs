import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, unlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openPairLocks } from './pair-loss-locks.mjs';
import { LbankFuturesBroker } from './lbank-broker.mjs';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'pair-lock-'));
  const file = join(dir, 'locks.json');
  t.after(async () => { await unlink(file); await rmdir(dir); });
  return file;
}

function fills(close = 10, qty = 2) {
  return { fillsForOrder: async id => ({ fills: id === 'open'
    ? [1, 1].map(quantity => ({ price: 10, quantity, fee: 0.01 }))
    : [{ price: close, quantity: qty, fee: 0.02 }] }) };
}

async function position(lock, symbol, signalId, side = 'buy') {
  const emit = row => lock.observe({ signalId, ...row });
  emit({ event: 'order_intent', phase: 'open', symbol, side });
  emit({ event: 'exit_plan', quantity: 2 });
  for (const phase of ['open', 'close']) {
    emit({ event: 'order_ack', phase, orderId: phase });
    emit({ event: 'order_fill', phase, orderId: phase });
  }
  await lock.closed({ event: 'flat_verified_recovery', signalId, hadExposure: true });
}

test('losses after fees belong to each pair, survive restart and ignore unfilled signals', async t => {
  const file = await fixture(t);
  let locks = await openPairLocks(file);
  await position(locks, 'LYN', 'a');
  assert.equal((await locks.reconcile(fills())).net, -0.04);
  assert.equal(locks.blocked('LYN'), false);
  await position(locks, 'CFG', 'b');
  await locks.reconcile(fills(11));
  locks.observe({ event: 'order_intent', phase: 'open', symbol: 'LYN', signalId: 'c' });
  locks.observe({ event: 'flat_after_unfilled_entry', signalId: 'c' });
  assert.equal(locks.due(Date.now()), false);
  locks = await openPairLocks(file);
  await position(locks, 'LYN', 'd', 'sell');
  assert.equal((await locks.reconcile(fills(11))).losses, 2);
  assert.deepEqual((await openPairLocks(file)).blockedSymbols(), ['LYN']);
});

test('win or break-even resets the loss count and duplicate closes do not count', async t => {
  const locks = await openPairLocks(await fixture(t));
  for (const [id, price, expected] of [['a',9,1], ['b',11,0], ['c',9,1], ['d',10.02,0], ['e',9,1]]) {
    await position(locks, 'A', id);
    assert.equal((await locks.reconcile(fills(price))).losses, expected);
    await position(locks, 'A', id);
    assert.equal(locks.due(Date.now()), false);
  }
});

test('incomplete history holds only the affected pair until full fills arrive', async t => {
  const file = await fixture(t);
  const locks = await openPairLocks(file);
  await position(locks, 'A', 'a');
  assert.equal((await locks.reconcile(fills(9, 1))).pending, true);
  const restart = await openPairLocks(file);
  assert.deepEqual(restart.blockedSymbols(), ['A']);
  assert.equal((await restart.reconcile(fills(9))).losses, 1);
  assert.equal(restart.blocked('A'), false);
});

test('broker blocks IOC and fee entries while permitting reduce-only exits', async () => {
  const sent = [];
  const broker = new LbankFuturesBroker({ pairLocks: { blocked: () => true }, volumeMultiple: 1,
    authorization: { approved: true, grants: { submitOrders: true, cancelOrders: true },
      scope: { preset: 'Kharaki', symbols: ['LYN'], maxTotalNotionalUsdt: 100 } },
    journal: async () => {}, transport: { request: async req => {
      sent.push(req.body.OffsetFlag);
      return { code: 200, data: { OrderSysID: 'close1' } };
    } } });
  const order = { symbol: 'LYN', phase: 'open', price: 1, quantity: 1, side: 'sell', clientOrderId: 'test' };
  await assert.rejects(broker.submitIoc({ ...order, orderKind: 'ioc' }), /pair_entry_locked/);
  await assert.rejects(broker.submitIoc({ ...order, random: true, orderKind: 'market' }), /pair_entry_locked/);
  await broker.submitIoc({ ...order, phase: 'close', reduceOnly: true, timedMarketExit: true, orderKind: 'market' });
  assert.deepEqual(sent, ['1']);
});
