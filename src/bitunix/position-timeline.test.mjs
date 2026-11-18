import assert from 'node:assert/strict';
import test from 'node:test';
import { buildPositionTimeline, positionEvents } from './position-timeline.mjs';

const at = Date.parse('2026-11-18T04:38:56Z');
const attempt = { symbol: 'MMTUSDT', side: 'sell', orderId: '101', positionId: '301', at: at + 18,
  touch: 0.1485, requested: 0.148, binanceDecisionPrice: 0.1474, fillPrice: 0.148, quantity: 5, gapBps: 74 };
const journal = [
  { event: 'entry_candidate', symbol: 'MMTUSDT', side: 'sell', at: at + 17, binanceTradeTimeMs: at + 3, bitunixBookTimeMs: at - 159 },
  { event: 'limit_entry_outcome', symbol: 'MMTUSDT', orderId: '101', sentAt: at + 18, timeInForce: 'GTC',
    browserFetchStartedAtMs: at + 25, ackMs: 75 },
  { event: 'gtc_cancel_dispatch', symbol: 'MMTUSDT', orderId: '101', at: at + 962, dispatchToCancelMs: 944 },
  { event: 'position_confirmed', symbol: 'MMTUSDT', positionId: '301', at: at + 1386, entryPrice: 0.148 },
  { event: 'exit_decision', symbol: 'MMTUSDT', at: at + 10000, estimatedExitPrice: 0.142 },
  { event: 'exit_decision', symbol: 'MMTUSDT', at: at + 3, estimatedExitPrice: 0.2 },
  { event: 'close_verified', symbol: 'MMTUSDT', positionId: '301', at: at + 10225, closePrice: 0.1428, netUsdt: 0.02 },
];
const deal = (orderId, dealId, p, amount) => ({ symbol: 'MMTUSDT', orderId, dealId, price: p, amount, ctime: new Date(at).toISOString() });

test('timeline correlates venue fills by order and samples Binance without inventing execution milliseconds', async () => {
  let disconnected = false;
  const timeline = await buildPositionTimeline(attempt, journal, {
    now: () => at + 12000,
    openClient: async () => ({
      deals: async () => ({ status: 200, body: { code: 0, data: { records: [
        deal('999', '2', '0.15', '5'), deal('101', '3', '0.148', '5'), deal('101', '3', '0.148', '5'),
      ] } } }),
      close: () => { disconnected = true; },
    }),
    fetchImpl: async url => {
      const query = new URL(url).searchParams;
      assert.equal(query.get('symbol'), 'MMTUSDT');
      return { ok: true, json: async () => Number(query.get('startTime')) === at
        ? [{ T: at + 20, p: '0.1472', q: '4' }, { T: at + 26, p: '0.1476', q: '5' }, { T: at + 112, p: '0.148', q: '3' }] : [] };
    },
  });
  assert.equal(disconnected, true);
  assert.equal(timeline.complete, true);
  assert.equal(timeline.printCount, 3);
  assert.deepEqual(timeline.gapRange.map(x => +x.toFixed(2)), [0, 27.03]);
  assert.deepEqual(timeline.rows.filter(row => row.precision === 'second'),
    [{ time: at, precision: 'second', source: 'Bitunix deal', event: 'Entry fill reported', bitunix: 0.148, quantity: 5 }]);
  assert.equal(timeline.rows.find(row => row.event === 'Exit decided').bitunix, 0.142);
  assert.equal(timeline.rows.at(-1).event, 'Close verified');
});

test('a historical position with expired trades retains its journal events', async () => {
  const timeline = await buildPositionTimeline(attempt, journal, {
    now: () => at + 49 * 3600000,
    openClient: async () => { throw Error('offline'); },
    fetchImpl: async () => assert.fail('expired window should not be requested'),
  });
  assert.equal(timeline.complete, true);
  assert.equal(timeline.gapRange, null);
  assert.equal(timeline.printCount, 0);
  assert.ok(timeline.notes.some(note => note.includes('expired')));
  assert.deepEqual(timeline.rows.map(row => row.event).sort(), positionEvents(attempt, journal).rows.map(row => row.event).sort());
});
