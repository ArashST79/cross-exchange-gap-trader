import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import { startPaperComparison } from './service.mjs';
import { parsePaperArgs, installPaperControls } from '../../scripts/run-paper-comparison.mjs';

const EPOCH = 1_790_000_000_000;
const pairs = [{ symbol: 'BTCUSDT', binance: { symbol: 'BTCUSDT' }, lbank: { symbol: 'BTCUSDT',
  priceTick: 0.01, quantityStep: 0.001, minQuantity: 0.001, volumeMultiple: 1 } }];

test('service reports no data with zero fabricated trades and releases its output lock', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'paper-no-data-'));
  let at = EPOCH, closed = 0, controller;
  try {
    controller = await startPaperComparison({ outputDirectory: directory, pairs, now: () => at,
      durationMs: 1000, pollMs: 5, feedsFactory: () => ({ snapshot: () => ({}), close() { closed++; } }) });
    at += 1001;
    const report = await controller.done;
    assert.equal(report.state, 'no_data');
    assert.equal(report.arms.gapOnly.tradeCount, 0);
    assert.equal(report.comparison.winner, null);
    assert.equal(closed, 1);
    assert.equal(JSON.parse(await readFile(join(directory, 'report.json'))).state, 'no_data');
    await assert.rejects(access(join(directory, 'paper-comparison.lock')));
  } finally { await controller?.abort(); await rm(directory, { recursive: true, force: true }); }
});

test('service persists complete same-stream trade results after entry cutoff and normal drain', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'paper-forward-'));
  let at = EPOCH, ingest, controller;
  const emitBook = (bid, ask, referenceBid = 101) => {
    ingest({ type: 'lbankBook', symbol: 'BTCUSDT', at, exchangeMs: at, bids: [[bid, 100]], asks: [[ask, 100]] });
    ingest({ type: 'binanceBook', symbol: 'BTCUSDT', at, exchangeMs: at, bid: referenceBid, ask: referenceBid + 0.02 });
  };
  try {
    controller = await startPaperComparison({ outputDirectory: directory, pairs, now: () => at,
      durationMs: 1000, pollMs: 5, seed: 'same-stream',
      feedsFactory: ({ onEvent }) => { ingest = onEvent; return { snapshot: () => ({}), close() {} }; } });
    emitBook(100, 100.02);
    ingest({ type: 'binanceTrade', symbol: 'BTCUSDT', at, exchangeMs: at, id: 1, price: 100 });
    at += 100;
    ingest({ type: 'binanceTrade', symbol: 'BTCUSDT', at, exchangeMs: at, id: 2, price: 101 });
    assert.ok(controller.snapshot().arms.gapOnly.openPosition);
    controller.stop();
    assert.equal(controller.snapshot().state, 'draining');
    at += 1_300_000;
    emitBook(102, 102.02);
    const report = await controller.done;
    assert.equal(report.state, 'completed');
    assert.equal(report.arms.gapOnly.tradeCount, 1);
    assert.equal(report.arms.withScheduled.netAfterFeesUsdt, report.arms.gapOnly.netAfterFeesUsdt);
    const trades = (await readFile(join(directory, 'trades.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(trades.length, 2);
    assert.ok(trades.every(trade => Number.isFinite(trade.feesUsdt) && trade.fundingUsdt === null));
    assert.equal(JSON.parse(await readFile(join(directory, 'report.json'))).trades.gapOnly.length, 1);
    await access(join(directory, 'runs', report.runId + '.json'));
    const text = await readFile(join(directory, 'report.txt'), 'utf8');
    assert.match(text, /funding excluded/);
    assert.match(text, /Trade-by-trade results/);
  } finally { await controller?.abort(); await rm(directory, { recursive: true, force: true }); }
});

test('aborting a paper run preserves unresolved positions and never publishes a winner', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'paper-abort-'));
  let at = EPOCH, ingest, controller;
  try {
    controller = await startPaperComparison({ outputDirectory: directory, pairs, now: () => at,
      feedsFactory: ({ onEvent }) => { ingest = onEvent; return { snapshot: () => ({}), close() {} }; } });
    ingest({ type: 'lbankBook', symbol: 'BTCUSDT', at, exchangeMs: at, bids: [[100, 10]], asks: [[100.02, 10]] });
    controller.lossExperiment({ symbol: 'BTCUSDT', balanceUsdt: 40, side: 'buy' });
    const report = await controller.abort();
    assert.equal(report.state, 'incomplete');
    assert.equal(report.lossExperiment.unresolved, true);
    assert.ok(report.lossExperiment.openPosition);
    assert.equal(report.lossExperiment.tradeCount, 0);
    assert.equal(report.comparison.winner, null);
  } finally { await controller?.abort(); await rm(directory, { recursive: true, force: true }); }
});

test('catalog failure yields an explicit failed report without starting a feed', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'paper-catalog-'));
  let called = false;
  try {
    const controller = await startPaperComparison({ outputDirectory: directory,
      catalog: async () => { throw new Error('network unavailable'); },
      feedsFactory: () => { called = true; throw new Error('must not start'); } });
    const report = await controller.done;
    assert.equal(report.state, 'failed');
    assert.equal(report.reason, 'public_market_data_unavailable');
    assert.equal(called, false);
    await assert.rejects(access(join(directory, 'paper-comparison.lock')));
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('processing failure after usable flat data cannot be reported as a completed comparison', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'paper-processing-failure-'));
  let controller;
  try {
    controller = await startPaperComparison({ outputDirectory: directory, pairs, now: () => EPOCH,
      onStatus(status) { if (status.state === 'collecting') throw new Error('injected processing failure'); },
      feedsFactory: ({ onEvent }) => {
        onEvent({ type: 'lbankBook', symbol: 'BTCUSDT', at: EPOCH, exchangeMs: EPOCH, bids: [[100, 10]], asks: [[100.02, 10]] });
        onEvent({ type: 'binanceBook', symbol: 'BTCUSDT', at: EPOCH, exchangeMs: EPOCH, bid: 100, ask: 100.02 });
        onEvent({ type: 'binanceTrade', symbol: 'BTCUSDT', at: EPOCH, exchangeMs: EPOCH, id: 1, price: 100 });
        return { snapshot: () => ({}), close() {} };
      } });
    const report = await controller.done;
    assert.equal(report.state, 'failed');
    assert.equal(report.reason, 'paper_processing_failed');
    assert.equal(report.comparison.complete, false);
    assert.equal(report.comparison.winner, null);
    assert.equal(JSON.parse(await readFile(join(directory, 'report.json'))).comparison.complete, false);
    await assert.rejects(access(join(directory, 'paper-comparison.lock')));
  } finally { await controller?.abort(); await rm(directory, { recursive: true, force: true }); }
});

test('a second writer cannot overwrite an active comparison directory', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'paper-owner-'));
  let controller;
  const options = { outputDirectory: directory, pairs,
    feedsFactory: () => ({ snapshot: () => ({}), close() {} }) };
  try {
    controller = await startPaperComparison(options);
    await assert.rejects(startPaperComparison(options));
  } finally { await controller?.abort(); await rm(directory, { recursive: true, force: true }); }
});

test('CLI validates explicit configuration and has a no-network help path', () => {
  const parsed = parsePaperArgs(['--duration-ms', '10800000', '--notional-usdt', '100', '--fee-rate', '0.0006', '--output-dir', '/tmp/paper']);
  assert.equal(parsed.durationMs, 10800000);
  assert.equal(parsed.notionalUsdt, 100);
  assert.equal(parsed.feeRate, 0.0006);
  assert.equal(parsed.outputDirectory, resolve('/tmp/paper'));
  assert.deepEqual(parsePaperArgs(['--help']), { help: true });
  assert.throws(() => parsePaperArgs(['--fee-rate', 'not-a-number']), /invalid_paper_argument/);
  assert.throws(() => parsePaperArgs(['--live']), /invalid_paper_argument/);
  assert.throws(() => parsePaperArgs(['--duration-ms', '1']), /invalid_paper_argument/);
  assert.throws(() => parsePaperArgs(['--fee-rate', '-0.01']), /invalid_paper_argument/);
});

test('startup IPC, disconnects and signals retain stop or abort until the controller exists', () => {
  const cases = [
    { events: [['message', { type: 'stop' }]], expected: 'stop' },
    { events: [['message', 'abort'], ['disconnect']], expected: 'abort' },
    { events: [['disconnect']], expected: 'stop' },
    { events: [['SIGINT'], ['SIGTERM']], expected: 'abort' },
  ];
  for (const entry of cases) {
    const processLike = new EventEmitter(), calls = [], messages = [];
    const controls = installPaperControls({ processLike, send: value => messages.push(value) });
    processLike.emit('message', { type: 'loss-experiment', id: 'early' });
    assert.equal(messages[0].error, 'paper_comparison_starting');
    for (const event of entry.events) processLike.emit(...event);
    assert.equal(calls.length, 0);
    controls.attach({ stop: () => calls.push('stop'), abort: () => calls.push('abort') });
    assert.deepEqual(calls, [entry.expected]);
    controls.dispose();
    assert.equal(processLike.eventNames().length, 0);
  }
});

test('paper entrypoint import graph contains no authenticated transport, browser or live broker', async () => {
  const start = fileURLToPath(new URL('../../scripts/run-paper-comparison.mjs', import.meta.url));
  const seen = new Set();
  async function visit(path) {
    if (seen.has(path)) return;
    seen.add(path);
    assert.doesNotMatch(path, /lbank-lib|lbank-transport|lbank-broker|account-safety|account-runtime|run-lbank-live|run-lbank-cycle/);
    const source = await readFile(path, 'utf8');
    for (const match of source.matchAll(/(?:from\s+|import\s*)['"]([^'"]+)['"]/g)) {
      if (match[1].startsWith('.')) await visit(resolve(dirname(path), match[1]));
    }
  }
  await visit(start);
  assert.ok(seen.size > 10);
});
