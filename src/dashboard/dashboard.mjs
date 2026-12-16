import { darkexControl } from './darkex-control.mjs';
import { entryPriceWeightFile, readEntryPriceWeight, validEntryPriceWeight } from '../live/jump-gap-entry.mjs';
import { profileFile, profileStateFile, readProfile, validateProfile } from '../live/experiment-profiles.mjs';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { parseEnv } from 'node:util';
import { mkdir, open, readdir, readFile, stat } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { journalModel } from './journal-model.mjs';
import { createPositionTimelines, positionTimelinePath } from '../bitunix/position-timeline.mjs';
import { majorEntryCycleFile, readMajorEntryCycle, validMajorCount } from '../live/major-entry-cycle.mjs';
import { entryOverrideFile, entryScheduleFile, entryScheduleStatus, makeEntryOverride, readEntryOverride, readEntrySchedule } from '../live/entry-hours.mjs';
import { defaultDailySchedule, validateDailySchedule } from '../live/daily-entry-schedule.mjs';
import { saveSchedule } from '../live/random-schedule.mjs';
import { jumpThresholdFile, readJumpThreshold, validJumpThreshold } from '../live/confirmed-jump-signals.mjs';

const assetRoot = new URL('./', import.meta.url);
const roots = process.env.DASHBOARD_JOURNAL_DIR
  ? [pathToFileURL(resolve(process.env.DASHBOARD_JOURNAL_DIR) + sep)]
  : [new URL('../bitunix/', import.meta.url), pathToFileURL(resolve('journals') + sep),
      pathToFileURL(resolve(process.env.LBANK_RUNTIME_DIR ?? 'journals/lbank-cycle') + sep)];
const port = Number(process.argv[2] ?? 8793);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('invalid dashboard port');
const instance = randomUUID();
const localHost = '127.0.0.1:' + port;
const localOrigin = 'http://' + localHost;
const runtimeDirectory = resolve(process.env.LBANK_RUNTIME_DIR ?? 'journals/lbank-cycle');
const overridePath = join(runtimeDirectory, entryOverrideFile);
let entryOverride = await readEntryOverride(overridePath);
const dailySchedulePath = join(runtimeDirectory, entryScheduleFile);
let dailyEntrySchedule = await readEntrySchedule(dailySchedulePath);
let savingEntryOverride = false;
let savingEntryPriceWeight = false;
const kharaki2 = process.env.LBANK_PRESET === 'kharaki2';
const kharaki = kharaki2 || process.env.LBANK_PRESET === 'kharaki';
const runnerConfigured = process.env.DASHBOARD_MANAGED_VENUE !== 'Darkex' && process.env.DASHBOARD_ALLOW_LBANK_START === '1' &&
  Boolean(process.env.LBANK_WEB_SIGNING_KEY_B64);
let runner = null;
let runnerStatus = runnerConfigured ? 'Ready to start' : 'Live launch is disabled';
let drainAction = null;
let runnerReady = false;
let loopState = null;
let restartingProject = false;

async function restartProject(resumeLive) {
  restartingProject = true;
  runnerStatus = 'Reloading dashboard…';
  const cwd = fileURLToPath(new URL('../../', assetRoot));
  let config;
  try {
    config = await readFile(join(cwd, '.env'), 'utf8').then(parseEnv).catch(error => {
      if (error.code === 'ENOENT') return {};
      throw error;
    });
  } catch {
    restartingProject = false;
    runnerStatus = 'Could not reload the project configuration';
    return;
  }
  server.close(() => {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), String(port),
      '--previous-pid=' + process.pid, ...(resumeLive ? ['--resume-live'] : [])], {
      cwd, env: { ...process.env, ...config }, detached: true, windowsHide: true, stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    child.once('message', message => {
      if (message === 'dashboard-listening') process.exit(0);
    });
    child.once('error', error => console.error('Dashboard restart failed:', error.message));
    child.once('close', () => {
      restartingProject = false;
      runnerStatus = 'Could not restart the dashboard';
      server.listen(port, '127.0.0.1');
    });
  });
  // The restart response has finished. Release polling/keep-alive sockets on this port.
  server.closeAllConnections();
}

function sendRunnerControl(child, action, threshold, schedule, profile) {
  return new Promise(resolve => {
    const id = randomUUID();
    function finish(error) {
      clearTimeout(timeout);
      child.off('message', onMessage);
      child.off('exit', onExit);
      resolve(error);
    }
    function onMessage(message) {
      if (message?.type === 'lbank-controls-result' && message.id === id) finish(message.status);
    }
    const onExit = () => finish('Runner exited while applying the change');
    const timeout = setTimeout(() => finish('Runner did not confirm the change. Check the current value.'), 3000);
    child.on('message', onMessage);
    child.once('exit', onExit);
    child.send({ type: 'lbank-controls', id, action, threshold, schedule, profile }, error => {
      if (error) finish('Could not reach the runner');
    });
  });
}

function startLbankRunner() {
  const script = fileURLToPath(new URL('../../scripts/run-lbank-cycle.mjs', assetRoot));
  const child = spawn(process.execPath, [script], {
    cwd: fileURLToPath(new URL('../../', assetRoot)),
    env: { ...process.env, LBANK_ENABLE_LIVE: '1' },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    windowsHide: true,
  });
  runner = child;
  loopState = null;
  runnerReady = false;
  runnerStatus = 'Live runner starting';
  child.on('message', message => {
    if (runner === child && message?.type === 'kharaki2') loopState = message.state;
    if (message === 'running') {
      runnerReady = true;
      if (!drainAction) runnerStatus = 'Live runner active';
    }
  });
  child.once('error', () => {
    if (child.pid) return;
    runner = null;
    drainAction = null;
    runnerStatus = 'Could not launch the live runner';
  });
  child.once('exit', code => {
    const action = drainAction;
    runner = null;
    drainAction = null;
    if (action === 'restart-live' && code === 0) {
      startLbankRunner();
      return;
    }
    if (action === 'restart-project') {
      void restartProject(code === 0);
      return;
    }
    runnerStatus = code === 0 ? 'Live runner stopped' :
      'Live runner exited (code ' + (code ?? 'unknown') + ')';
  });
}
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_INITIAL_BYTES = 16 * 1024 * 1024;
const MAX_ROWS = 3000;
const SCHEDULE_WINDOW_MS = 2 * 60 * 60 * 1000;
const darkex = process.env.DASHBOARD_MANAGED_VENUE === 'Darkex' ? darkexControl() : null;
const ASSETS = new Map(await Promise.all([
  ['/', 'dashboard.html', 'text/html'],
  ['/style.css', 'dashboard.css', 'text/css'],
  ['/app.js', 'dashboard.js', 'text/javascript'],
  ['/daily-entry-schedule.js', '../live/daily-entry-schedule.mjs', 'text/javascript'],
  ['/position-timeline.js', 'position-timeline.js', 'text/javascript'],
  ['/position-stats.js', 'position-stats.js', 'text/javascript'],
].map(async ([path, file, type]) => {
  const body = await readFile(new URL(file, assetRoot), 'utf8');
  const page = darkex && path === '/' ? body
    .replace('<body>', '<body data-trading-venue="Darkex">')
    .replace('Start live LBank bot', 'Start live Darkex bot')
    .replace('Cross-Exchange Execution Monitor', 'Darkex Kharaki')
    .replace('≥80 bps / confirmed Binance jump', 'Confirmed Binance jump') : body;
  return [path, { body: page, type }];
})));

const cache = new Map();
const priceWindowIdPattern = /^[a-f0-9-]{36}(?:-try-[23])?$/i;

async function loadPriceWindow(id) {
  if (!priceWindowIdPattern.test(id)) return null;
  for (const root of roots) {
    try { return await readFile(new URL('price-windows/' + id + '.json', root), 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return null;
}
const timelines = createPositionTimelines({
  directory: new URL('./position-timelines/', roots[1] ?? roots[0]),
  async openClient() {
    const { open: connect } = await import('../bitunix/bitunix-lib.mjs');
    return connect();
  },
});
let snapshot = JSON.stringify({ sessions: [], signals: [], attempts: [], updatedAt: null });
let publishedSchedule = null;

async function loadSchedule(root) {
  try {
    const cycle = await readMajorEntryCycle(new URL(majorEntryCycleFile, root));
    if (cycle) return { kind: 'order-cycle', ordersPerMajor: cycle.ordersPerMajor ?? 4, ...cycle };
    const state = JSON.parse(await readFile(new URL('random-trade-schedule.json', root), 'utf8'));
    const from = state?.windowStart;
    const at = state?.at;
    if (Number.isSafeInteger(from) && from % SCHEDULE_WINDOW_MS === 0 &&
        Number.isSafeInteger(at) && at >= from && at < from + SCHEDULE_WINDOW_MS &&
        typeof state.attempted === 'boolean') {
      return { windowStart: from, windowEnd: from + SCHEDULE_WINDOW_MS, at, attempted: state.attempted };
    }
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  return null;
}

async function refresh() {
  const schedules = await Promise.all(roots.map(async root => {
    try { return await loadSchedule(root); }
    catch (error) {
      console.error('Dashboard schedule read:', error.code ?? error.name);
      return null;
    }
  }));
  const schedule = schedules.find(state => state?.kind === 'order-cycle') ??
    schedules.filter(Boolean).sort((a,b) => b.windowStart - a.windowStart)[0] ?? null;
  const groups = await Promise.all(roots.map(async (root, index) => {
    let names;
    try { names = await readdir(root); }
    catch (error) {
      if (error.code !== 'ENOENT') console.error('Dashboard journal directory:', error.code ?? error.name);
      return [];
    }
    return Promise.all(names.filter(name => (index === 0 && roots.length > 1
      ? /^bitunix-(?:live|monitor)-.*\.jsonl$/.test(name) : /^(?:live-multi-orders-|bitunix-(?:live|monitor)-|binance-darkex-(?:confirmed-)?(?:paper|monitor|live)-)[\w.-]+\.jsonl$/.test(name)
    )).map(async name => {
      const url = new URL(name, root);
      try { return { name, id: index + '/' + name, url, info: await stat(url) }; }
      catch (error) {
        if (error.code !== 'ENOENT') console.error('Dashboard journal stat:', error.code ?? error.name);
        return null;
      }
    }));
  }));
  const files = groups.flat().filter(file => file?.info.isFile())
    .sort((a, b) => a.info.mtimeMs - b.info.mtimeMs).slice(-32);
  const ids = new Set(files.map(file => file.id));
  const scheduleKey = JSON.stringify(schedule);
  let changed = scheduleKey !== publishedSchedule;
  for (const key of cache.keys()) {
    if (!ids.has(key)) { cache.delete(key); changed = true; }
  }
  for (const { id, url, info } of files) {
    const prev = cache.get(id);
    if (prev?.size === info.size && prev?.mtime === info.mtimeMs) continue;
    changed = true;
    const end = info.size;
    const canAppend = prev && prev.size < end && end - prev.offset <= MAX_BYTES;
    const start = canAppend ? prev.offset : Math.max(0, end - MAX_INITIAL_BYTES);
    const buffer = Buffer.alloc(end - start);
    let bytesRead, startup = prev?.startup;
    try {
      const handle = await open(url, 'r');
      try {
        ({ bytesRead } = await handle.read(buffer, 0, buffer.length, start));
        if (!startup && start > 0) {
          const head = Buffer.alloc(128 * 1024);
          const { bytesRead: count } = await handle.read(head, 0, head.length, 0);
          for (const line of head.subarray(0, count).toString('utf8').split('\n')) {
            if (!line.includes('"startup"')) continue;
            try {
              const event = JSON.parse(line);
              if (event.event === 'startup') { startup = event; break; }
            } catch { /* the final line can be partial */ }
          }
        }
      } finally { await handle.close(); }
    } catch (error) {
      console.error('Dashboard journal file:', id, error.code ?? error.name);
      continue;
    }
    const lastLine = buffer.lastIndexOf(10, bytesRead - 1);
    const firstLine = !canAppend && start > 0 ? buffer.indexOf(10) + 1 : 0;
    const rows = canAppend ? prev.rows : [];
    for (const line of buffer.subarray(firstLine, Math.max(firstLine, lastLine + 1)).toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      try { rows.push(JSON.parse(line)); } catch { /* A malformed log row is skipped. */ }
    }
    startup ??= rows.find(row => row.event === 'startup');
    const tail = rows.slice(-MAX_ROWS);
    cache.set(id, { rows: startup && !tail.includes(startup) ? [startup, ...tail] : tail, startup,
      offset: start + Math.max(0, lastLine + 1),
      size: end, mtime: info.mtimeMs });
  }
  if (changed) {
    const data = journalModel(files.filter(file => cache.has(file.id)).map(file => [file.id, cache.get(file.id)]));
    snapshot = JSON.stringify({ ...data, schedule, updatedAt: Date.now() });
    publishedSchedule = scheduleKey;
    try { timelines.update(data.attempts.filter(row => row.venue?.toLowerCase() === 'bitunix'), cache); }
    catch (error) { console.error('Dashboard timeline update:', error.code ?? error.name); }
  }
}

async function poll() {
  try { await refresh(); } catch (error) { console.error('Dashboard journal read:', error.code ?? error.name); }
  void timelines.poll().catch(error => console.error('Dashboard timeline poll:', error.code ?? error.name));
  setTimeout(poll, 3000).unref();
}
await poll();
const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://127.0.0.1').pathname;
  if (darkex && path === '/api/darkex-runner') {
    const reply = (code, body) => res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(body));
    if (req.headers.host !== localHost) return reply(403, { status: 'Local dashboard required' });
    if (req.method === 'GET') return reply(200, { instance, ...darkex.state() });
    if (req.method !== 'POST' || req.headers.origin !== localOrigin) return reply(403, { status: 'Use the local dashboard' });
    return reply(darkex.action(req.headers['x-darkex-action']) ? 202 : 409, darkex.state());
  }
  if (!darkex && path === '/api/lbank-runner') {
    const reply = (status, body) => res.writeHead(status, {
      'Content-Type': 'application/json', 'Cache-Control': 'no-store',
    }).end(JSON.stringify(body));
    if (req.headers.host !== localHost) return reply(403, { status: 'Open ' + localOrigin });
    if (req.method === 'GET') {
      // Reconcile a runner save even if its acknowledgement arrived after the request timed out.
      try { dailyEntrySchedule = await readEntrySchedule(dailySchedulePath); }
      catch { return reply(500, { status: 'Could not read the saved daily schedule.' }); }
      const experimentProfile = readProfile(join(runtimeDirectory, profileFile));
      return reply(200, { instance, canStart: runnerConfigured && !runner && !restartingProject,
      canRestartProject: runnerConfigured && !drainAction && !restartingProject && (!runner || runner.connected),
      canStop: Boolean(runnerReady && runner?.connected && !drainAction), status: runnerStatus,
      researchUpload: await readFile(join(runtimeDirectory, 'research-upload/status.json'), 'utf8').then(JSON.parse).catch(() => null),
      preset: kharaki2 ? 'Kharaki2' : kharaki ? 'Kharaki' : null,
      kharaki2: kharaki2 ? loopState : null,
      canSetHours: runnerConfigured && !kharaki,
      entrySchedule: kharaki ? { active:true, alwaysActive:true, nextAt:null } : entryScheduleStatus(Date.now(), entryOverride, dailyEntrySchedule),
      experimentProfile,
      canSetExperiment: !kharaki && runnerConfigured && !restartingProject && !savingEntryOverride && !drainAction && (!runner || (runnerReady && runner.connected)),
      canSetExperimentLive: !kharaki && Boolean(runnerReady && runner?.connected && !drainAction && !savingEntryOverride && !restartingProject),
      canResetHunterUsage: !kharaki && Boolean(experimentProfile.enabled && runnerReady && runner?.connected && !drainAction &&
        !savingEntryOverride && !restartingProject),
      canSetHunterLive: !kharaki && Boolean(runnerReady && runner?.connected && !drainAction && !savingEntryOverride &&
        experimentProfile.enabled),
      hunterState: await readFile(join(runtimeDirectory, profileStateFile), 'utf8').then(JSON.parse).catch(() => null),
      dailyEntrySchedule: dailyEntrySchedule ?? defaultDailySchedule(),
      customEntrySchedule: Boolean(dailyEntrySchedule),
      canChangeControls: Boolean(runnerReady && runner?.connected && !drainAction),
      entryPriceWeight: await readEntryPriceWeight(join(runtimeDirectory, entryPriceWeightFile)).catch(() => null),
      gapThreshold: await readJumpThreshold(join(runtimeDirectory, jumpThresholdFile)).catch(() => null),
      majorSettings: await readMajorEntryCycle(join(runtimeDirectory, majorEntryCycleFile)).catch(() => null) });
    }
    if (req.method !== 'POST') return reply(405, { status: 'Method not allowed' });
    const action = req.headers['x-lbank-action'];
    if (req.headers.origin !== localOrigin) {
      return reply(403, { status: 'Start from the local dashboard' });
    }
    if (kharaki && ['hours-active','hours-idle','hours-scheduled','hours-always','defer-major','set-major',
      'set-entry-schedule','set-experiment-profile','set-hunter-variation','reset-hunter-usage'].includes(action)) {
      return reply(409, {status:'This preset runs around the clock and manages its own entries.'});
    }
    if (!runnerConfigured) return reply(409, { status: runnerStatus });
    if (restartingProject) return reply(409, { status: runnerStatus });
    if (savingEntryOverride && ['start-live', 'restart-live', 'restart-project'].includes(action)) return reply(409, { status: 'Wait for the schedule change to finish.' });
    if (savingEntryPriceWeight && action === 'start-live') return reply(409, { status: 'Wait for the entry price change to finish.' });
    if (action === 'set-entry-price-weight') {
      const input = req.headers['x-lbank-entry-price-weight'];
      const weight = input?.trim() ? Number(input) : NaN;
      if (!validEntryPriceWeight(weight)) return reply(400, { status: 'Enter a whole Binance weight from 0 to 100%.' });
      if (savingEntryPriceWeight || (runner && (!runnerReady || !runner.connected || drainAction))) {
        return reply(409, { status: 'Wait until the runner is ready or stopped before changing entry price.' });
      }
      savingEntryPriceWeight = true;
      try {
        if (runner) {
          const error = await sendRunnerControl(runner, action, weight);
          if (error) return reply(409, { status: error });
        } else {
          await mkdir(runtimeDirectory, { recursive: true });
          await saveSchedule(join(runtimeDirectory, entryPriceWeightFile), weight);
        }
        return reply(200, { status: 'Entry price weight saved.' });
      } catch {
        return reply(500, { status: 'Could not save the entry price weight.' });
      } finally {
        savingEntryPriceWeight = false;
      }
    }
    if (action === 'reset-hunter-usage') {
      if (savingEntryOverride || !runnerReady || !runner?.connected || drainAction ||
          !readProfile(join(runtimeDirectory, profileFile)).enabled) {
        return reply(409, { status: 'Hunter can be reset while it is enabled and the runner is ready.' });
      }
      savingEntryOverride = true;
      try {
        const error = await sendRunnerControl(runner, action);
        if (error) return reply(409, { status: error });
        return reply(200, { status: 'Hunter usage reset. The current schedule was recalculated.' });
      } finally { savingEntryOverride = false; }
    }
    if (action === 'set-experiment-profile') {
      if (savingEntryOverride) return reply(409, { status: 'Another schedule change is pending.' });
      savingEntryOverride = true;
      try {
        let body = '';
        for await (const chunk of req) { body += chunk.toString(); if (body.length > 4096) return reply(413, { status: 'Profile is too large.' }); }
        let profile;
        try { profile = validateProfile(JSON.parse(body)); } catch (e) { return reply(400, { status: e.message }); }
        if (runner) {
          if (!runnerReady || !runner.connected || drainAction)
            return reply(409, { status: 'Wait until the runner is ready before changing modes.' });
          const error = await sendRunnerControl(runner, 'set-experiment-profile', null, null, profile);
          if (error) return reply(409, { status: error });
          return reply(200, { status: 'Trading mode and schedule applied live. Existing positions keep their exit plans.', experimentProfile: profile });
        }
        await mkdir(runtimeDirectory, { recursive: true });
        await saveSchedule(join(runtimeDirectory, profileFile), profile);
        return reply(200, { status: 'Saved for next start. No bot was started.', experimentProfile: profile });
      } catch { return reply(500, { status: 'Could not save the experiment profile.' }); }
      finally { savingEntryOverride = false; }
    }
    if (['set-entry-schedule', 'hours-active', 'hours-idle'].includes(action) && readProfile(join(runtimeDirectory, profileFile)).enabled) return reply(409, { status: 'Opportunity Hunter controls hours. Use Always active to bypass the schedule.' });
    if (action === 'set-entry-schedule') {
      if (savingEntryOverride) return reply(409, { status: 'Another schedule change is pending' });
      if (runner && (!runnerReady || !runner.connected || drainAction)) return reply(409, { status: 'Wait until the runner is ready or stopped before saving hours.' });
      savingEntryOverride = true;
      try {
        let body = '';
        for await (const chunk of req) {
          body += chunk.toString();
          if (body.length > 16384) return reply(413, { status: 'Schedule is too large.' });
        }
        let schedule;
        try { schedule = { ...validateDailySchedule(JSON.parse(body)), revision: randomUUID() }; }
        catch (error) { return reply(400, { status: error instanceof SyntaxError ? 'Invalid schedule JSON.' : error.message }); }
        if (runner) {
          const error = await sendRunnerControl(runner, action, null, schedule);
          if (error) return reply(409, { status: error });
        } else {
          await mkdir(runtimeDirectory, { recursive: true });
          await saveSchedule(dailySchedulePath, schedule);
        }
        dailyEntrySchedule = schedule;
        if (!entryOverride?.alwaysActive) entryOverride = null;
        return reply(200, { status: 'Daily schedule saved.', dailyEntrySchedule: schedule });
      } catch { return reply(500, { status: 'Could not save the daily schedule.' }); }
      finally { savingEntryOverride = false; }
    }
    if (['set-gap', 'defer-major', 'set-major'].includes(action)) {
      if (!runnerReady || !runner?.connected || drainAction) return reply(409, { status: runnerStatus });
      const threshold = Number(req.headers[action === 'set-major' ? 'x-lbank-major-count' : 'x-lbank-gap-bps']);
      if (action === 'set-gap' && !validJumpThreshold(threshold)) {
        return reply(400, { status: 'Enter a positive gap threshold in basis points' });
      }
      if (action === 'set-major' && !validMajorCount(threshold))
        return reply(400, { status: 'Enter a positive whole order count' });
      const error = await sendRunnerControl(runner, action, threshold || null);
      return error ? reply(409, { status: error }) : reply(200, { status: 'Applied' });
    }
    if (['hours-active', 'hours-idle', 'hours-scheduled', 'hours-always'].includes(action)) {
      if (savingEntryOverride) return reply(409, { status: 'Another schedule change is pending' });
      savingEntryOverride = true;
      try {
        const override = action === 'hours-always' ? { active: true, alwaysActive: true }
          : action === 'hours-scheduled' ? null : makeEntryOverride(action === 'hours-active', Date.now(), dailyEntrySchedule);
        await mkdir(runtimeDirectory, { recursive: true });
        await saveSchedule(overridePath, override);
        entryOverride = override;
        if (runner?.connected) runner.send({ type: 'entry-override', override }, () => {});
        return reply(200, { entrySchedule: entryScheduleStatus(Date.now(), entryOverride, dailyEntrySchedule) });
      } catch (error) {
        console.error('Dashboard schedule change:', error.code ?? error.name);
        return reply(500, { status: 'Could not save the schedule change' });
      } finally {
        savingEntryOverride = false;
      }
    }
    if (action === 'restart-project' && !runner) {
      res.once('finish', () => void restartProject(false));
      restartingProject = true;
      return reply(202, { status: 'Reloading dashboard…' });
    }
    if (!['start-live', 'stop-live', 'restart-live', 'restart-project'].includes(action)) {
      return reply(400, { status: 'Unknown runner action' });
    }
    if (action === 'start-live') {
      if (runner) return reply(409, { status: runnerStatus });
      startLbankRunner();
    } else {
      if ((!runnerReady && action !== 'restart-project') || !runner?.connected || drainAction) return reply(409, { status: runnerStatus });
      const child = runner;
      drainAction = action;
      runnerStatus = action !== 'stop-live' ? 'Restart queued. Finishing current runner work.' :
        'Stopping after active orders and positions are resolved.';
      child.send(action === 'stop-live' ? 'drain' : 'drain-for-restart', error => {
        if (!error || runner !== child) return;
        drainAction = null;
        runnerStatus = 'Could not send stop request';
      });
    }
    return reply(202, { status: runnerStatus });
  }
  if (req.method !== 'GET') { res.writeHead(405).end(); return; }
  if(path.startsWith('/api/price-window/')) {
    const id=path.slice('/api/price-window/'.length);
    if(!priceWindowIdPattern.test(id)){res.writeHead(400).end();return;}
    try {
      const body = await loadPriceWindow(id);
      if (body !== null) { res.writeHead(200, {'Content-Type':'application/json','Cache-Control':'no-store'}).end(body); return; }
    } catch { res.writeHead(500).end(); return; }
    res.writeHead(404).end();return;
  }
  const positionId = positionTimelinePath.exec(path)?.[1];
  const timeline = positionId ? timelines.get(positionId) : null;
  const asset = timeline ? { body: JSON.stringify(timeline), type: 'application/json' } :
    path === '/api/snapshot' ? { body: snapshot, type: 'application/json' } : ASSETS.get(path);
  if (!asset) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'Content-Type': asset.type + '; charset=utf-8', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff' }).end(asset.body);
});
server.listen(port, '127.0.0.1', () => {
  console.log('Execution dashboard http://127.0.0.1:' + port + '/');
  const previous = process.argv.find(arg => arg.startsWith('--previous-pid='))?.split('=')[1];
  if (previous) {
    const statePath = resolve('runtime/setup-dashboard.json');
    void readFile(statePath, 'utf8').then(JSON.parse).then(state => {
      if (String(state.pid) === previous && state.port === port) return saveSchedule(statePath, { ...state, pid: process.pid });
    }).catch(() => {});
  }
  if (previous && process.connected) process.send('dashboard-listening', () => {
    if (process.connected) process.disconnect();
  });
  if (runnerConfigured && process.argv.includes('--resume-live')) startLbankRunner();
});
