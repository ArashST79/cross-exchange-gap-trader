import assert from 'node:assert/strict';
import test from 'node:test';
import { closeReasonLabel, filterPositions, positionStats } from './position-stats.js';

const rows = [
  { status: 'unfilled', signalToAckMs: 49.9 },
  { status: 'unknown' },
  { status: 'filled', positionId: '100', signalToAckMs: 50 },
  { status: 'closed', closeReason: 'stop_loss_150bps', economics: { netUsdt: -2 }, signalToAckMs: 100 },
  { status: 'closed', closeReason: 'stop_loss_100bps', signalToAckMs: 200 },
  { status: 'closed', closeReason: 'opposite_gap', economics: { netUsdt: 3 }, signalToAckMs: 500 },
  { status: 'simulated close', fillPrice: 100, economics: { netUsdt: 1 } },
];

test('opened and closed filters exclude attempts without a real fill', () => {
  assert.equal(filterPositions(rows, 'opened', 'all').length, 4);
  assert.equal(filterPositions(rows, 'closed', 'all').length, 3);
  assert.equal(filterPositions(rows, 'all', 'Stop loss').length, 2);
  assert.equal(closeReasonLabel('stop_loss_150bps'), 'Stop loss (150 bps)');
  assert.equal(closeReasonLabel(undefined), 'Unknown');
});

test('close reasons, net results and acknowledgment buckets use their own sample counts', () => {
  const stats = positionStats(rows);
  assert.deepEqual(stats.closeReasons, [['Stop loss', 2], ['Reverse gap', 1]]);
  assert.deepEqual(stats.pnl, [['Loss', 1], ['P&L unavailable', 1], ['Profit', 1]]);
  assert.deepEqual(stats.latency.map(([, total]) => total), [1, 1, 1, 1, 1]);
  assert.equal(stats.attempts, 7);
  assert.equal(stats.closed, 3);
  assert.equal(stats.acked, 5);
});
