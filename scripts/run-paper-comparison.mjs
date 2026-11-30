#!/usr/bin/env node
// Standalone public-data paper comparison. This command cannot place live orders.
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startPaperComparison } from '../src/paper-comparison/service.mjs';

export function parsePaperArgs(args) {
  const options = {};
  const names = new Map([['--output-dir', 'outputDirectory'], ['--duration-ms', 'durationMs'],
    ['--notional-usdt', 'notionalUsdt'], ['--fee-rate', 'feeRate'],
    ['--jump-threshold-bps', 'jumpThresholdBps'], ['--orders-per-major', 'ordersPerMajor'], ['--seed', 'seed']]);
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--help' || args[index] === '-h') return { help: true };
    const key = names.get(args[index]);
    if (!key || index + 1 >= args.length) throw new Error('invalid_paper_argument');
    const raw = args[++index];
    options[key] = ['outputDirectory', 'seed'].includes(key) ? raw : Number(raw);
    if (typeof options[key] === 'number' && !Number.isFinite(options[key])) throw new Error('invalid_paper_argument');
  }
  options.outputDirectory = resolve(options.outputDirectory ??
    (process.env.LBANK_RUNTIME_DIR ? resolve(process.env.LBANK_RUNTIME_DIR, 'paper-comparison') :
      fileURLToPath(new URL('../journals/lbank-cycle/paper-comparison/', import.meta.url))));
  if ((options.durationMs !== undefined && !(Number.isSafeInteger(options.durationMs) && options.durationMs >= 1000 && options.durationMs <= 86_400_000)) ||
      (options.notionalUsdt !== undefined && !(options.notionalUsdt > 0 && options.notionalUsdt <= 1e6)) ||
      (options.feeRate !== undefined && !(options.feeRate >= 0 && options.feeRate <= 0.01)) ||
      (options.jumpThresholdBps !== undefined && !(options.jumpThresholdBps > 0)) ||
      (options.ordersPerMajor !== undefined && !(Number.isSafeInteger(options.ordersPerMajor) && options.ordersPerMajor >= 1 && options.ordersPerMajor <= 10000)) ||
      (options.seed !== undefined && options.seed.length > 200)) throw new Error('invalid_paper_argument');
  return options;
}

// Install before asynchronous public catalog discovery so a dashboard Stop,
// disconnect or process signal during startup is retained and applied once the
// comparison controller exists.
export function installPaperControls({ processLike = process, send = () => {} } = {}) {
  let controller = null, requested = null;
  const request = intent => {
    if (requested === 'abort') return;
    requested = intent;
    if (controller) {
      if (intent === 'abort') void controller.abort();
      else controller.stop();
    }
  };
  const onDisconnect = () => request('stop');
  const onSignal = () => request(requested ? 'abort' : 'stop');
  const onMessage = message => {
    const type = typeof message === 'string' ? message : message?.type;
    if (type === 'stop' || type === 'abort') request(type);
    else if (type === 'loss-experiment') {
      try {
        if (!controller) throw new Error('paper_comparison_starting');
        send({ type: 'paper-experiment-result', id: message.id ?? null,
          experiment: controller.lossExperiment(message) });
      } catch (error) {
        send({ type: 'paper-experiment-result', id: message.id ?? null, error: error.message });
      }
    }
  };
  processLike.on('disconnect', onDisconnect);
  processLike.on('message', onMessage);
  for (const signal of ['SIGINT', 'SIGTERM']) processLike.on(signal, onSignal);
  return {
    attach(value) {
      controller = value;
      if (requested === 'abort') void controller.abort();
      else if (requested === 'stop') controller.stop();
    },
    dispose() {
      processLike.off('disconnect', onDisconnect);
      processLike.off('message', onMessage);
      for (const signal of ['SIGINT', 'SIGTERM']) processLike.off(signal, onSignal);
    },
  };
}

export async function main(args = process.argv.slice(2)) {
  let options;
  try { options = parsePaperArgs(args); }
  catch { console.error('Invalid paper comparison arguments. Use --help.'); return 2; }
  if (options.help) {
    console.log(`Public-data paper comparison (no real orders)
Usage: npm run paper:compare -- [options]
  --duration-ms 10800000       Three hours of entry acquisition, then normal exits
  --notional-usdt 100          Same fixed entry budget for both arms
  --fee-rate 0.0006            Assumed fee on each side; funding excluded
  --jump-threshold-bps 100     Shared Binance jump threshold
  --orders-per-major 10        Gap orders before one scheduled major entry
  --output-dir PATH           Status, full report and trade-by-trade records
  --seed TEXT                 Reproducible policy draws
SIGINT/SIGTERM stop new paper entries and drain. A second signal aborts paper
collection and marks any unclosed simulated position incomplete.
The live bot, signed-in account and its settings are not accessed or modified.`);
    return 0;
  }
  const send = value => { try { if (process.connected) process.send(value, () => {}); } catch {} };
  const controls = installPaperControls({ send });
  try {
    const controller = await startPaperComparison({ ...options,
      onStatus: status => send({ type: 'paper-status', status }),
      onResult: result => send({ type: 'paper-result', result }) });
    controls.attach(controller);
    const report = await controller.done;
    console.log(JSON.stringify({ state: report.state, reportPath: controller.paths.reportPath,
      comparison: report.comparison ?? null, paperOnly: true }, null, 2));
    if (process.connected) process.disconnect();
    return ['completed', 'no_data'].includes(report.state) ? 0 : 1;
  } finally { controls.dispose(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main();
