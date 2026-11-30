import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { saveSchedule } from './random-schedule.mjs';

export const limitFile = 'account-run-limit.json';
const validKey = key => typeof key === 'string' && /^[a-f0-9]{64}$/.test(key);
const endTime = plan => plan.started === null ? null : plan.started + plan.durationMinutes * 60_000;

// The caller holds the runtime writer lock throughout this session.
async function readPlan(directory) {
  const file = join(directory, limitFile);
  let plan;
  try { plan = JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (plan.durationMinutes === undefined) plan.durationMinutes = 60;
  if (plan.schema !== 1 || !validKey(plan.previousKey) ||
      !Number.isSafeInteger(plan.durationMinutes) || plan.durationMinutes < 1 ||
      !Number.isSafeInteger((plan.started ?? Date.now()) + plan.durationMinutes * 60_000) ||
      (plan.expectedKey !== undefined && (!validKey(plan.expectedKey) ||
        plan.accountKey !== null && plan.accountKey !== plan.expectedKey ||
        !Number.isFinite(plan.initialMargin) || plan.initialMargin <= 0 ||
        !Number.isFinite(plan.targetMargin) || plan.targetMargin <= plan.initialMargin)) ||
      !(plan.accountKey === null || validKey(plan.accountKey) && plan.accountKey !== plan.previousKey) ||
      !(plan.started === null || plan.accountKey && Number.isSafeInteger(plan.started) && plan.started > 0) ||
      ![null, 'target_reached'].includes(plan.stopReason)) throw Error('invalid_account_run_limit');
  return plan;
}

export async function bindConfirmedRunLimit(directory, previousKey, accountKey) {
  const plan = await readPlan(directory);
  if (!plan || plan.accountKey !== null) return;
  if (!validKey(accountKey) || plan.previousKey === accountKey || (plan.expectedKey && plan.expectedKey !== accountKey) ||
      (previousKey && plan.previousKey !== previousKey)) throw Error('account_login_confirmation_mismatch');
  const bound = { ...plan, accountKey };
  if (plan.initialMargin !== undefined || plan.targetMargin !== undefined) {
    if (!Number.isFinite(plan.initialMargin) || plan.initialMargin <= 0 ||
        !Number.isFinite(plan.targetMargin) || plan.targetMargin <= plan.initialMargin) {
      throw Error('invalid_account_run_limit');
    }
    bound.expectedKey = accountKey;
  }
  await saveSchedule(join(directory, limitFile), bound);
}

export async function openAccountRunLimit({ directory, accountKey, balance, started }) {
  const file = join(directory, limitFile);
  const plan = await readPlan(directory);
  if (!plan) return null;
  if (plan.accountKey === null || plan.expectedKey && plan.expectedKey !== accountKey) throw Error('new_account_confirmation_required');
  if (plan.accountKey !== accountKey) return null;
  if (plan.started === null) {
    const login = JSON.parse(await readFile(join(directory, 'account-switch.json'), 'utf8'));
    if (login.phase !== 'confirmed' || login.accountKey !== accountKey ||
        accountKey === plan.previousKey || !validKey(accountKey) ||
        (login.oldAccountKey !== null && login.oldAccountKey !== plan.previousKey)) {
      throw Error('new_account_confirmation_required');
    }
    if (!Number.isFinite(balance) || Math.round(balance * 100) !== Math.round((plan.initialMargin ?? 80) * 100)) {
      throw Error('initial_futures_balance_changed');
    }
    if (!plan.expectedKey) {
      plan.started = started;
      await saveSchedule(file, plan);
    }
  }
  const deadline = () => endTime(plan) ?? Infinity;
  if (plan.stopReason || Date.now() >= deadline()) throw Error(plan.stopReason || 'account_hour_elapsed');
  let lastReading = Date.now();
  return {
    get deadline() { return deadline(); },
    async activate() {
      if (plan.started !== null) return;
      if (plan.stopReason) throw Error(plan.stopReason);
      const next = { ...plan, started: Date.now() };
      await saveSchedule(file, next);
      plan.started = next.started;
    },
    readable: () => plan.started !== null && Date.now() - lastReading <= 5000,
    async observe(value, stop) {
      lastReading = Number.isFinite(value) && value > 0 ? Date.now() : -Infinity;
      if (!(value >= (plan.targetMargin ?? 120)) || plan.stopReason) return;
      plan.stopReason = 'target_reached';
      stop();
      await saveSchedule(file, plan);
    },
  };
}

export async function accountCountdown(directory, accountKey) {
  if (!accountKey) return null;
  const plan = await readPlan(directory);
  if (!plan || plan.expectedKey !== accountKey || plan.accountKey !== accountKey) return null;
  const end = endTime(plan);
  return { end, durationMinutes: plan.durationMinutes, target: plan.targetMargin, reason: plan.stopReason ||
    (end !== null && Date.now() >= end ? 'account_hour_elapsed' : null) };
}
