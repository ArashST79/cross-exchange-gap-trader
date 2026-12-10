export const entryMarginPolicy = Object.freeze({ minFraction: 0.60, maxFraction: 0.90,
  capUsdt: 500, cappedFloorUsdt: 100 });

export const entrySizingLeverage = 20;
export function entryMarginPlan(availableMargin, leverage = entrySizingLeverage) {
  if (!(Number.isFinite(availableMargin) && availableMargin > 0)) return null;
  const { minFraction, maxFraction, capUsdt, cappedFloorUsdt } = entryMarginPolicy;
  const minimum = availableMargin * minFraction;
  return minimum > capUsdt
    ? { minUsdt: cappedFloorUsdt, maxUsdt: capUsdt, leverage }
    : { minUsdt: minimum, maxUsdt: Math.min(availableMargin * maxFraction, capUsdt), leverage };
}
