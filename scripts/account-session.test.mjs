import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { resolve, join } from 'node:path';

// Run the real helper lifecycle with inert browser, filesystem and account
// dependencies. This harness cannot connect to a browser or send an order.
const script = (await readFile(new URL('./account-session.mjs', import.meta.url), 'utf8'))
  .replace(/^import .*;\n/gm, '')
  .replace(/^const \{ findPage, CDP \} = await import\([^\n]+\);\n/m, '')
  .replace(/^const \{ createLbankTransport \} = await import\([^\n]+\);\n/m, '');
const execute = new Function('deps', `const { mkdir, resolve, join, acquireLock, acquireAccountRuntime,
  accountRuntimePaths, openVenueRestrictionGuard, LbankFuturesBroker, findPage, CDP,
  createLbankTransport, bindConfirmedRunLimit, process, setTimeout } = deps; return (async () => { ${script} })();`);
const oldKey = 'a'.repeat(64), newKey = 'b'.repeat(64);

async function run({ mode = 'prepare', old = null, identities = [{ loggedIn: true, uid: 'old-uid' }, { loggedIn: false, uid: null }],
  flat = true, orders = 0, lockError = null, guardAllowed = true, abortAfterLogout = false } = {}) {
  const events = [], messages = [];
  const process = new EventEmitter(); process.argv = ['node', 'helper', mode]; process.connected = true;
  process.env = { LBANK_RUNTIME_DIR: '/offline-test-runtime', LBANK_SWITCH_OLD_ACCOUNT_KEY: old ?? '' };
  process.send = (value, callback) => { messages.push(value); callback?.(); };
  process.disconnect = () => { process.connected = false; };
  let current = identities[0];
  class CDP {
    connected = false;
    async connect() { this.connected = true; return this; }
    async send() { events.push('focus'); }
    async eval(code) {
      if (code.includes('const kind =')) {
        const kind = /const kind = "(logout|login)"/.exec(code)?.[1];
        events.push(kind);
        if (kind === 'logout' && abortAfterLogout) process.emit('message', { type: 'abort' });
        return true;
      }
      current = identities.shift() ?? current;
      events.push('identity'); return current;
    }
    close() { this.connected = false; events.push('browser-close'); }
  }
  await execute({ mkdir: async () => {}, resolve, join,
    bindConfirmedRunLimit: async () => events.push('bind-limit'),
    acquireLock: async () => { events.push('runtime-lock'); return { release: async () => events.push('runtime-release') }; },
    acquireAccountRuntime: async ({ accountIdentity }) => {
      events.push('account-lock'); if (lockError) throw Error(lockError);
      return { accountKey: accountIdentity === 'old-uid' ? oldKey : newKey, restrictionPath: '/offline-restriction', release: async () => events.push('account-release') };
    },
    accountRuntimePaths: ({ accountIdentity }) => ({ accountKey: accountIdentity === 'old-uid' ? oldKey : newKey }),
    openVenueRestrictionGuard: async () => ({ observe: async () => ({ blocksEntries: false }), canEnter: () => guardAllowed }),
    LbankFuturesBroker: class { async account() { events.push('verify-flat'); return { flat, openOrderCount: orders }; } },
    findPage: async () => ({ webSocketDebuggerUrl: 'offline://browser' }), CDP,
    createLbankTransport: async () => ({ warm: async () => {}, accountIdentity: async () => current.uid,
      setObserver() {}, close: async () => { events.push('transport-close'); } }),
    process, setTimeout: fn => queueMicrotask(fn),
  });
  return { events, messages, exitCode: process.exitCode ?? 0 };
}

test('old-account logout happens only after account lock and successful flat verification', async () => {
  const { events, messages, exitCode } = await run();
  assert.equal(exitCode, 0);
  assert.ok(events.indexOf('account-lock') < events.indexOf('verify-flat'));
  assert.ok(events.indexOf('verify-flat') < events.indexOf('logout'));
  assert.ok(events.indexOf('logout') < events.indexOf('account-release'));
  assert.ok(events.includes('login'));
  assert.equal(messages.at(-1).result.phase, 'awaiting_login');
  assert.equal(messages.at(-1).result.oldAccountKey, oldKey);
  assert.ok(!JSON.stringify(messages).includes('old-uid'));
});

test('open exposure or another writer prevents any logout action', async () => {
  for (const setup of [{ flat: false }, { orders: 1 }, { lockError: 'account_writer_already_running_or_unverified' }]) {
    const { events, exitCode } = await run(setup);
    assert.equal(exitCode, 1);
    assert.ok(!events.includes('logout'));
    assert.ok(!events.includes('login'));
    assert.equal(events.at(-1), 'runtime-release');
  }
});

test('confirmation rejects the old identity before private account reads', async () => {
  const { events, messages, exitCode } = await run({ mode: 'confirm', old: oldKey });
  assert.equal(exitCode, 1);
  assert.ok(!events.includes('verify-flat'));
  assert.equal(messages.at(-1).reason, 'account_switch_same_account');
});

test('new identity confirmation verifies flatness and preserves saved restrictions', async () => {
  for (const guardAllowed of [true, false]) {
    const { events, messages, exitCode } = await run({ mode: 'confirm', old: oldKey,
      identities: [{ loggedIn: true, uid: 'new-uid' }], guardAllowed });
    assert.ok(events.includes('verify-flat'));
    assert.ok(!events.includes('logout'));
    assert.equal(events.includes('bind-limit'), guardAllowed);
    if (guardAllowed) { assert.equal(exitCode, 0); assert.equal(messages.at(-1).result.accountKey, newKey); }
    else { assert.equal(exitCode, 1); assert.equal(messages.at(-1).reason, 'new_account_entries_restricted'); }
    assert.ok(!JSON.stringify(messages).includes('new-uid'));
  }
});

test('a logged-out browser opens its official login without account mutations', async () => {
  const { events, messages } = await run({ identities: [{ loggedIn: false, uid: null }] });
  assert.ok(events.includes('login'));
  assert.ok(!events.includes('verify-flat'));
  assert.ok(!events.includes('account-lock'));
  assert.equal(messages.at(-1).result.oldAccountKey, null);
});

test('interrupted logout handoff releases ownership and remains incomplete', async () => {
  const { events, messages, exitCode } = await run({ abortAfterLogout: true });
  assert.equal(exitCode, 1);
  assert.equal(messages.at(-1).reason, 'account_switch_interrupted');
  assert.ok(events.includes('account-release'));
  assert.ok(!events.includes('login'));
});
