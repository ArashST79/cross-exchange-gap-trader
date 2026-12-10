export const accountMaxAgeMs = 15_000;
export function accountFresh(at, now = Date.now()) {
  return Number.isFinite(at) && now >= at && now - at <= accountMaxAgeMs;
}
