import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { createResearchRecorder } from '../research/recorder.mjs';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { createBitbaseAdapter } from './adapter.mjs';
import { entryMarginPlan, entryMarginPolicy } from './entry-sizing.mjs';
import { kharaki } from './kharaki.mjs';
import { startBitbasePaper } from './paper-runner.mjs';
import { createBitbaseLive } from './live-runner.mjs';
import { bitbaseControls } from './dashboard-controls.mjs';
import { PriceWindows } from '../live/price-window.mjs';
import { readJournal } from '../live/journal.mjs';
import { bitbaseJournal, executionSnapshot } from './journal-model.mjs';

import { join } from 'node:path';
import { readJumpThreshold, validJumpThreshold, jumpThresholdFile } from '../live/confirmed-jump-signals.mjs';
import { readEntryPriceWeight, validEntryPriceWeight, entryPriceWeightFile } from '../live/jump-gap-entry.mjs';
import { saveSchedule } from '../live/random-schedule.mjs';

const directory = 'journals/bitbase';
const thresholdPath = join(directory, jumpThresholdFile);
const weightPath = join(directory, entryPriceWeightFile);
let weight = await readEntryPriceWeight(weightPath);
let saving = false;

const port = Number(process.argv[2] ?? 8794);
if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw Error('Invalid dashboard port');
const instance = randomUUID();
const adapter = createBitbaseAdapter();
const viewRoot = new URL('../dashboard/', import.meta.url);
const template = await readFile(new URL('dashboard.html', viewRoot), 'utf8');
const html = template.replace('<body>', `<body data-trading-venue="Bitbase" data-dashboard-instance="${instance}">`)
  .replace('<title>Cross-Exchange Execution Monitor</title>', '<title>Bitbase Execution Monitor</title>')
  .replace('Start live LBank bot', 'Start live Bitbase bot')
  .replace('id="restartLbank" disabled>Restart<', 'id="restartLbank" disabled>Restart live<')
  .replace('id="experimentPanel"', 'id="experimentPanel" hidden')
  .replace('LBank margin balance', 'Bitbase available margin')
  .replace('id="entryHoursNext" class="muted"></span>', 'id="entryHoursNext" class="muted"></span>' +
    '<strong id="bitbasePreset">' + kharaki.name + '</strong><span class="muted">Up to ' +
    entryMarginPolicy.maxFraction * 100 + '% margin · ' + entryMarginPolicy.exchangeCapFraction * 100 +
    '% of exchange cap · automatic leverage by tier</span><span class="muted" id="bitbaseLeverageProgress" role="status"></span>')
  .replace('0% targets LBank.', '0% targets Bitbase.')
  .replace('For LBank, the captured gap estimate compares the verified average entry fill with the latest Binance trade observed when the bot received LBank’s order acknowledgement.',
    'The captured gap estimate compares the verified average entry fill with the latest Binance trade observed when the bot received Bitbase’s order acknowledgement.');
const assets = new Map(await Promise.all([
  ['/style.css', 'dashboard.css', 'text/css'],
  ['/app.js', 'dashboard.js', 'text/javascript'],
  ['/daily-entry-schedule.js', '../live/daily-entry-schedule.mjs', 'text/javascript'],
  ['/position-timeline.js', 'position-timeline.js', 'text/javascript'],
  ['/position-stats.js', 'position-stats.js', 'text/javascript'],
].map(async ([path, file, type]) => [path, { type, body: await readFile(new URL(file, viewRoot)) }])));
const priceWindows = new PriceWindows(join(directory, 'price-windows'), { afterMs: 1000 });
const candidates = [];
const paper = startBitbasePaper(adapter, { priceWindows, onCandidate: entry => {
  candidates.push(entry);
  if (candidates.length > 150) candidates.shift();
  void live.candidate(entry);
} });
paper.setThreshold(await readJumpThreshold(thresholdPath));
paper.setEntryPriceWeight(weight);
const live = createBitbaseLive(adapter, paper.quote, { directory, priceWindows, leveragePlanner: paper.leveragePlanner,
  async startResearch() {
    if (process.env.RESEARCH_UPLOAD_ENABLED === '0') return null;
    const startedAt = Date.now();
    const accountUid = await adapter.researchAccountUid().catch(() => null);
    return createResearchRecorder({ venue: 'bitbase', runtime: directory,
      sessionId: new Date(startedAt).toISOString().replaceAll(':', '-') + '-' + randomUUID(),
      startedAt, accountUid, settings: { venue: 'bitbase', preset: kharaki.name, beforeMs: 1000, afterMs: 1000,
        coverage: 'recorded Binance trades and Bitbase bid/ask around live entry attempts' } });
  },
});
const journalPath = 'journals/bitbase/live-orders.jsonl';
const recovery = await readJournal(journalPath);
const incident = recovery.events.findLast(row => row.event === 'entry_intent' || row.event === 'trade_terminal');
if (recovery.truncatedTail || incident?.event === 'entry_intent') {
  const halted = recovery.events.findLast(row => row.event === 'runner_halted' && row.seq > incident?.seq);
  live.state.status = 'halted';
  live.state.lastReason = halted?.reason ?? 'Previous Bitbase trade is unresolved';
  live.state.orderId = halted?.orderId ?? null;
} else if (incident?.reason === 'venue_risk_control') {
  live.state.lastReason = incident.reason;
}
let journalSnapshot;
let pending;
let latestAccount;
let restarting = false;
let restartError;

function accountStatus() {
  if (!pending) pending = adapter.status().then(value => {
    paper.setAccount(value);
    latestAccount = { ...value, observedAt: Date.now() };
    return value;
  }).finally(() => { pending = null; });
  return pending;
}
const refreshAccount = () => void accountStatus().catch(() => {});
refreshAccount();
setInterval(refreshAccount, 5000).unref();

function runnerStatus() {
  const status = live.state.status;
  const { entrySchedule } = kharaki;
  const liveLabel = live.state.busy ? 'Live runner managing a trade' : 'Live runner active';
  const exitLabel = live.state.activeExit ? 'Timed market close · ' + live.state.activeExit.plannedHoldMs + ' ms' : 'Timed market close · 1–2 seconds';
  return {
    instance, venue: 'Bitbase', preset: kharaki.name,
    ...bitbaseControls(live.state, { restarting, saving }),
    canSetHours: false, leveragePlanner: paper.leveragePlanner.state, marginPolicy: entryMarginPolicy, exitPolicy: live.state.exitPolicy, activeExit: live.state.activeExit,
    gapThreshold: paper.state.thresholdBps, entryPriceWeight: weight, entrySchedule,
    status: restartError ?? (restarting ? 'Restart queued. Waiting for the current operation to finish.' :
      status === 'halted' ? 'Live runner halted · ' + live.state.lastReason :
      status === 'live' ? liveLabel + ' · ' + exitLabel :
      status === 'starting' ? 'Live runner starting' :
      status === 'stopping' ? 'Live runner stopping' :
      live.state.lastReason === 'account_changed' ? 'Stopped · Bitbase account changed. Check the signed-in account.' :
      live.state.lastReason === 'venue_risk_control' ?
        'Stopped · ' + exitLabel + ' · Bitbase rejected the last entry under risk control. Check trading eligibility before starting.' :
        'Live runner stopped · ' + exitLabel),
  };
}

async function restartRunner({ project = false, resumeLive = true } = {}) {
  try {
    // A halted runner can still own a journal, upload worker and live lock.
    // Release them before replacement without resuming or clearing its incident.
    if (resumeLive || live.state.status === 'halted') {
      await live.stop({ flatten: false });
      while (live.state.busy || live.state.status === 'stopping') await delay(250);
      if (live.state.status !== 'off') throw Error('Bitbase halted while draining. Check the account before restarting.');
    }
    const mayResume = resumeLive && !['venue_risk_control', 'account_changed'].includes(live.state.lastReason);
    if (project) await replaceDashboard(mayResume);
    else if (mayResume) await live.start();
  } catch (error) { restartError = error.message; }
  finally { restarting = false; }
}

async function replaceDashboard(resumeLive) {
  await new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
  try {
    await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), String(port),
        '--restart-child', ...(resumeLive ? ['--resume-live'] : [])], {
        cwd: process.cwd(), detached: true, windowsHide: true,
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      });
      const timeout = setTimeout(() => {
        child.kill();
        reject(Error('Bitbase dashboard replacement timed out'));
      }, 15_000);
      const failed = error => { clearTimeout(timeout); reject(error); };
      child.once('error', failed);
      child.once('close', () => failed(Error('Could not restart the Bitbase dashboard')));
      child.once('message', message => {
        if (message !== 'dashboard-listening') return;
        clearTimeout(timeout);
        resolve();
      });
    });
    process.exit(0);
  } catch (error) {
    server.listen(port, '127.0.0.1');
    throw error;
  }
}

async function readOrderJournal() {
  const file = await stat(journalPath).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  const version = file ? file.mtimeMs + '/' + file.size : '';
  if (journalSnapshot?.version !== version) {
    const { events, truncatedTail } = await readJournal(journalPath);
    journalSnapshot = { version, orders: bitbaseJournal(events), truncatedTail };
  }
  return journalSnapshot;
}

const server = createServer(async (request, response) => {
  // A tab left open on the reused LBank port polls its old URL. Give it the
  // new instance ID to trigger a reload, without offering any trading controls.
  if (request.url === '/api/lbank-runner' && request.method === 'GET') {
    return response.writeHead(409, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      .end(JSON.stringify({ instance, venue: 'Bitbase', canStart: false, canStop: false,
        status: 'This dashboard now runs Bitbase. Refresh the page.' }));
  }
  if (request.url === '/api/bitbase-runner' && request.method === 'GET') {
    const researchUpload = await readFile(join(directory, 'research-upload', 'status.json'), 'utf8')
      .then(JSON.parse).catch(() => null);
    return response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      .end(JSON.stringify({ ...runnerStatus(), researchUpload }));
  }
  if (request.method === 'POST' && ['/api/live', '/api/bitbase-runner'].includes(request.url)) {
    const host = '127.0.0.1:' + port;
    const reply = (code, body) => response.writeHead(code, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ ...body, status: body.status ?? body.error }));
    if (request.headers.host !== host || request.headers.origin !== 'http://' + host)
      return reply(403, { error: 'Use the local Bitbase dashboard' });
    try {
      const action = request.headers['x-bitbase-action'];
      if (['set-gap', 'set-entry-price-weight'].includes(action)) {
        if (!runnerStatus().canChangeControls) return reply(409, { error: 'Wait for the current runner change to finish.' });
        saving = true;
        try {
          await mkdir(directory, { recursive: true });
          if (action === 'set-gap') {
            const value = Number(request.headers['x-lbank-gap-bps']);
            if (!validJumpThreshold(value)) return reply(400, { error: 'Enter a positive jump threshold.' });
            await saveSchedule(thresholdPath, value);
            paper.setThreshold(value);
          } else {
            const raw = request.headers['x-lbank-entry-price-weight'];
            const value = raw?.trim() ? Number(raw) : NaN;
            if (!validEntryPriceWeight(value)) return reply(400, { error: 'Enter a whole Binance weight from 0 to 100%.' });
            await saveSchedule(weightPath, value);
            weight = value;
            paper.setEntryPriceWeight(value);
          }
          return reply(200, { ...runnerStatus(), status: 'Setting applied.' });
        } finally { saving = false; }
      }
      if (saving && ['start', 'start-live', 'restart-live'].includes(action)) return reply(409, { error: 'Wait for the current setting to save.' });
      if (restarting) return reply(409, { error: 'Bitbase restart is already in progress.' });
      restartError = null;
      if (action === 'restart-project') {
        if (!runnerStatus().canRestartProject) return reply(409, { error: 'Bitbase is not ready to restart.' });
        const resumeLive = live.state.status === 'live';
        restarting = true;
        response.once('finish', () => void restartRunner({ project: true, resumeLive }));
        return reply(202, runnerStatus());
      }
      if (action === 'start' || action === 'start-live') await live.start();
      else if (action === 'stop' || action === 'stop-live') await live.stop({ flatten: action === 'stop' });
      else if (action === 'restart-live' && runnerStatus().canStop) {
        restarting = true;
        void restartRunner();
        return reply(202, runnerStatus());
      }
      else return reply(400, { error: 'Unknown Bitbase action' });
      return reply(200, live.state);
    } catch (error) {
      return reply(409, { error: error.message });
    }
  }
  if (request.method !== 'GET') return response.writeHead(405).end();
  if (request.url === '/' || request.url === '/bitbase') return response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store' }).end(html);
  const asset = assets.get(request.url);
  if (asset) return response.writeHead(200, { 'Content-Type': asset.type, 'Cache-Control': 'no-store' }).end(asset.body);
  if (request.url.startsWith('/api/price-window/')) {
    const id = request.url.slice('/api/price-window/'.length);
    if (!/^[a-f0-9-]{36}$/i.test(id)) return response.writeHead(404).end();
    try {
      const tape = await readFile('journals/bitbase/price-windows/' + id + '.json');
      return response.writeHead(200, { 'Content-Type': 'application/json' }).end(tape);
    } catch { return response.writeHead(404).end(); }
  }
  if (request.url === '/api/journal' || request.url === '/api/snapshot') {
    try {
      const { orders, truncatedTail } = await readOrderJournal();
      const options = { orders, candidates: [...candidates].reverse(), symbols: paper.symbols(), tradingSymbols: paper.tradingSymbols(),
        paper: paper.state, live: live.state, account: latestAccount };
      return response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        .end(JSON.stringify(request.url === '/api/snapshot' ? executionSnapshot(options) : { ...options, truncatedTail }));
    } catch {
      return response.writeHead(503, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ error: 'Bitbase journal unavailable' }));
    }
  }
  if (request.url !== '/api/status') return response.writeHead(404).end();
  try {
    const account = latestAccount ?? await Promise.race([accountStatus(), new Promise((_, reject) => {
      setTimeout(() => reject(Error('Bitbase status timeout')), 1500).unref();
    })]);
    const known = Number.isFinite(account.availableMargin) && !account.reconnecting;
    response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      .end(JSON.stringify({ account, marginPolicy: entryMarginPolicy,
        marginPlan: entryMarginPlan(account.availableMargin), paper: paper.state, live: live.state,
        status: known ? 'Bitbase tab connected' : 'Account data unavailable' }));
  } catch {
    response.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      .end(JSON.stringify({ marginPolicy: entryMarginPolicy, paper: paper.state, live: live.state,
        status: 'Cannot read the signed-in Bitbase tab' }));
  }
});
server.listen(port, '127.0.0.1', () => {
  console.log(`Bitbase dashboard http://127.0.0.1:${port}`);
  const resume = () => {
    if (process.argv.includes('--resume-live') && live.state.status === 'off' &&
        live.state.lastReason !== 'venue_risk_control') {
      void live.start().catch(error => { restartError = error.message; });
    }
  };
  if (process.argv.includes('--restart-child') && process.connected) {
    process.send('dashboard-listening', () => {
      if (process.connected) process.disconnect();
      resume();
    });
  } else resume();
});
