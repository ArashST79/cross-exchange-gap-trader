import { randomInt } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { saveSchedule } from './random-schedule.mjs';
import { tierCap } from './lbank-kharaki-settings.mjs';

export const feeSymbols = ['TRXUSDT', 'SOLUSDT', 'BTCUSDT', 'ETHUSDT'];
export const feeLeverage = 50;
export function drawFeeSymbol(draw = randomInt(6)) {
  return draw < 3 ? feeSymbols[0] : feeSymbols[draw - 2];
}

export function feeQuantity(row, balance, price, share = randomInt(7000, 9001) / 10000) {
  if (!row || row.long !== feeLeverage || row.short !== feeLeverage || !(row.max >= feeLeverage)) return null;
  const { volumeTick, minVolume, minNotional, maxVolume, riskLimit, contractMultiplier } = row.rules;
  const cap = tierCap(row.tiers, feeLeverage);
  if (contractMultiplier !== 1 || ![volumeTick, minVolume, minNotional, maxVolume, riskLimit, cap, price, balance]
    .every(n => Number.isFinite(n) && n > 0) || !(share >= 0.70 && share <= 0.90)) return null;
  const target = Math.min(balance * share * feeLeverage, riskLimit, cap, maxVolume * price);
  const quantity = Number((Math.floor(target / price / volumeTick) * volumeTick).toPrecision(14));
  const notional = quantity * price;
  const margin = notional / feeLeverage;
  if (!(quantity >= minVolume && quantity <= maxVolume && notional >= minNotional &&
      notional <= Math.min(riskLimit, cap) && margin >= balance * 0.70 && margin <= balance * 0.90)) return null;
  return { quantity, margin, notional };
}

// One account, one fixed starting balance, optional four-stage stop. Only call observe
// with available USDT after verifying flat exposure and account identity.
export function nextPhase(phase, base, balance) {
  if (!Number.isFinite(balance) || balance <= 0) return phase;
  if (phase === 'fee' && balance <= base / 2) return 'gap';
  if (phase === 'gap' && balance >= base) return 'fee';
  return phase;
}

export async function openKharaki2(file, publish = () => {}, requireFourStages = false) {
  let state;
  try { state = JSON.parse(await readFile(file, 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    state = { base: null, phase: 'fee', nextAt: 0, restore: null, blocked: false };
  }
  if (!(state.base === null || (Number.isFinite(state.base) && state.base > 0)) ||
      !['fee', 'gap'].includes(state.phase) || (state.phase === 'gap' && !state.base) ||
      !Number.isSafeInteger(state.nextAt) || state.nextAt < 0 || typeof state.blocked !== 'boolean' ||
      !(state.restore === null || feeSymbols.includes(state.restore))) throw Error('invalid_kharaki2_state');
  // A provisioned stage is one-based. Never recreate a missing plan from a
  // different account or silently fall back to unlimited trading.
  const limited = Object.hasOwn(state, 'stage');
  if ((requireFourStages && !limited) || (limited && (
      !state.base || ![1,2,3,4].includes(state.stage) ||
      state.phase !== (state.stage % 2 ? 'fee' : 'gap') ||
      typeof state.complete !== 'boolean' || (state.complete && state.stage !== 4))))
    throw Error('invalid_kharaki2_four_stage_plan');
  let failed = false, saving = 0, writes = Promise.resolve();
  function snapshot() {
    return { ...state, blocked: state.blocked || failed, saving: saving > 0, storageError: failed,
      target: state.base === null ? null : state.phase === 'fee' ? state.base / 2 : state.base };
  }
  function update(changes) {
    const next = { ...state, ...changes };
    state = next;
    saving++;
    writes = writes.then(() => saveSchedule(file, next)).catch(error => {
      failed = true;
      throw error;
    }).finally(() => { saving--; publish(snapshot()); });
    return writes;
  }
  publish(snapshot());
  return {
    snapshot,
    observe(balance) {
      if (!Number.isFinite(balance) || balance <= 0 || failed || state.blocked || state.complete) return writes;
      const base = state.base ?? balance;
      const phase = nextPhase(state.phase, base, balance);
      if (limited && phase !== state.phase) {
        // Commit the stop with the transition so Fee cannot start a fifth time.
        return state.stage === 4 ? update({ complete: true }) : update({ phase, stage: state.stage + 1 });
      }
      return base === state.base && phase === state.phase ? writes : update({ base, phase });
    },
    canGap: () => !failed && !saving && !state.complete && !state.blocked && !state.restore && state.phase === 'gap',
    canFee: (symbol = null, now = Date.now()) => !failed && !saving && !state.complete && !state.blocked && state.base > 0 &&
      state.phase === 'fee' && state.restore === symbol && now >= state.nextAt,
    restoreAfter: symbol => update({ restore: symbol }),
    restored: () => update({ restore: null }),
    closed: now => update({ nextAt: now + 60000 }),
    block: () => state.blocked ? writes : update({ blocked: true }),
  };
}

export async function prepareFeeLeverage({ symbol, broker, settings, cycle, canProceed }) {
  if (!feeSymbols.includes(symbol)) return false;
  const row = await settings.refresh(symbol);
  if (!row || row.max < feeLeverage || tierCap(row.tiers, feeLeverage) <= 0 || !canProceed()) return false;
  await cycle.restoreAfter(symbol);
  if (!canProceed()) return false;
  if (row.long !== feeLeverage || row.short !== feeLeverage) {
    settings.invalidate(symbol);
    await broker.setLeverage(symbol, feeLeverage, row.max);
    broker.rulesCache.delete(symbol);
  }
  const verified = await settings.refresh(symbol);
  return verified?.long === feeLeverage && verified.short === feeLeverage && canProceed();
}
