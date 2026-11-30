// Explicit, user-operated account switching. No trading or credential storage.
import { mkdir, readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

export const accountSwitchFile = 'account-switch.json';
const phases = new Set(['idle', 'stopping', 'verifying_old', 'awaiting_logout',
  'awaiting_login', 'awaiting_confirmation', 'checking_login', 'confirmed', 'failed']);
const validKey = value => value === null || (typeof value === 'string' && /^[a-f0-9]{64}$/.test(value));
const messages = {
  idle: 'Use Switch account to sign in with another account.',
  stopping: 'Waiting for the bot to stop and finish managing positions.',
  verifying_old: 'Verifying that the old account is flat with no open orders.',
  awaiting_logout: 'In the LBank window, use the account menu to log out. Complete any logout confirmation.',
  awaiting_login: 'Sign into the new account in the LBank window, then click Confirm new login.',
  awaiting_confirmation: 'A different login was detected. Click Confirm new login to verify it.',
  checking_login: 'Checking the new login and its account state.',
  confirmed: 'New account confirmed. Trading starts only when you press Start.',
  failed: 'Account switch needs attention. Resolve the message below before starting.',
};
const errors = {
  account_not_flat: 'The account still has positions or open orders. Finish managing them before switching.',
  account_switch_same_account: 'This is still the previous account. Log out and sign into the new account.',
  account_login_required: 'Log into the new account in the LBank browser first.',
  account_identity_unavailable: 'The browser account identity could not be verified.',
  account_verification_restricted: 'The account check was restricted. Resolve the account access issue first.',
  new_account_entries_restricted: 'The new account has a saved entry restriction. Review it before starting.',
  account_writer_already_running_or_unverified: 'Another process owns this account. Stop that process safely first.',
  lock_held: 'A runner still owns this runtime folder. Stop it safely before switching.',
  old_runner_did_not_stop_cleanly: 'The old runner did not finish cleanly. Verify its account state before retrying.',
  browser_unavailable: 'The dedicated LBank browser is unavailable. Run the launcher first.',
  account_switch_interrupted: 'The switch was interrupted. Verify the account and retry.',
  account_switch_state_invalid: 'The saved account-switch state needs review before trading can start.',
  account_switch_failed: 'Could not complete the account switch. Check the dedicated browser and retry.',
};

function safeError(error) {
  const code = error?.code ?? error?.message;
  return Object.hasOwn(errors, code) ? code : 'account_switch_failed';
}

export async function openAccountSwitch({ path, drainRunner, runHelper, now = Date.now }) {
  let state = { schema: 1, phase: 'idle', oldAccountKey: null, accountKey: null,
    loginReady: false, error: null, updatedAt: now() };
  let pending = null;
  let reserved = false;
  let writeChain = Promise.resolve();
  try {
    const saved = JSON.parse(await readFile(path, 'utf8'));
    if (saved.schema !== 1 || !phases.has(saved.phase) || !validKey(saved.oldAccountKey) ||
        !validKey(saved.accountKey) || !Number.isFinite(saved.updatedAt) ||
        (saved.phase === 'confirmed' && (typeof saved.accountKey !== 'string' ||
          saved.accountKey === saved.oldAccountKey))) throw Error('invalid');
    state = { schema: 1, phase: saved.phase, oldAccountKey: saved.oldAccountKey,
        accountKey: saved.accountKey, loginReady: saved.loginReady === true,
        error: Object.hasOwn(errors, saved.error) ? saved.error : null,
      updatedAt: saved.updatedAt };
    if (['stopping', 'verifying_old', 'awaiting_logout', 'checking_login'].includes(state.phase)) {
      state.phase = 'failed'; state.error = 'account_switch_interrupted';
    }
  } catch (error) {
    if (error.code !== 'ENOENT') state = { ...state, phase: 'failed', error: 'account_switch_state_invalid' };
  }
  const snapshot = () => ({ ...state, status: state.error ? errors[state.error] : messages[state.phase],
    canSwitch: !pending && !reserved && ['idle', 'confirmed', 'failed'].includes(state.phase),
    canConfirm: !pending && !reserved && state.loginReady && ['awaiting_login', 'awaiting_confirmation', 'failed'].includes(state.phase),
    busy: Boolean(pending || reserved), canStart: !pending && !reserved && (state.phase === 'idle' || state.phase === 'confirmed') });
  const save = patch => {
    state = { ...state, ...patch, updatedAt: now() };
    const text = JSON.stringify(state, null, 2) + '\n';
    writeChain = writeChain.catch(() => {}).then(async () => {
      await mkdir(dirname(path), { recursive: true });
      const temp = path + '.' + randomUUID() + '.tmp';
      try { await writeFile(temp, text, { flag: 'wx', mode: 0o600 }); await rename(temp, path); }
      finally { await unlink(temp).catch(() => {}); }
    });
    return writeChain;
  };
  const launch = operation => {
    pending = operation().catch(error => save({ phase: 'failed', error: safeError(error) }))
      .finally(() => { pending = null; });
    pending.catch(() => {});
  };
  const onProgress = async update => {
    if (!['verifying_old', 'awaiting_logout', 'awaiting_login', 'awaiting_confirmation'].includes(update?.phase)) return;
    const oldAccountKey = validKey(update.oldAccountKey) ? update.oldAccountKey : state.oldAccountKey;
    await save({ phase: update.phase, oldAccountKey,
      loginReady: state.loginReady || update.phase === 'awaiting_logout', error: null });
  };
  return {
    snapshot,
    allowsStart: () => !pending && !reserved && (state.phase === 'idle' || state.phase === 'confirmed'),
    expectedAccountKey: () => state.phase === 'confirmed' ? state.accountKey : null,
    async begin() {
      if (pending || reserved || !['idle', 'confirmed', 'failed'].includes(state.phase)) throw Error('account_switch_busy');
      reserved = true;
      try {
      await save({ phase: 'stopping', accountKey: null, loginReady: false, error: null });
      launch(async () => {
        await drainRunner();
        await save({ phase: 'verifying_old' });
        const result = await runHelper('prepare', { onProgress });
        if (!['awaiting_login', 'awaiting_confirmation'].includes(result?.phase) || !validKey(result.oldAccountKey)) {
          throw Error('account_switch_failed');
        }
        await save({ phase: result.phase, oldAccountKey: result.oldAccountKey, loginReady: true, error: null });
      });
      } finally { reserved = false; }
      return snapshot();
    },
    async confirm() {
      if (pending || reserved) throw Error('account_switch_busy');
      if (!state.loginReady || !['awaiting_login', 'awaiting_confirmation', 'failed'].includes(state.phase)) throw Error('account_switch_not_pending');
      // A corrupt state cannot discard the previous identity and authorize a
      // different run. Start a fresh reviewed switch instead.
      if (state.error === 'account_switch_state_invalid') throw Error('account_switch_state_invalid');
      reserved = true;
      try {
      await save({ phase: 'checking_login', error: null });
      launch(async () => {
        const result = await runHelper('confirm', { oldAccountKey: state.oldAccountKey });
        if (typeof result?.accountKey !== 'string' || !validKey(result.accountKey)) throw Error('account_identity_unavailable');
        if (state.oldAccountKey && result.accountKey === state.oldAccountKey) throw Error('account_switch_same_account');
        await save({ phase: 'confirmed', accountKey: result.accountKey, error: null });
      });
      } finally { reserved = false; }
      return snapshot();
    },
    settled: async () => { await pending; await writeChain; return snapshot(); },
  };
}
