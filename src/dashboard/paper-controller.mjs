import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, stat, writeFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export function paperStartOptions(body = {}) {
  const durationHours = body.durationHours ?? 3;
  const notionalUsdt = body.notionalUsdt ?? 100;
  const feeRate = body.feeRate ?? 0.0006;
  if (typeof durationHours !== 'number' || !Number.isFinite(durationHours) || durationHours < 1 / 60 || durationHours > 24 ||
      typeof notionalUsdt !== 'number' || !Number.isFinite(notionalUsdt) || notionalUsdt <= 0 || notionalUsdt > 1e6 ||
      typeof feeRate !== 'number' || !Number.isFinite(feeRate) || feeRate < 0 || feeRate > 0.01) throw Error('Invalid paper duration, size or fee.');
  return { durationMs: Math.round(durationHours * 3_600_000), notionalUsdt, feeRate };
}

async function readJson(path) {
  const info = await stat(path);
  if (!info.isFile() || info.size > 5 * 1024 * 1024) throw Error('paper_report_unavailable');
  return JSON.parse(await readFile(path, 'utf8'));
}

export async function createPaperController({ directory, env = process.env, spawnProcess = spawn } = {}) {
  let child = null, starting = false, stopping = false, status = null, report = null, output = null;
  const latestPath = join(directory, 'latest.json');
  try {
    const latest = await readJson(latestPath);
    if (/^[a-f0-9-]{36}$/.test(latest.runDirectory ?? '')) output = join(directory, latest.runDirectory);
  } catch { /* The first comparison has no report. */ }
  async function refreshSaved() {
    if (!output || child) return;
    const terminal = value => ['completed', 'no_data', 'incomplete', 'failed'].includes(value?.state);
    try {
      const saved = await readJson(join(output, 'status.json'));
      status = terminal(saved) ? saved : terminal(status) ? status : {
        ...saved, state: 'incomplete', reason: 'paper_process_not_owned',
        comparison: saved.comparison ? { ...saved.comparison, complete: false, winner: null,
          interpretation: 'pending_or_incomplete' } : undefined,
      };
    } catch {}
    try {
      const saved = await readJson(join(output, 'report.json'));
      if (terminal(saved)) { report = saved; status = saved; }
    } catch {}
  }
  await refreshSaved();
  return {
    async snapshot() {
      await refreshSaved();
      return { running: Boolean(child || starting), canStart: !child && !starting,
        canStop: Boolean(child?.connected && !stopping),
        canExperiment: Boolean(child?.connected && !stopping && status?.state === 'collecting'),
        status, report, downloadUrl: report ? '/api/paper-comparison/report' : null };
    },
    async start(body, { jumpThresholdBps = 100, ordersPerMajor = 10 } = {}) {
      if (child || starting) throw Error('A paper comparison is already running.');
      const options = paperStartOptions(body);
      starting = true;
      try {
        const runDirectory = randomUUID();
        output = join(directory, runDirectory);
        await mkdir(output, { recursive: true });
        const temp = latestPath + '.' + randomUUID() + '.tmp';
        try { await writeFile(temp, JSON.stringify({ runDirectory }) + '\n', { flag: 'wx', mode: 0o600 }); await rename(temp, latestPath); }
        finally { await unlink(temp).catch(() => {}); }
        status = { state: 'starting', startedAt: Date.now(), updatedAt: Date.now(), config: options };
        report = null; stopping = false;
        const args = [fileURLToPath(new URL('../../scripts/run-paper-comparison.mjs', import.meta.url)),
          '--output-dir', output, '--duration-ms', String(options.durationMs), '--notional-usdt', String(options.notionalUsdt),
          '--fee-rate', String(options.feeRate), '--jump-threshold-bps', String(jumpThresholdBps),
          '--orders-per-major', String(ordersPerMajor)];
        // Public-data paper code receives no authentication or private browser
        // configuration. The live runner and account are never controlled here.
        const safeEnvironment = Object.fromEntries(Object.entries(env).filter(([key]) =>
          /^(?:PATH|SystemRoot|WINDIR|COMSPEC|PATHEXT|HOME|USERPROFILE|LOCALAPPDATA|APPDATA|TEMP|TMP|TMPDIR|LANG|LC_ALL|TZ|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE)$/i.test(key)));
        const worker = spawnProcess(process.execPath, args, {
          cwd: fileURLToPath(new URL('../../', import.meta.url)), env: safeEnvironment,
          stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
        });
        child = worker;
        worker.on('message', message => {
          if (message?.type === 'paper-status') status = message.status;
          if (message?.type === 'paper-result') { report = message.result; status = message.result; }
        });
        worker.once('error', () => {
          status = { ...status, state: 'failed', reason: 'paper_process_unavailable', updatedAt: Date.now(),
            comparison: status?.comparison ? { ...status.comparison, complete: false, winner: null,
              interpretation: 'pending_or_incomplete' } : undefined };
          if (!worker.pid && child === worker) child = null;
        });
        worker.once('exit', code => {
          if (child === worker) child = null;
          if (!['completed', 'no_data', 'incomplete', 'failed'].includes(status?.state)) {
            status = { ...status, state: 'incomplete', reason: 'paper_process_ended', exitCode: code, updatedAt: Date.now(),
              comparison: status?.comparison ? { ...status.comparison, complete: false, winner: null,
                interpretation: 'pending_or_incomplete' } : undefined };
          }
        });
        return { message: 'Paper comparison started. Live trading is unchanged.' };
      } finally { starting = false; }
    },
    stop() {
      if (!child?.connected) throw Error('No controllable paper comparison is running.');
      if (!stopping) { stopping = true; child.send({ type: 'stop' }, () => {}); }
      return { message: 'New paper entries stopped; existing simulated positions are draining.' };
    },
    experiment(body) {
      if (!child?.connected || stopping || status?.state !== 'collecting') return Promise.reject(Error('Start a paper comparison and wait for fresh prices first.'));
      if (typeof body.balanceUsdt !== 'number' || !Number.isFinite(body.balanceUsdt) || body.balanceUsdt <= 0 || body.balanceUsdt > 1e6 ||
          !['BTCUSDT', 'ETHUSDT', 'SOLUSDT'].includes(body.symbol)) return Promise.reject(Error('Enter a valid hypothetical balance and major symbol.'));
      const id = randomUUID(), worker = child;
      return new Promise((resolve, reject) => {
        const finish = (error, result) => { clearTimeout(timeout); worker.off('message', receive); worker.off('exit', exited); error ? reject(error) : resolve(result); };
        const receive = message => {
          if (message?.type === 'paper-experiment-result' && message.id === id) {
            finish(message.error ? Error(String(message.error).slice(0, 120)) : null,
              { message: 'Paper-only loss-threshold experiment started.', experiment: message.experiment });
          }
        };
        const exited = () => finish(Error('Paper process stopped before confirming the experiment.'));
        const timeout = setTimeout(() => finish(Error('Paper experiment was not confirmed. Check status before retrying.')), 5000);
        worker.on('message', receive); worker.once('exit', exited);
        worker.send({ type: 'loss-experiment', id, balanceUsdt: body.balanceUsdt, symbol: body.symbol }, error => {
          if (error) finish(Error('Could not reach the paper process.'));
        });
      });
    },
    async report() { await refreshSaved(); return report; },
  };
}
