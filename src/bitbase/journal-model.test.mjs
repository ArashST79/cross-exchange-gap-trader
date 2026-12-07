import test from 'node:test';
import assert from 'node:assert/strict';
import { bitbaseJournal, executionSnapshot } from './journal-model.mjs';

test('canceled and filled orders retain independent acknowledgements and timelines', () => {
  const rows = bitbaseJournal([
    { seq: 1, event: 'entry_intent', at: 100, symbol: 'koma_usdt', quantity: 10 },
    { seq: 2, event: 'entry_ack', at: 120, orderId: '1', latencyMs: 20 },
    { seq: 3, event: 'entry_cancel_request', at: 200, orderId: '1' },
    { seq: 4, event: 'entry_cancel_ack', at: 220, orderId: '1' },
    { seq: 5, event: 'entry_terminal', at: 230, orderId: '1', filled: 0 },
    { seq: 6, event: 'trade_terminal', at: 240, orderId: '1', reason: 'entry_unfilled' },
    { seq: 7, event: 'entry_intent', preset: 'Kharaki', at: 300, symbol: 'hmstr_usdt', quantity: 10 },
    { seq: 8, event: 'entry_ack', at: 330, orderId: '2', latencyMs: 30 },
    { seq: 9, event: 'entry_terminal', at: 340, orderId: '2', filled: 4, fillPrice: 0.0001476, updatedAt: 335 },
    { seq: 10, event: 'trade_terminal', at: 500, orderId: '2', reason: 'manual_close' },
  ]);
  const [filled, unfilled] = rows;
  assert.equal(unfilled.status, 'Unfilled');
  assert.equal(unfilled.ackAt, 120);
  assert.equal(unfilled.cancelAckAt, 220);
  assert.equal(filled.status, 'Closed');
  assert.equal(filled.closeReason, 'manual_close');
  assert.equal(filled.filled, 4);
  assert.equal(filled.fillPrice, 0.0001476);
  assert.equal(filled.venueUpdatedAt, 335);
  assert.equal(filled.timeline.length, 4);
  const result = executionSnapshot({ orders: rows, candidates: [], symbols: ['KOMAUSDT', 'HMSTRUSDT'],
    paper: { requiredObservations: 1 }, live: { status: 'live' }, now: 500 });
  assert.equal(result.attempts[0].venue, 'Bitbase');
  assert.equal(result.attempts[0].preset, 'Kharaki');
  assert.equal(result.attempts[1].preset, undefined);
  assert.equal(result.attempts[0].ackAt, 330);
  assert.equal(result.attempts[0].fillPrice, 0.0001476);
  assert.equal(result.attempts[0].flatConfirmed, true);
  assert.equal(result.attempts[1].status, 'unfilled');
});
