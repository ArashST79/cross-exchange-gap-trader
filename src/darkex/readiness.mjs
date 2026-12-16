import { setTimeout as delay } from 'node:timers/promises';
import { sizingLeverage } from './execution.mjs';

const validLeverage = value => Number.isSafeInteger(value) && value > 0;
const positive = value => Number.isFinite(value) && value > 0;
const flat = account => account?.positions?.length === 0 && account?.openOrders?.length === 0;

// The contract and its tiers determine whether the pair supports 20x.
// A supported tier alone does not mean the account is configured to trade it.
export function orderTier(account, rows) {
  if (!validLeverage(account?.maxLeverage) || !validLeverage(account.leverage)) return { reason: 'invalid_leverage' };
  if (account.maxLeverage < sizingLeverage) return { reason: 'leverage_20x_unsupported' };
  if (Array.isArray(rows) && rows.length === 0) return { reason: 'tiers_missing' };
  if (!Array.isArray(rows) || rows.some(r => !validLeverage(r?.leverage) || !positive(r?.notional))) {
    return { reason: 'invalid_leverage_tiers' };
  }
  let tierLimit = 0;
  for (const tier of rows) {
    if (tier.leverage >= sizingLeverage) tierLimit = Math.max(tierLimit, tier.notional);
  }
  if (!tierLimit) return { reason: 'leverage_20x_unsupported' };
  return { leverage: sizingLeverage, tierLimit, defaultLeverage: account.leverage };
}

function entryTier(account, rows) {
  const tier = orderTier(account, rows);
  if (tier.reason) return tier;
  // Darkex can reject against the saved setting even when the order requests 20x.
  return tier.defaultLeverage === sizingLeverage ? tier : { reason: 'saved_leverage_not_20x' };
}

export function inspectReadiness(global, row, tier, time) {
  if (!global) return { reason: 'global_pending' };
  if (global.reason) return { reason: global.reason };
  if (time < global.at || time - global.at > 6000) return { reason: 'global_stale' };
  if (!global.flat) return { reason: 'global_exposure' };
  if (!row) return { reason: 'symbol_pending' };
  if (row.reason) return { reason: row.reason };
  if (time < row.at || time - row.at > 60000) return { reason: 'symbol_stale' };
  if (!flat(row.account)) return { reason: 'symbol_exposure' };
  if (!positive(global.available) || !positive(row.account.available)) return { reason: 'margin_unavailable' };
  if (!positive(row.account.step)) return { reason: 'invalid_contract_step' };
  if (!tier || time < tier.at || time - tier.at > 90000) return { reason: 'tiers_stale' };
  const selection = row.selection ?? entryTier(row.account, tier.rows);
  if (selection.reason) return selection;
  return { prepared: { ...selection, available: Math.min(global.available, row.account.available),
    step: row.account.step } };
}

// Keep reads off the signal path. Stagger symbols and bound concurrent work,
// including on the initial sweep. A failed read cannot leave a pair tradable.
export function startReadiness(venue, symbols, { now = Date.now, intervalMs = 200 } = {}) {
  if (!symbols.length) throw Error('Empty Darkex universe');
  const local = new Map(), tiers = new Map(), inflight = new Set();
  const controller = new AbortController();
  const { signal } = controller;
  const pause = ms => delay(ms, undefined, { signal }).catch(error => {
    if (error.name !== 'AbortError') throw error;
  });
  const firstGlobal = Promise.withResolvers(), firstSweep = Promise.withResolvers();
  let global, version = 0, priority;
  async function observeGlobal() {
    while (!signal.aborted) {
      const revision = version, at = now();
      try {
        const [account, orders] = await Promise.all([
          venue.call('account', { symbol: 'ETHUSDT' }), venue.call('open'),
        ]);
        if (revision === version) global = { at, available: account.available,
          flat: flat(account) && Array.isArray(orders) && !orders.length };
      } catch {
        if (revision === version) global = { reason: 'global_read_failed' };
      }
      firstGlobal.resolve();
      if (!signal.aborted) await pause(2000);
    }
  }

  async function update(symbol) {
    const at = now(), revision = version;
    const previous = tiers.get(symbol);
    const refresh = !previous || at < previous.at || at - previous.at >= 45000;
    const read = async action => venue.call(action, { symbol });
    const [account, tier] = await Promise.allSettled([
      read('account'), refresh ? read('tiers') : previous.rows,
    ]);
    if (signal.aborted || revision !== version) return;
    if (tier.status === 'rejected') tiers.delete(symbol);
    else if (refresh) tiers.set(symbol, { at, rows: tier.value });
    if (account.status === 'rejected') local.set(symbol, { reason: 'symbol_read_failed' });
    else if (tier.status === 'rejected') local.set(symbol, { reason: 'tiers_read_failed' });
    else local.set(symbol, { at, account: account.value, selection: entryTier(account.value, tier.value) });
  }

  async function observeSymbols() {
    const pending = new Set(symbols), jobs = new Set();
    let i = 0;
    while (!signal.aborted) {
      if (jobs.size >= 2) await Promise.race(jobs);
      if (signal.aborted) break;
      const symbol = priority ?? symbols[i++ % symbols.length];
      priority = undefined;
      if (!inflight.has(symbol)) {
        inflight.add(symbol);
        const job = update(symbol).finally(() => {
          inflight.delete(symbol);
          jobs.delete(job);
          if (pending.delete(symbol) && !pending.size) firstSweep.resolve();
        });
        jobs.add(job);
      }
      await pause(intervalMs);
    }
    await Promise.all(jobs);
  }

  const workers = [observeGlobal(), observeSymbols()];
  const inspect = (symbol, time = now()) => signal.aborted ? { reason: 'stopped' }
    : inspectReadiness(global, local.get(symbol), tiers.get(symbol), time);
  function summary() {
    const at = now(), blocked = {};
    let ready = 0;
    for (const symbol of symbols) {
      const { prepared, reason } = inspect(symbol, at);
      if (prepared) ready++;
      else blocked[reason] = (blocked[reason] ?? 0) + 1;
    }
    return { total: symbols.length, ready, entryLeverage: sizingLeverage, blocked };
  }
  return {
    warmed: Promise.all([firstGlobal.promise, firstSweep.promise]),
    inspect, summary,
    get(symbol) { return inspect(symbol).prepared ?? null; },
    invalidate(symbol) {
      version++;
      global = undefined;
      local.delete(symbol);
      priority = symbol;
    },
    async stop() {
      controller.abort();
      firstGlobal.resolve();
      firstSweep.resolve();
      await Promise.all(workers);
    },
  };
}
