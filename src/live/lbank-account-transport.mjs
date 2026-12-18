import { randomUUID } from 'node:crypto';
import { createLbankTransport } from './lbank-transport.mjs';
import { createLbankNewEngineTransport } from './lbank-new-engine-transport.mjs';

// Kharaki selects the signed-in account's engine once at startup. Its thresholds,
// sizing, cooldowns and exits are independent of this protocol adapter.
export async function createLbankAccountTransport({ library, legacyTransport, ...options } = {}) {
  const lib = library ?? await import('../lbank/lbank-lib.mjs');
  const legacy = legacyTransport ?? await createLbankTransport({ library: lib, ...options });
  let selected = legacy, identity;
  const readIdentity = () => lib.accountPageRequest({ operation: 'identity' });
  return {
    get engine() { return identity?.engine; },
    async accountFingerprint() {
      const current = await readIdentity();
      return current.engine === identity?.engine ? current.uid : null;
    },
    async researchAccountUid() { return (await readIdentity()).uid; },
    async warm() {
      identity = await readIdentity();
      if (identity.engine === 'V2') { await legacy.warm(); return; }
      if (identity.engine !== 'V3') throw Error('lbank_account_engine_unsupported');
      const metadata = await lib.accountPageRequest({ operation: 'metadata', pinnedUid: identity.uid });
      if (metadata.uid !== identity.uid) throw Error('lbank_account_changed');
      const client = async (operation, params = {}) => {
        const started = performance.now();
        const result = await lib.accountPageRequest({ operation, params, id: randomUUID(), pinnedUid: identity.uid });
        if (!result?.ok && !result?.code) throw Error('lbank_v3_request_outcome_unknown:' + operation);
        return { status: 200, code: result.ok ? 200 : result.code, data: result.data,
          timing: { node_total_ms: performance.now() - started, page_total_ms: result.elapsedMs,
            fetch_started_wall_ms: result.sentAt } };
      };
      const publicRequest = ({ path }) => {
        if (path.startsWith('/cfd/instrment/v1/instrumentConfig?')) return client('catalog');
        if (path.startsWith('/cfd/instrment/v1/tradeRuleDetail?'))
          return client('rules', Object.fromEntries(new URLSearchParams(path.split('?')[1])));
        throw Error('lbank_v3_public_path_unsupported');
      };
      selected = createLbankNewEngineTransport(legacy, { connect: async () => client, publicRequest, warmLegacy: false });
      await selected.warm();
      await lib.disableLegacyNetworkTiming?.();
    },
    request(input) { return selected.request(input); },
    marginBalance() { return selected.marginBalance(); },
    close() { return selected.close(); },
  };
}
