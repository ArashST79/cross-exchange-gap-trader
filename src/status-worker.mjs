import { access, rename, writeFile } from 'node:fs/promises';
import { parentPort, workerData } from 'node:worker_threads';
import { markPaper } from './paper.mjs';

const { path, metadata } = workerData;
const temp = path + '.' + process.pid + '.tmp';

async function readPause() {
  try { await access(path + '.pause'); return true; }
  catch (error) { if (error.code !== 'ENOENT') throw error; return false; }
}

parentPort.on('message', async ({ state, updatedAt, wallDriftMs, stats, paperBaskets, ...telemetry }) => {
  let paused = true;
  try {
    paused = await readPause();
    const feeds = Object.fromEntries(Object.entries(stats).map(([symbol, row]) => {
      const b = row.binanceAt === null ? null : updatedAt - row.binanceAt;
      const l = row.lbankAt === null ? null : updatedAt - row.lbankAt;
      const bExchange = row.binanceExchangeMs === null ? null : updatedAt - row.binanceExchangeMs;
      const lExchange = row.lbankExchangeMs === null ? null : updatedAt - row.lbankExchangeMs;
      return [symbol, { ...row, binanceAgeMs: b, lbankDepthAgeMs: l,
        binanceHealthy: state === 'running' && b !== null && b <= 500 && bExchange !== null && bExchange >= -500 && bExchange <= 1000,
        lbankHealthy: state === 'running' && l !== null && l <= 500 && lExchange !== null && lExchange >= -500 && lExchange <= 750 }];
    }));
    await writeFile(temp, JSON.stringify({ ...metadata, ...telemetry, state, updatedAt,
      localWallDriftMs: wallDriftMs, paused, feeds, paperBaskets: paperBaskets.map(markPaper) }));
    await rename(temp, path);
    parentPort.postMessage({ paused, state });
  } catch {
    parentPort.postMessage({ paused, state, warning: 'Dashboard status snapshot unavailable' });
  }
});
