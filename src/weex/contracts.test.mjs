import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ContractMap } from './contracts.mjs';

const map = () => new ContractMap(join(mkdtempSync(join(tmpdir(), 'weex-contracts-')), 'contracts.json'));

test('seeds the observed Bitcoin contract', () => {
  assert.equal(map().id('BTCUSDT'), '10000001');
});

test('an unmapped symbol is an explicit error, not a guess', () => {
  assert.throws(() => map().id('TAKEUSDT'), /contract_unknown/);
});

test('learned ids survive a reload', async () => {
  const first = map();
  await first.learn('takeusdt', 10002140);
  assert.equal(first.id('TAKEUSDT'), '10002140');
  assert.equal(await new ContractMap(first.path).load().then(m => m.id('TAKEUSDT')), '10002140');
});

test('learn is idempotent and case-insensitive', async () => {
  const m = map();
  await m.learn('TAKEUSDT', 10002140);
  await m.learn('takeusdt', 10002140);
  assert.deepEqual(Object.keys(m.map).filter(k => k === 'TAKEUSDT'), ['TAKEUSDT']);
});

test('has() reports membership without throwing', () => {
  const m = map();
  assert.equal(m.has('BTCUSDT'), true);
  assert.equal(m.has('NOPEUSDT'), false);
});
