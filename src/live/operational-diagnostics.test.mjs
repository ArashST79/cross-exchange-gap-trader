import test from 'node:test';
import assert from 'node:assert/strict';
import { OperationalDiagnostics } from './operational-diagnostics.mjs';

const make = options => new OperationalDiagnostics({ accountKey: 'a'.repeat(64), version: '1.1.1', codeHash: 'b'.repeat(64), now: () => 100000, ...options });
function fill(d, { signal = 'signal-one', client, phase, side, price, quantity = 2, fee = 0.1,
  feeAsset = 'USDT', multiplier = 1, fillId = client + '-fill', aggregateFill = false, intent = true } = {}) {
  if (intent) d.observeJournal({ event: 'order_intent', signalId: signal, clientOrderId: client,
    phase, side, symbol: 'BTCUSDT', quantity, contractMultiplier: multiplier });
  const row = { event: 'order_fill', signalId: signal, clientOrderId: client, orderId: client + '-venue',
    fillId, phase, side, symbol: 'BTCUSDT', price, quantity, fee, feeAsset, aggregateFill };
  d.observeJournal(row);
  return row;
}

test('complete actual fills are attributed by strategy, deduplicated, and explicitly before funding', () => {
  const d = make();
  d.observeJournal({ event: 'signal', signal: { id: 'signal-one', side: 'buy', symbol: 'BTCUSDT' } });
  const entry = fill(d, { client: 'entry', phase: 'open', side: 'buy', price: 100, multiplier: 5 });
  d.observeJournal(entry);
  fill(d, { client: 'exit', phase: 'close', side: 'sell', price: 102, multiplier: 5 });
  d.observeJournal({ event: 'flat_verified', signalId: 'signal-one' });
  d.observeJournal({ event: 'flat_verified', signalId: 'signal-one' });
  const s = d.snapshot();
  const trade = s.performance.recentSignals[0];
  assert.equal(trade.grossPnlUsdt, 20);
  assert.equal(trade.netBeforeFundingUsdt, 19.8);
  assert.equal(trade.netPnlUsdt, null);
  assert.equal(trade.fundingStatus, 'unavailable');
  assert.equal(s.performance.byStrategy.gap.completeBeforeFunding, 1);
  assert.equal(s.counts.uniqueFillRecords, 2);
  assert.equal(s.counts.duplicateFillRecords, 1);
});

test('random majors use their own attribution and short-side accounting', () => {
  const d = make();
  d.observeJournal({ event: 'random_entry_planned', signalId: 'major-one', side: 'sell', symbol: 'BTCUSDT' });
  fill(d, { signal: 'major-one', client: 'm-entry', phase: 'open', side: 'sell', price: 100 });
  d.observeJournal({ event: 'signal', signal: { id: 'another-gap', side: 'buy', symbol: 'ETHUSDT' } });
  fill(d, { signal: 'major-one', client: 'm-exit', phase: 'close_recovery', side: 'buy', price: 97 });
  d.observeJournal({ event: 'flat_verified_recovery', signalId: 'major-one', hadExposure: true });
  const s = d.snapshot();
  assert.equal(s.performance.byStrategy.random_major.knownNetBeforeFundingUsdt, 5.8);
  assert.equal(s.performance.byStrategy.gap.completeBeforeFunding, 0);
  assert.equal(s.counts.observedGapSignalsWhileRandomPositionOpen, 1);
});

test('missing or partial exits and missing multipliers never invent completed profits', () => {
  for (const mode of ['missing', 'partial', 'multiplier']) {
    const d = make();
    fill(d, { client: 'entry', phase: 'open', side: 'buy', price: 100, multiplier: mode === 'multiplier' ? undefined : 1,
      intent: mode !== 'multiplier' });
    if (mode !== 'missing') fill(d, { client: 'exit', phase: 'close', side: 'sell', price: 120, quantity: mode === 'partial' ? 1 : 2 });
    d.observeJournal({ event: 'flat_verified', signalId: 'signal-one' });
    const trade = d.snapshot().performance.recentSignals[0];
    assert.equal(trade.status, 'incomplete');
    assert.equal(trade.grossPnlUsdt, null);
    assert.equal(trade.netBeforeFundingUsdt, null);
  }
});

test('unknown fees or fees in another asset retain gross only, without claiming net', () => {
  for (const fees of [{ fee: null }, { fee: 0.1, feeAsset: 'BTC' }]) {
    const d = make();
    fill(d, { client: 'entry', phase: 'open', side: 'buy', price: 100, ...fees });
    fill(d, { client: 'exit', phase: 'close', side: 'sell', price: 110 });
    d.observeJournal({ event: 'flat_verified', signalId: 'signal-one' });
    const trade = d.snapshot().performance.recentSignals[0];
    assert.equal(trade.grossPnlUsdt, 20);
    assert.equal(trade.status, 'incomplete');
    assert.equal(trade.netBeforeFundingUsdt, null);
  }
});

test('tiny positions still require an actual exit and conflicting duplicate records remain incomplete', () => {
  const tiny = make();
  fill(tiny, { client: 'tiny-entry', phase: 'open', side: 'buy', price: 100, quantity: 1e-12 });
  tiny.observeJournal({ event: 'flat_verified', signalId: 'signal-one' });
  assert.equal(tiny.snapshot().performance.recentSignals[0].status, 'incomplete');
  const d = make();
  const row = fill(d, { client: 'entry', phase: 'open', side: 'buy', price: 100 });
  d.observeJournal({ ...row, price: 101 });
  fill(d, { client: 'exit', phase: 'close', side: 'sell', price: 110 });
  d.observeJournal({ event: 'flat_verified', signalId: 'signal-one' });
  const trade = d.snapshot().performance.recentSignals[0];
  assert.equal(trade.status, 'incomplete');
  assert.ok(trade.incompleteReasons.includes('conflicting_duplicate_fill'));
  assert.equal(trade.netBeforeFundingUsdt, null);
});

test('client-order mapping links fills without signal IDs and mixed aggregate/detail records are incomplete', () => {
  const d = make();
  const entry = fill(d, { client: 'entry', phase: 'open', side: 'buy', price: 100, aggregateFill: true });
  d.observeJournal({ ...entry, signalId: undefined, fillId: 'individual-detail', aggregateFill: false });
  fill(d, { client: 'exit', phase: 'close', side: 'sell', price: 101, quantity: 4 });
  d.observeJournal({ event: 'flat_verified', signalId: 'signal-one' });
  const trade = d.snapshot().performance.recentSignals[0];
  assert.equal(trade.status, 'incomplete');
  assert.ok(trade.incompleteReasons.includes('mixed_aggregate_and_individual_fills'));
  assert.equal(trade.netBeforeFundingUsdt, null);
});

test('response metrics include retries, non-JSON HTTP failures and bounded rolling request buckets', () => {
  let now = 100000;
  const d = make({ now: () => now });
  d.observeVenue({ status: 200, code: 200, path: '/cfd/query/v1.0/Position?token=secret', startedAt: now });
  d.observeVenue({ status: 429, path: '/cfd/query/v1.0/Position', attempt: 2, startedAt: now });
  d.observeVenue({ status: 403, message: 'Forbidden token=secret123', path: '/private/secret123', startedAt: now });
  let s = d.snapshot();
  assert.equal(s.counts.venueResponses, 3);
  assert.equal(s.requests.recentRequestStarts, 3);
  assert.equal(s.requests.byCategory.rate_limit, 1);
  assert.equal(s.requests.byCategory.access, 1);
  assert.equal(s.counts.restrictionResponses, 1);
  assert.equal(JSON.stringify(s).includes('secret123'), false);
  now += 61000;
  s = d.snapshot();
  assert.equal(s.requests.recentRequestStarts, 0);
  assert.equal(s.requests.peakRecentRequestStarts, 3);
});

test('retention bounds every growing collection and labels performance as a retained window', () => {
  const d = make({ limits: { signals: 3, orders: 3, fills: 3, counterKeys: 3, notices: 2, depth: 2 } });
  for (let n = 0; n < 20; n++) {
    fill(d, { signal: 's-' + n, client: 'c-' + n, phase: 'open', side: 'buy', price: 100 });
    d.observeJournal({ event: 'depth_below_size', signalId: 's-' + n, requiredBase: 2, availableBase: 1 });
    d.observeVenue({ status: 403, code: n, message: 'Forbidden', path: '/unknown-' + n });
  }
  const s = d.snapshot();
  assert.ok(s.retention.signals <= 3 && s.retention.orders <= 3 && s.retention.fillIds <= 3);
  assert.ok(Object.keys(s.requests.byCode).length <= 4);
  assert.equal(s.recentRestrictions.length, 2);
  assert.equal(s.recentDepthShortfalls.length, 2);
  assert.ok(s.retention.evicted.signals > 0 && s.retention.evicted.orders > 0 && s.retention.evicted.fills > 0);
  assert.equal(s.performance.scope, 'retained_signals_only');
});

test('settings are copied through an allowlist and their fingerprint changes only for accepted settings', () => {
  const d = make({ settings: { jumpThresholdBps: 100, apiKey: 'secret-key', env: { token: 'secret-token' },
    dailySchedule: { version: 1, timeZone: 'America/Toronto', revision: 'secret-revision',
      ranges: [{ start: '09:00', end: '17:00', mode: 'active', cookie: 'secret-cookie' }] } } });
  const first = d.snapshot();
  assert.equal(JSON.stringify(first).includes('secret'), false);
  d.updateSettings({ token: 'another-secret' });
  assert.equal(d.snapshot().settingsHash, first.settingsHash);
  d.updateSettings({ jumpThresholdBps: 120 });
  assert.notEqual(d.snapshot().settingsHash, first.settingsHash);
  first.settings.dailySchedule.ranges[0].start = '00:00';
  assert.equal(d.snapshot().settings.dailySchedule.ranges[0].start, '09:00');
});
