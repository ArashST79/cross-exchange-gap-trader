import test from 'node:test';
import assert from 'node:assert/strict';
import { createMarketSession } from './session.mjs';
import { journalModel } from '../dashboard/journal-model.mjs';

test('a custom feed adapter produces venue-agnostic signals and dashboard rows', () => {
  const events = [];
  let ms = 4000;
  const now = () => ({ wallMs: ms, monoMs: ms });
  const session = createMarketSession({ venue: 'Example', referenceVenue: 'Reference',
    symbols: ['ABCUSDT'], emit: event => events.push(event), now });
  session.book('ABCUSDT', { at: now(), exchangeMs: ms, bid: 99.95, ask: 100.05,
    levels: { bids: [[99.95, 20]], asks: [[100.05, 20]] } });
  session.trade('ABCUSDT', { id: 100, at: now(), exchangeMs: ms, price: 100 });
  ms += 20;
  session.trade('ABCUSDT', { id: 101, at: now(), exchangeMs: ms, price: 101 });
  session.finish();
  const result = journalModel([['custom.jsonl', { rows: events }]]);
  assert.equal(result.sessions[0].venue, 'Example');
  assert.equal(result.sessions[0].referenceVenue, 'Reference');
  assert.equal(result.sessions[0].ended, true);
  assert.equal(result.signals[0].intent, true);
  assert.equal(result.attempts.length, 0);
});

test('the dashboard distinguishes a simulated LBank fill and its realized costs', () => {
  const rows = [
    { event: 'startup', venue: 'LBank', mode: 'paper', symbols: ['XUSDT'], at: 1000 },
    { event: 'signal', signal: { id: '1', symbol: 'XUSDT', side: 'buy', at: 1100 },
      quote: { directionalGapBps: 100, binance: { lastTrade: 101 } }, eligible: true },
    { event: 'paper_order', signalId: '1', basket: '200ms', symbol: 'XUSDT', side: 'buy', limit: 100.5, at: 1100 },
    { event: 'paper_entry', signalId: '1', basket: '200ms', price: 100, quantity: 2, fee: 0.1, at: 1300 },
    { event: 'paper_exit', signalId: '1', basket: '200ms', price: 101, net: 1.9, flat: true, at: 3000 },
  ];
  const model = journalModel([['lbank.jsonl', { rows }]]);
  assert.equal(model.attempts[0].status, 'simulated close');
  assert.equal(model.attempts[0].fillPriceVerified, false);
  assert.equal(model.attempts[0].economics.netUsdt, 1.7999999999999998);
});
