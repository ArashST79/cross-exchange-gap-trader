import test from 'node:test';
import assert from 'node:assert/strict';
import { PaperBasket, markPaper } from './paper.mjs';

function fixture() {
  const epoch = 1780000000000;
  let time = 0;
  let jobs = new Map();
  let book = null;
  const rows = [];
  const now = () => ({ wallMs: epoch + time, monoMs: time });
  const schedule = (fn, delay) => {
    const id = Symbol();
    jobs.set(id, { fn, time: time + delay });
    return id;
  };
  const baskets = [200, 500].map(delayMs => new PaperBasket({ delayMs, seed: 123, now,
    book: () => book, quote: () => ({ usable: true, binance: { lastTrade: 102 } }),
    schedule, cancel: id => jobs.delete(id), journal: row => rows.push(row) }));
  const signal = { id: 'test-1', symbol: 'BTCUSDT', side: 'buy', signalPrice: 102, at: now() };
  function advance(target) {
    while (true) {
      const next = [...jobs].sort((a, b) => a[1].time - b[1].time)[0];
      if (!next || next[1].time > target) break;
      jobs.delete(next[0]);
      time = next[1].time;
      next[1].fn();
    }
    time = target;
  }
  function receive(target, ask = 100, volume = 100) {
    advance(target);
    book = { at: now(), exchangeMs: now().wallMs, bids: [[ask - .05, volume]], asks: [[ask, volume]] };
    for (const basket of baskets) basket.onBook(signal.symbol, book, false);
  }
  receive(0);
  return { baskets, signal, rows, advance, receive };
}

test('200 and 500 ms baskets use different books and independently reconcile fees and closed results', () => {
  const { baskets, signal, rows, advance, receive } = fixture();
  for (const basket of baskets) basket.signal(signal, false);
  receive(210, 100);
  assert.deepEqual(baskets.map(b => b.fills), [1, 0]);
  receive(520, 100.2);
  assert.deepEqual(baskets.map(b => b.fills), [1, 1]);
  assert.deepEqual(rows.filter(r => r.event === 'paper_entry').map(r => r.signalToFillMs), [210, 520]);
  const [first, second] = baskets;
  assert.ok(second.position.due - first.position.due >= 610);
  receive(first.position.due - 20, 101);
  advance(first.position.due);
  assert.equal(first.closed, 1);
  assert.equal(second.closed, 0);
  receive(second.position.due - 20, 99);
  advance(second.position.due);
  assert.ok(first.realized > 0);
  assert.ok(second.realized < 0);
  assert.equal(second.position, null);
  assert.ok(first.fees > 0 && second.fees > 0);
});

test('a paper order waits for a new book, expires, and never invents a fill', () => {
  const { baskets, signal, advance } = fixture();
  for (const basket of baskets) basket.signal(signal, false);
  advance(1010);
  for (const basket of baskets) {
    assert.equal(basket.canceled, 1);
    assert.equal(basket.fills, 0);
    assert.equal(basket.reasons.no_new_book_within_500ms, 1);
  }
});

test('partial book fill preserves remaining exposure and stale exits halt with unknown P&L', () => {
  const { baskets, signal, receive, advance, rows } = fixture();
  const [basket] = baskets;
  basket.signal(signal, false);
  receive(210, 100, 1);
  const entry = rows.find(row => row.event === 'paper_entry');
  assert.equal(entry.quantity, 1);
  assert.ok(entry.remainderCanceled > 0);
  advance(basket.position.due + 30100);
  assert.equal(basket.halted, true);
  assert.equal(basket.position.remaining, 1);
  assert.equal(markPaper(basket.snapshot()).unrealized, null);
});
