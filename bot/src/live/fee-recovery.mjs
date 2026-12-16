import { fork } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { acquireLock } from './lock.mjs';
import { saveSchedule } from './random-schedule.mjs';

export function phaseFor(plan) {
  const { initial, stage, account } = plan;
  if (!Number.isFinite(initial) || initial <= 0 || !Number.isInteger(stage) ||
      stage < 0 || stage > 4 || !/^[a-f0-9]{64}$/.test(account)) throw Error('invalid_fee_recovery_plan');
  if (stage === 4) return null;
  const fee = stage % 2 === 0;
  return { stage, initial, account, preset: fee ? 'fee' : 'kharaki', target: fee ? initial/2 : initial };
}

export function reachedPhase(phase, balance) {
  if (!Number.isFinite(balance) || balance <= 0) return false;
  const delta = Math.round(balance*1e8) - Math.round(phase.target*1e8);
  return phase.preset === 'fee' ? delta <= 0 : delta >= 0;
}

export function canAdvance(phase, result) {
  return result?.stage === phase.stage && result.success === true && result.verified === true &&
    result.flat === true && result.openOrders === 0 && reachedPhase(phase, result.balance);
}

// Run each preset with its own broker, schedule and feed lifecycle. Wait for the
// previous child to exit and release live-multi.lock before starting another.
export async function runPlan(path) {
  const lock = await acquireLock(path+'.lock', {breakStale:true});
  let child, stopping = false;
  function control(msg) {
    if (msg === 'drain' || msg === 'drain-for-restart') stopping = true;
    if (child?.connected) child.send(msg,()=>{});
  }
  process.on('message',control);
  const disconnected = () => control('drain');
  process.on('disconnect',disconnected);
  try {
    const plan = JSON.parse(await readFile(path,'utf8'));
    while (!stopping) {
      const phase = phaseFor(plan);
      if (!phase) break;
      let result;
      child = fork(new URL('../run-lbank-cycle.mjs',import.meta.url), process.argv.slice(2), {
        env:{...process.env, LBANK_PRESET:phase.preset, LBANK_PLAN_PHASE:JSON.stringify(phase),
          LBANK_PROFIT_TARGET_USDT:'0'}, stdio:['ignore','inherit','inherit','ipc']
      });
      child.on('message',msg=>{
        if (msg?.type === 'phase-result') result = msg;
        else if (msg === 'phase-ready') control(stopping?'drain':'phase-start');
        else if (process.connected) process.send(msg,()=>{});
      });
      const code = await new Promise((resolve,reject)=>{
        child.once('error',reject);
        child.once('exit',resolve);
      });
      child = null;
      if (code !== 0) throw Error('fee_recovery_runner_failed');
      if (!canAdvance(phase,result)) break;
      plan.stage++;
      await saveSchedule(path,plan);
    }
  } finally {
    process.off('message',control);
    process.off('disconnect',disconnected);
    await lock.release();
    if (process.connected) process.disconnect();
  }
}
