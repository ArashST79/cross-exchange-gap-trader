import assert from 'node:assert/strict';
import test from 'node:test';
import { createPageApi } from './page-api.mjs';

function fixture(onCommand) {
  const handlers = new Map();
  const calls = [];
  const cdp = {
    on: (event, handler) => handlers.set(event, handler),
    async send(command, params) {
      calls.push(command);
      if (onCommand) {
        const override = onCommand(command, params);
        if (override !== undefined) return override;
      }
      if (command === 'Runtime.evaluate') return { result: { objectId: params.uniqueContextId } };
      return { result: { value: params.objectId } };
    },
  };
  return {
    api: createPageApi(cdp, 'main', () => 'fixture'),
    calls,
    emit: (event, data) => handlers.get(event)(data),
    document(uniqueId, { origin = 'https://www.lbank.com', frameId = 'main' } = {}) {
      handlers.get('Runtime.executionContextCreated')({
        context: { uniqueId, origin, auxData: { isDefault: true, frameId } },
      });
    },
  };
}

test('concurrent requests reuse one helper in the trusted main document', async () => {
  const f = fixture();
  f.document('first');
  assert.deepEqual(await Promise.all([f.api.request('/one', 'GET', {}), f.api.request('/two', 'GET', {})]),
    ['first', 'first']);
  f.document('embedded', { frameId: 'subframe' });
  assert.equal(await f.api.request('/three', 'GET', {}), 'first');
  f.emit('Runtime.executionContextsCleared');
  f.document('foreign', { origin: 'https://example.test' });
  await assert.rejects(f.api.request('/four', 'GET', {}), /No active LBank/);
  f.document('second');
  assert.equal(await f.api.request('/five', 'GET', {}), 'second');
  assert.equal(f.calls.filter(x => x === 'Runtime.evaluate').length, 2);
});

test('navigation during helper installation prevents dispatch in the stale document', async () => {
  const gate = Promise.withResolvers();
  const f = fixture(command => command === 'Runtime.evaluate' ? gate.promise : undefined);
  f.document('old');
  const request = f.api.request('/fixture', 'POST', {});
  f.emit('Page.frameNavigated', { frame: { id: 'main', url: 'https://example.test/' } });
  gate.resolve({ result: { objectId: 'old' } });
  await assert.rejects(request, /page changed/);
  assert.ok(!f.calls.includes('Runtime.callFunctionOn'));
});

test('an ambiguous send is not replayed; a later independent read can prepare again', async () => {
  let fail = true;
  const f = fixture(command => {
    if (command === 'Runtime.callFunctionOn' && fail) throw Error('disconnected');
  });
  f.document('first');
  await assert.rejects(f.api.request('/fixture', 'POST', {}), /disconnected/);
  assert.equal(f.calls.filter(x => x === 'Runtime.callFunctionOn').length, 1);
  fail = false;
  assert.equal(await f.api.request('/read', 'GET', {}), 'first');
  assert.equal(f.calls.filter(x => x === 'Runtime.evaluate').length, 2);
});
