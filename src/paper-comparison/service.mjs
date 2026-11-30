import { mkdir, writeFile, rename, unlink, appendFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { discover } from '../universe.mjs';
import { acquireLock } from '../live/lock.mjs';
import { PaperComparison } from './engine.mjs';
import { createPublicFeeds } from './public-feeds.mjs';

async function atomicJson(path, value) {
  const temporary = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await rename(temporary, path);
  } finally { await unlink(temporary).catch(() => {}); }
}

export function formatPaperReport(report) {
  const money = value => Number.isFinite(value) ? value.toFixed(6) : 'unavailable';
  const arms = report.arms ?? {};
  const rows = [
    'LBank public-data paper comparison',
    'Simulation only; no real orders or account access.',
    `State: ${report.state}; reason: ${report.reason ?? 'none'}`,
    `Started: ${new Date(report.startedAt).toISOString()}`,
    `Finished: ${report.finishedAt ? new Date(report.finishedAt).toISOString() : 'still running'}`,
    `Entry budget per arm: ${report.config?.notionalUsdt ?? 'unknown'} USDT`,
    `Fee assumption per side: ${report.config?.feeRate ?? 'unknown'}`,
    '', 'Closed trades after assumed fees (funding excluded):',
    `With scheduled trades: ${arms.withScheduled?.tradeCount ?? 0} trades; ${money(arms.withScheduled?.netAfterFeesUsdt)} USDT`,
    `Gap trades only: ${arms.gapOnly?.tradeCount ?? 0} trades; ${money(arms.gapOnly?.netAfterFeesUsdt)} USDT`,
    `Difference (with scheduled minus gap only): ${money(report.comparison?.differenceAfterFeesUsdt)} USDT`,
    `Sample interpretation: ${report.comparison?.interpretation ?? 'unavailable'}`,
    `Sample leader: ${report.comparison?.winner ?? 'not established'}`,
    '', 'Assumptions and limitations:', ...(report.assumptions ?? []).map(value => '- ' + value),
    '', 'Trade-by-trade results:',
    'Arm | Strategy | Symbol | Side | Entry UTC | Exit UTC | Notional USDT | Gross USDT | Fees USDT | Net after fees USDT | Exit reason',
  ];
  for (const arm of ['withScheduled', 'gapOnly']) for (const trade of report.trades?.[arm] ?? []) {
    rows.push([arm, trade.strategy, trade.symbol, trade.side, new Date(trade.entryAt).toISOString(),
      new Date(trade.exitAt).toISOString(), money(trade.entryNotionalUsdt), money(trade.grossUsdt),
      money(trade.feesUsdt), money(trade.netAfterFeesUsdt), trade.reason].join(' | '));
  }
  if (report.lossExperiment) {
    rows.push('', 'Separate paper-only loss-threshold experiment (excluded from both arms):',
      `Hypothetical balance: ${report.lossExperiment.hypotheticalBalanceUsdt} USDT`,
      `Closed trades: ${report.lossExperiment.tradeCount}; result after fees: ${money(report.lossExperiment.netAfterFeesUsdt)} USDT`,
      'A threshold triggers an attempted simulated close; it does not force or cap a loss.');
  }
  return rows.join('\n') + '\n';
}

function invalidateReport(report, state, reason) {
  return { ...report, state, reason, comparison: report.comparison ? {
    ...report.comparison, complete: false, winner: null, interpretation: 'pending_or_incomplete' } : undefined };
}

export async function startPaperComparison({ outputDirectory, durationMs = 3 * 60 * 60_000,
  notionalUsdt = 100, feeRate = 0.0006, jumpThresholdBps = 100, ordersPerMajor = 10,
  seed = randomUUID(), pairs = null, onStatus = () => {}, onResult = () => {},
  now = Date.now, catalog = discover, feedsFactory = createPublicFeeds,
  noDataTimeoutMs = 60_000, maxDrainMs = 21 * 60_000, pollMs = 1000 } = {}) {
  if (!outputDirectory) throw new Error('paper_output_directory_required');
  const directory = resolve(outputDirectory);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const lock = await acquireLock(join(directory, 'paper-comparison.lock'));
  const initial = { schema: 'paper-comparison/v1', state: 'starting', paperOnly: true,
    startedAt: now(), updatedAt: now(), config: { durationMs, notionalUsdt, feeRate, jumpThresholdBps, ordersPerMajor, seed } };
  let engine, feeds, interval, closed = false, finishing = null, writerError = null, writes = Promise.resolve();
  let resolveDone;
  const done = new Promise(resolve => { resolveDone = resolve; });
  const statusPath = join(directory, 'status.json'), reportPath = join(directory, 'report.json');
  const tradesPath = join(directory, 'trades.jsonl'), eventsPath = join(directory, 'events.jsonl');
  const queue = operation => {
    writes = writes.then(operation).catch(error => { writerError ??= error; });
    return writes;
  };
  const publish = snapshot => {
    onStatus(snapshot);
    queue(() => atomicJson(statusPath, snapshot));
  };
  const finish = reason => {
    if (finishing) return finishing;
    finishing = (async () => {
      closed = true;
      clearInterval(interval);
      try { feeds?.close(); } catch { reason = 'paper_processing_failed'; }
      if (engine?.finishedAt === null) engine.finish(now(), reason);
      let report = engine ? engine.report(now()) : { ...initial, state: 'failed', reason, updatedAt: now(), finishedAt: now() };
      if (['paper_processing_failed', 'public_market_data_unavailable', 'paper_report_write_failed'].includes(reason)) report = invalidateReport(report, 'failed', reason);
      if (reason === 'operator_aborted_paper_run') report = invalidateReport(report, 'incomplete', reason);
      if (writerError) report = invalidateReport(report, 'failed', 'paper_report_write_failed');
      if (feeds) {
        try { report.publicConnections = feeds.snapshot(); }
        catch { report = invalidateReport(report, 'failed', 'paper_processing_failed'); }
      }
      try {
        await writes;
        if (writerError) report = invalidateReport(report, 'failed', 'paper_report_write_failed');
        await atomicJson(statusPath, report);
        await atomicJson(reportPath, report);
        await writeFile(join(directory, 'report.txt'), formatPaperReport(report), { mode: 0o600 });
        if (report.runId) {
          const archive = join(directory, 'runs');
          await mkdir(archive, { recursive: true, mode: 0o700 });
          await atomicJson(join(archive, report.runId + '.json'), report);
        }
      } catch {
        report = invalidateReport(report, 'failed', 'paper_report_write_failed');
        // If one artifact failed after an earlier JSON write, do not leave that
        // earlier report claiming success when the dashboard is restarted.
        await atomicJson(statusPath, report).catch(() => {});
        await atomicJson(reportPath, report).catch(() => {});
      } finally {
        await lock.release().catch(() => {});
        try { onStatus(report); } catch {}
        try { onResult(report); } catch {}
        resolveDone(report);
      }
      return report;
    })();
    return finishing;
  };
  try {
    await atomicJson(statusPath, initial); onStatus(initial);
    if (!pairs) {
      const discovered = await catalog();
      pairs = discovered.discovery.filter(pair => Number(pair.lbank.volumeMultiple) === 1);
    }
    engine = new PaperComparison({ pairs, durationMs, notionalUsdt, feeRate, jumpThresholdBps,
      ordersPerMajor, seed, startedAt: now(), now,
      onEvent(event) {
        queue(() => appendFile(eventsPath, JSON.stringify(event) + '\n', { mode: 0o600 }));
        if (event.event === 'paper_trade_closed') queue(() => appendFile(tradesPath, JSON.stringify(event.trade) + '\n', { mode: 0o600 }));
      } });
    await writeFile(eventsPath, '', { mode: 0o600 });
    await writeFile(tradesPath, '', { mode: 0o600 });
    feeds = feedsFactory({ pairs: [...engine.pairs.values()], now,
      onEvent(event) { if (!closed) engine.ingest(event); } });
    const tick = () => {
      if (closed) return;
      const at = now();
      try {
        engine.tick(at);
        if (writerError) { void finish('paper_report_write_failed'); return; }
        if (engine.firstUsableAt === null && at - engine.startedAt >= noDataTimeoutMs) {
          void finish('no_usable_public_quotes'); return;
        }
        if (engine.state === 'draining' && at - engine.entryDeadlineAt >= maxDrainMs) {
          void finish('paper_exit_data_unavailable'); return;
        }
        if (engine.finishedAt !== null) { void finish(engine.reason); return; }
        publish({ ...engine.snapshot(at), publicConnections: feeds.snapshot() });
      } catch { void finish('paper_processing_failed'); }
    };
    interval = setInterval(tick, pollMs);
    tick();
    return {
      done, paths: { directory, statusPath, reportPath, tradesPath },
      snapshot: () => engine.snapshot(now()),
      stop() { if (closed) return; engine.stopEntries('operator_stop', now()); engine.tick(now()); publish(engine.snapshot(now())); if (engine.finishedAt !== null) void finish(engine.reason); },
      abort() { return finish('operator_aborted_paper_run'); },
      lossExperiment(options) { const result = engine.startLossExperiment(options, now()); publish(engine.snapshot(now())); return result; },
    };
  } catch (error) {
    await finish(error?.message === 'paper_no_compatible_pairs' ? error.message : 'public_market_data_unavailable');
    return { done, paths: { directory, statusPath, reportPath, tradesPath }, snapshot: () => ({ ...initial, state: 'failed' }),
      stop() {}, abort: () => done, lossExperiment() { throw new Error('paper_comparison_not_running'); } };
  }
}
