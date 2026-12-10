// Bitbase's active preset. Signal threshold and limit price weight remain dashboard controls.
export const kharaki = Object.freeze({
  name: 'Kharaki',
  marginPolicy: Object.freeze({ minFraction: 0.9, maxFraction: 0.9, exchangeCapFraction: 0.9 }),
  leverageUpdateIntervalMs: 2000,
  exitPolicy: Object.freeze({ mode: 'timed_market_close', minMs: 1000, maxMs: 2000 }),
  entrySchedule: Object.freeze({ alwaysActive: true, active: true, nextAt: null, overridden: false, timeZone: 'Asia/Tokyo' }),
});
