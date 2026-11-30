// Account-switch helper: private reads plus the exchange's own logout/login UI.
// Never sends orders, changes leverage, clears storage or resets restrictions.
import { mkdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { acquireLock } from '../src/live/lock.mjs';
import { acquireAccountRuntime, accountRuntimePaths } from '../src/live/account-runtime.mjs';
import { openVenueRestrictionGuard } from '../src/live/venue-restrictions.mjs';
import { LbankFuturesBroker } from '../src/live/lbank-broker.mjs';
import { bindConfirmedRunLimit } from '../src/live/account-run-limit.mjs';

const mode = process.argv[2];
if (!['prepare', 'confirm'].includes(mode)) throw Error('invalid_account_switch_mode');
process.env.CDP_HOST ??= '127.0.0.1'; process.env.CDP_PORT ??= '18800';
const { findPage, CDP } = await import('../src/lbank/cdp.mjs');
const { createLbankTransport } = await import('../src/live/lbank-transport.mjs');
const directory = resolve(process.env.LBANK_RUNTIME_DIR ?? 'journals/lbank-cycle');
const oldKey = process.env.LBANK_SWITCH_OLD_ACCOUNT_KEY || null;
let runtimeLock, accountRuntime, transport, client, target;
let aborted = false;
process.on('disconnect', () => { aborted = true; });
process.on('message', message => { if (message?.type === 'abort') aborted = true; });
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { aborted = true; });
const emit = value => new Promise(resolve => {
  if (!process.connected) { resolve(); return; }
  process.send(value, () => resolve());
});
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function browser() {
  if (client?.connected) return client;
  target = await findPage();
  if (!target) throw Error('browser_unavailable');
  client = await new CDP(target.webSocketDebuggerUrl).connect();
  return client;
}

async function identity() {
  const tab = await browser();
  return tab.eval(`(() => {
    try {
      const persisted = JSON.parse(localStorage.getItem('persist:root') || '{}');
      const state = persisted.state || persisted;
      const user = JSON.parse(localStorage.getItem('userInfo') || '{}');
      const uid = String(user.openId ?? '');
      return { loggedIn: Boolean(state.auth?.token), uid: /^[A-Za-z0-9_-]{1,128}$/.test(uid) ? uid : null };
    } catch { return { loggedIn: false, uid: null }; }
  })()`);
}

async function clickOfficialControl(kind) {
  const tab = await browser();
  await tab.send('Page.bringToFront');
  // Only controls actually present and visible in the official page are used.
  // A collapsed account menu or confirmation is left to the user.
  return tab.eval(`(() => {
    const kind = ${JSON.stringify(kind)};
    const names = kind === 'logout' ? /^(?:log\\s*out|sign\\s*out|خروج|خروج از حساب|خروج از حساب کاربری)$/i
      : /^(?:log\\s*in|sign\\s*in|ورود|ورود به حساب|ورود به حساب کاربری)$/i;
    const visible = el => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
    const elements = [...document.querySelectorAll('a,button,[role="button"],[role="menuitem"]')];
    const loginPath = /(?:^|\\/)(?:login|sign-in|signin)(?:\\/|$)/i;
    if (kind === 'login' && loginPath.test(location.pathname)) return true;
    const exact = elements.find(el => visible(el) && names.test((el.innerText || el.getAttribute('aria-label') || '').trim())) ||
      (kind === 'login' && elements.find(el => {
        if (el.tagName !== 'A' || !el.href || !visible(el)) return false;
        const link = new URL(el.href, location.href);
        return link.protocol === 'https:' && ['lbank.com','www.lbank.com'].includes(link.hostname) && loginPath.test(link.pathname);
      }));
    if (!exact) return false;
    if (exact.tagName === 'A' && exact.href) {
      const link = new URL(exact.href, location.href);
      if (link.protocol !== 'https:' || !['lbank.com','www.lbank.com'].includes(link.hostname)) return false;
    }
    exact.click(); return true;
  })()`);
}

async function verifiedAccount() {
  transport = await createLbankTransport();
  await transport.warm();
  const uid = await transport.accountIdentity();
  accountRuntime = await acquireAccountRuntime({ accountIdentity: uid });
  const guard = await openVenueRestrictionGuard({ path: accountRuntime.restrictionPath,
    accountKey: accountRuntime.accountKey });
  let refused = false;
  transport.setObserver(async event => {
    const evidence = await guard.observe(event, { path: event.path, method: event.method });
    if (evidence.blocksEntries) refused = true;
  });
  const broker = new LbankFuturesBroker({ transport, journal: async () => {}, volumeMultiple: 1 });
  const account = await broker.account('BTCUSDT');
  if (refused) throw Error('account_verification_restricted');
  if (account.flat !== true || account.openOrderCount !== 0) throw Error('account_not_flat');
  return { uid, key: accountRuntime.accountKey, guard };
}

try {
  await mkdir(directory, { recursive: true });
  runtimeLock = await acquireLock(join(directory, 'live-multi.lock'));
  const current = await identity();
  if (mode === 'confirm') {
    if (!current.loggedIn) throw Error('account_login_required');
    if (!current.uid) throw Error('account_identity_unavailable');
    const currentKey = accountRuntimePaths({ accountIdentity: current.uid }).accountKey;
    if (oldKey && currentKey === oldKey) throw Error('account_switch_same_account');
    const verified = await verifiedAccount();
    if (oldKey && verified.key === oldKey) throw Error('account_switch_same_account');
    if (!verified.guard.canEnter()) throw Error('new_account_entries_restricted');
    await bindConfirmedRunLimit(directory, oldKey, verified.key);
    await emit({ type: 'account-switch-result', result: { phase: 'confirmed', accountKey: verified.key } });
  } else if (!current.loggedIn) {
    await clickOfficialControl('login');
    await emit({ type: 'account-switch-result', result: { phase: 'awaiting_login', oldAccountKey: null } });
  } else {
    if (!current.uid) throw Error('account_identity_unavailable');
    await emit({ type: 'account-switch-progress', state: { phase: 'verifying_old',
      oldAccountKey: accountRuntimePaths({ accountIdentity: current.uid }).accountKey } });
    const verified = await verifiedAccount();
    if (verified.uid !== current.uid) throw Error('account_identity_unavailable');
    await transport.close(); transport = null;
    await emit({ type: 'account-switch-progress', state: { phase: 'awaiting_logout', oldAccountKey: verified.key } });
    await clickOfficialControl('logout');
    let after;
    for (;;) {
      if (aborted) throw Error('account_switch_interrupted');
      await pause(1000);
      try { after = await identity(); }
      catch { client?.close(); client = null; continue; }
      if (!after.loggedIn || (after.uid && after.uid !== verified.uid)) break;
    }
    if (!after.loggedIn) await clickOfficialControl('login').catch(() => {});
    await emit({ type: 'account-switch-result', result: {
      phase: after.loggedIn ? 'awaiting_confirmation' : 'awaiting_login', oldAccountKey: verified.key } });
  }
} catch (error) {
  const raw = error?.code ?? error?.message ?? '';
  await emit({ type: 'account-switch-error', reason: /^[a-z_]{1,100}$/.test(raw) ? raw : 'account_switch_failed' });
  process.exitCode = 1;
} finally {
  try { await transport?.close(); } finally {
    client?.close();
    try { await accountRuntime?.release(); } finally { await runtimeLock?.release(); }
  }
  if (process.connected) process.disconnect();
}
