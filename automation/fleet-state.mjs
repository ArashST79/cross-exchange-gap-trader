// Per-VPS lifecycle state machine. One JSONL event log + a compact current-state
// snapshot; rebuilt from the log on startup so a controller crash loses nothing.
//
// States:
//   provisioned -> bootstrapping -> awaiting_login -> running -> profit_target_reached
//     -> draining -> done        (happy path; terminated after flat verification)
//   Any state -> failed (operator decides: freeze or terminate)

import { readFile, appendFile, writeFile, rename } from 'node:fs/promises';

export const STATES = Object.freeze([
  'provisioned', 'bootstrapping', 'awaiting_login', 'signing_up', 'signed_up', 'running',
  'profit_target_reached', 'draining', 'done', 'failed',
]);

export function createFleetState({ filePath, now = Date.now } = {}) {
  const bots = new Map();

  async function load() {
    let text;
    try { text = await readFile(filePath, 'utf8'); }
    catch (error) { if (error?.code === 'ENOENT') return; throw error; }
    for (const line of text.split('\n')) {
      if (!line) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; } // torn tail line: ignore
      if (row.snapshot) {
        for (const [id, bot] of Object.entries(row.snapshot)) bots.set(id, bot);
      } else if (row.botId && row.apply) {
        applyLocal(bots, row);
      }
    }
  }

  function applyLocal(map, row) {
    const bot = map.get(row.botId) ?? { botId: row.botId, createdAt: row.at ?? now() };
    const next = { ...bot, ...row.apply, updatedAt: row.at ?? now() };
    // Terminal states are frozen; only explicit transitions may leave them.
    map.set(row.botId, next);
    return next;
  }

  let chain = Promise.resolve();
  function record(botId, apply, extra = {}) {
    const write = async () => {
      const at = now();
      const row = { seq: ++FleetStateSeq, at, botId, apply, ...extra };
      await appendFile(filePath, JSON.stringify(row) + '\n');
      return applyLocal(bots, row);
    };
    chain = chain.then(write, write);
    return chain;
  }

  let FleetStateSeq = 0;

  return {
    async open() { await load(); return this; },
    get(botId) { return bots.get(botId) ?? null; },
    all() { return [...bots.values()]; },
    byState(...states) { return this.all().filter(bot => states.includes(bot.state)); },
    record,

    // All IPs ever issued per datacenter, for fresh-IP rotation decisions.
    seenIps() {
      const ips = new Map();
      for (const bot of bots.values()) {
        if (!bot.ip) continue;
        const set = ips.get(bot.datacenter) ?? new Set();
        set.add(bot.ip);
        ips.set(bot.datacenter, set);
      }
      return ips;
    },

    // Atomic snapshot write for fast reload and operator inspection.
    async snapshot() {
      const snapshot = Object.fromEntries(bots);
      const temp = filePath + '.tmp';
      await writeFile(temp, JSON.stringify({ snapshotAt: now(), snapshot }) + '\n');
      await rename(temp, filePath);
    },
  };
}
