// Launch each verification in a fresh process so a previous account's pinned
// browser identity is never reused or reset in a trading process.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export function runAccountSwitchHelper(mode, { runtimeDirectory, oldAccountKey = null,
  onProgress = async () => {}, env = process.env } = {}) {
  if (!['prepare', 'confirm'].includes(mode)) return Promise.reject(Error('invalid_account_switch_mode'));
  if (oldAccountKey !== null && !/^[a-f0-9]{64}$/.test(oldAccountKey)) return Promise.reject(Error('account_identity_unavailable'));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('../../scripts/account-session.mjs', import.meta.url)), mode], {
      env: { ...env, LBANK_RUNTIME_DIR: runtimeDirectory, LBANK_SWITCH_OLD_ACCOUNT_KEY: oldAccountKey ?? '' },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
    });
    let result = null, failure = null, updates = Promise.resolve();
    child.on('message', message => {
      if (message?.type === 'account-switch-progress') {
        updates = updates.then(() => onProgress(message.state));
        updates.catch(() => { if (child.connected) child.send({ type: 'abort' }, () => {}); });
      } else if (message?.type === 'account-switch-result') result = message.result;
      else if (message?.type === 'account-switch-error') failure = message.reason;
    });
    child.once('error', () => reject(Error('account_switch_failed')));
    child.once('exit', code => {
      updates.then(() => {
        if (code === 0 && result) resolve(result);
        else reject(Error(/^[a-z_]{1,100}$/.test(failure ?? '') ? failure : 'account_switch_failed'));
      }, reject);
    });
  });
}
