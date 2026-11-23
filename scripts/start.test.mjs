import test from 'node:test';
import assert from 'node:assert/strict';
import { parseEnv } from 'node:util';
import { prepareEnv, validPort } from './start.mjs';

test('fresh setup includes signing config and controls but never automatic trading', () => {
  const config = parseEnv(prepareEnv('LBANK_WEB_SIGNING_KEY_B64=fixture\nCDP_PORT=18800\nLBANK_ENABLE_LIVE=1'));
  assert.equal(config.LBANK_WEB_SIGNING_KEY_B64, 'fixture');
  assert.equal(config.CDP_PORT, '18800');
  assert.equal(config.DASHBOARD_ALLOW_LBANK_START, '1');
  assert.equal(config.LBANK_ENABLE_LIVE, '0');
  assert.equal(config.CDP_HOST, '127.0.0.1');
});
test('repeat setup preserves custom configuration and repairs empty signing value', () => {
  const original = '# my config\nCDP_PORT=18801\nLBANK_WEB_SIGNING_KEY_B64=\nCUSTOM="a b"\nLBANK_ENABLE_LIVE=1';
  const first = prepareEnv('CDP_PORT=18800\nLBANK_WEB_SIGNING_KEY_B64=fixture', original);
  const second = prepareEnv('CDP_PORT=18800\nLBANK_WEB_SIGNING_KEY_B64=fixture', first);
  assert.deepEqual(parseEnv(first), parseEnv(second));
  assert.equal(first, second);
  assert.equal(parseEnv(second).CDP_PORT, '18801');
  assert.equal(parseEnv(second).CUSTOM, 'a b');
  assert.equal(parseEnv(second).LBANK_WEB_SIGNING_KEY_B64, 'fixture');
  assert.equal(parseEnv(second).LBANK_ENABLE_LIVE, '0');
});
test('invalid ports fail before launching browser', () => {
  for (const value of ['abc', '', 80, 65536, 1.5]) assert.throws(() => validPort(value));
  assert.equal(validPort('18801'), 18801);
});
