// Local restriction status/review. Never places orders, changes leverage, or
// clears an exchange-side restriction. Account reads require the signed-in tab.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { accountRuntimePaths, acquireAccountRuntime } from '../src/live/account-runtime.mjs';
import { openVenueRestrictionGuard } from '../src/live/venue-restrictions.mjs';
import { LbankFuturesBroker } from '../src/live/lbank-broker.mjs';

const args = process.argv.slice(2);
const mode = args[0] ?? 'status';
const help = `Usage:
  npm run lbank:restriction -- status
  npm run lbank:restriction -- clear --reviewed

Stop the bot before clear. Use clear only after resolving the access/restriction
with LBank (or renewing an expired login). It verifies a flat account with no
open orders and clears only this program's local entry block. No orders are sent.
The account is identified from the existing signed-in browser; no UID is printed.
Use the same OS user and LBANK_ACCOUNT_STATE_DIR as the trading process.
An obsolete writer lock can be recovered with --break-stale-lock only after its
original process is confirmed dead. An active/unverifiable owner is never removed.
`;
if (['--help', '-h', 'help'].includes(mode)) {
  console.log(help);
} else if (!['status', 'clear'].includes(mode) || args.slice(1).some(arg => !['--reviewed', '--break-stale-lock'].includes(arg))) {
  console.error(help); process.exitCode = 2;
} else if (mode === 'clear' && !args.includes('--reviewed')) {
  console.error('Clear requires --reviewed after the underlying issue is resolved.'); process.exitCode = 2;
} else {
  let transport, runtime;
  try {
    process.env.CDP_HOST ??= '127.0.0.1';
    process.env.CDP_PORT ??= '18800';
    const { createLbankTransport } = await import('../src/live/lbank-transport.mjs');
    transport = await createLbankTransport();
    await transport.warm();
    const accountIdentity = await transport.accountIdentity();
    const paths = mode === 'clear'
      ? (runtime = await acquireAccountRuntime({ accountIdentity, breakStale: args.includes('--break-stale-lock') }))
      : accountRuntimePaths({ accountIdentity });
    const guard = await openVenueRestrictionGuard({ path: paths.restrictionPath, accountKey: paths.accountKey });
    let restrictionDuringVerification = false;
    transport.setObserver(async event => {
      const classification = await guard.observe(event, { path: event.path, method: event.method });
      if (classification.blocksEntries) restrictionDuringVerification = true;
    });
    if (mode === 'clear') {
      const broker = new LbankFuturesBroker({ transport, journal: async () => {}, volumeMultiple: 1 });
      const account = await broker.account('BTCUSDT');
      if (restrictionDuringVerification) throw new Error('account_verification_restricted');
      await guard.clear({ reviewed: true, account, verifiedAt: Date.now(),
        note: 'Operator confirmed underlying access issue was resolved; fresh flat state verified.' });
    }
    let operations = null;
    try { operations = JSON.parse(await readFile(join(paths.directory, 'operational-status.json'), 'utf8')); }
    catch { /* A new account may not yet have observations. */ }
    console.log(JSON.stringify({ mode, accountKey: paths.accountKey, localPermission: guard.snapshot(),
      operations, exchangeRestrictionChanged: false, ordersSent: 0 }, null, 2));
  } catch (error) {
    const raw = error?.code ?? error?.message ?? '';
    const reason = /^[a-z0-9_]{1,120}$/.test(raw) ? raw : 'account_status_unavailable';
    console.error(JSON.stringify({ failed: true, reason, ordersSent: 0 }));
    process.exitCode = 1;
  } finally {
    try { await transport?.close(); } finally { await runtime?.release(); }
  }
}
