// Elapsed time is measured from the first confirmed entry fill observation.
// Select the mode and deadline once; the position keeps them through recovery.
const minute = 60_000;
export const LBANK_EXIT_POLICIES = Object.freeze({
  fast: Object.freeze({ steps: Object.freeze([
    Object.freeze([minute, 60]), Object.freeze([3 * minute, 30]), Object.freeze([5 * minute, 15]),
  ]), min: 10 * minute, max: 30 * minute }),
  standard: Object.freeze({ steps: Object.freeze([
    Object.freeze([3 * minute, 60]), Object.freeze([5 * minute, 30]), Object.freeze([10 * minute, 15]),
  ]), min: 30 * minute, max: 60 * minute }),
});

export function stagedExitGapBps(steps, elapsedMs) {
  let required = Infinity;
  for (const [fromMs, bps] of steps) {
    if (elapsedMs < fromMs) break;
    required = bps;
  }
  return required;
}

export function drawLbankExitPolicy(mode = 'random', random = Math.random) {
  const gapMode = mode === 'random' ? (random() < 0.5 ? 'fast' : 'standard')
    : mode === 'late' ? 'fast' : mode;
  const policy = LBANK_EXIT_POLICIES[gapMode];
  if (!policy) throw new Error('invalid_lbank_exit_mode');
  return { gapMode, gapGateMs: policy.steps[0][0], gapSteps: policy.steps,
    maxHoldMs: Math.round(policy.min + random() * (policy.max - policy.min)) };
}
