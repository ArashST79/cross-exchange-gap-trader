import test from 'node:test';
import assert from 'node:assert/strict';
import { pinned, selected, validateCatalogs } from './universe.mjs';
import { proposeAdaptive, replacementGate } from './adaptive.mjs';

test('saved universe is unique and preserves verified Unicode venue identifiers', () => {
  assert.equal(pinned.length, 16);
  assert.equal(selected.length, 19);
  assert.equal(new Set([...pinned, ...selected]).size, 35);
  const result = validateCatalogs({ symbols: [{
    symbol: '龙虾USDT', baseAsset: '龙虾', quoteAsset: 'USDT', marginAsset: 'USDT',
    status: 'TRADING', contractType: 'PERPETUAL', filters: [
      { filterType: 'PRICE_FILTER', tickSize: '.01' },
      { filterType: 'LOT_SIZE', stepSize: '1', minQty: '1' },
    ],
  }] }, { error_code: 0, data: [{
    symbol: 'LONGXIAUSDT', baseCurrency: 'LONGXIA', symbolAlias: '龙虾',
    priceCurrency: 'USDT', clearCurrency: 'USDT', needSuspend: 0,
    priceTick: .01, volumeTick: .1, minOrderVolume: .1, volumeMultiple: 1,
  }] });
  assert.deepEqual(result.eligibleToMonitor, ['龙虾USDT']);
  assert.deepEqual(result.activeMonitoring, []);
  assert.deepEqual(result.tradingEnabled.live, []);
  assert.equal(result.frozen.find(row => row.symbol === '龙虾USDT').lbank.symbol, 'LONGXIAUSDT');
});

test('adaptive scoring requires completed comparable windows and protects pinned or young members', () => {
  const metrics = value => Object.fromEntries([
    'binanceLiquidity', 'lbankLiquidity', 'spreadQuality', 'depthAtSize', 'activityVolatility',
    'qualifyingMoveRate', 'actionableDivergence', 'feedReliability', 'timestampCoverage', 'netOfCosts',
  ].map(key => [key, key === 'feedReliability' || key === 'timestampCoverage' ? 1 : value]));
  const names = ['best', 'old', 'pinned', 'young', 'future'];
  const result = proposeAdaptive({
    universe: { pinned: ['pinned'], discovery: names.map(symbol => ({ symbol })) },
    members: [{ symbol: 'pinned', sinceMs: 0 }, { symbol: 'old', sinceMs: 0 }, { symbol: 'young', sinceMs: 950 }],
    windows: names.map((symbol, i) => ({ symbol, startMs: 500, endMs: symbol === 'future' ? 1050 : 900,
      sizeUsdt: 100, metrics: metrics(i === 0 ? .9 : .3) })),
    sizeUsdt: 100, nowMs: 1000, minWindowMs: 100, minMembershipMs: 100, replaceThreshold: .12,
  });
  assert.deepEqual(result.proposals.map(p => [p.add, p.remove]), [['best', 'old']]);
  assert.deepEqual(result.exclusions, [{ symbol: 'future', reasons: ['window_incomplete_or_too_short'] }]);
  assert.ok(result.ranked[0].components.depthAtSize.contribution > 0);
});

test('promotion and unsubscription require warm feeds and confirmed flat exposure', () => {
  const state = { incomingWarmed: true, outgoingExposureKnown: true, openOrders: 0, positionQuantity: 0 };
  assert.equal(replacementGate(state).canReplace, true);
  assert.equal(replacementGate({ ...state, incomingWarmed: false }).canReplace, false);
  assert.equal(replacementGate({ ...state, outgoingExposureKnown: false }).canReplace, false);
  assert.equal(replacementGate({ ...state, openOrders: 1 }).canReplace, false);
  assert.equal(replacementGate({ ...state, positionQuantity: -1 }).canReplace, false);
});
