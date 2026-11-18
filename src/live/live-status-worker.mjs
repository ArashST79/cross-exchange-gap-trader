// Serializes and writes one bounded live snapshot. Runs off the dispatch path.
import { rename, writeFile } from 'node:fs/promises';
import { parentPort, workerData } from 'node:worker_threads';

const { path: statusPath, metadata } = workerData;
const temp = statusPath + '.' + process.pid + '.tmp';

parentPort.on('message', async ({ metadata: messageMetadata, payload }) => {
  try {
    const now = payload.updatedAt ?? Date.now();
    const feeds = Object.fromEntries(Object.entries(payload.feeds ?? {}).map(([symbol, row]) => [
      symbol, { ...row,
        binanceAgeMs: row.binanceAt === null ? null : now - row.binanceAt,
        lbankDepthAgeMs: row.lbankAt === null ? null : now - row.lbankAt },
    ]));
    const orders = (payload.orders ?? []).slice(-60);
    const snapshot = {
      ...metadata, ...messageMetadata,
      mode: 'live',
      updatedAt: now,
      feeds,
      orders,
      exposure: payload.exposure ?? null,
      account: payload.account ?? null,
      readiness: payload.readiness ?? null,
      risk: payload.risk ?? null,
      readinessBlockers: payload.readinessBlockers ?? [],
      pnl: payload.pnl ?? null,
      fees: payload.fees ?? null,
      latencies: payload.latency ?? payload.latencies ?? null,
      state: payload.state ?? 'starting',
      stopping: payload.stopping === true,
      entriesBlocked: payload.entriesBlocked === true,
      blockReason: payload.blockReason ?? null,
      haltReason: payload.haltReason ?? null,
      incident: payload.incident ?? null,
      publisher: payload.publisher ?? null,
    };
    await writeFile(temp, JSON.stringify(snapshot));
    await rename(temp, statusPath);
    parentPort.postMessage({ ok: true, state: payload.state ?? null });
  } catch {
    parentPort.postMessage({ ok: false, warning: 'Live dashboard snapshot unavailable' });
  }
});
