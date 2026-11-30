import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { currentAccountDay, journalModel, tokyoDayStart } from './journal-model.mjs';
import { createPositionTimelines, positionTimelinePath } from '../bitunix/position-timeline.mjs';
import { majorEntryCycleFile, readMajorEntryCycle, validMajorSettings } from '../live/major-entry-cycle.mjs';
import { entryOverrideFile, entryScheduleFile, entryScheduleStatus, makeEntryOverride, readEntryOverride, readEntrySchedule } from '../live/entry-hours.mjs';
import { defaultDailySchedule, validateDailySchedule } from '../live/daily-entry-schedule.mjs';
import { saveSchedule } from '../live/random-schedule.mjs';
import { jumpThresholdFile, readJumpThreshold, validJumpThreshold } from '../live/confirmed-jump-signals.mjs';
import { accountSwitchFile, openAccountSwitch } from '../live/account-switch.mjs';
import { accountCountdown } from '../live/account-run-limit.mjs';
import { runAccountSwitchHelper } from '../live/account-switch-worker.mjs';
import { randomEntryHoursFile, readRandomEntryHours, prepareRandomEntryHours,
  saveRandomEntryHours, randomEntryHoursStatus } from '../live/random-entry-hours.mjs';
import { createPaperController } from './paper-controller.mjs';

const assetRoot = new URL('./', import.meta.url);
const roots = process.env.DASHBOARD_JOURNAL_DIR
  ? [pathToFileURL(resolve(process.env.DASHBOARD_JOURNAL_DIR) + sep)]
  : [new URL('../bitunix/', import.meta.url), pathToFileURL(resolve('journals') + sep),
      pathToFileURL(resolve(process.env.LBANK_RUNTIME_DIR ?? 'journals/lbank-cycle') + sep)];
const port = Number(process.argv[2] ?? 8793);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('invalid dashboard port');
const localHost = '127.0.0.1:' + port;
const localOrigin = 'http://' + localHost;
const runtimeDirectory = resolve(process.env.LBANK_RUNTIME_DIR ?? 'journals/lbank-cycle');
const overridePath = join(runtimeDirectory, entryOverrideFile);
let entryOverride = await readEntryOverride(overridePath);
const dailySchedulePath = join(runtimeDirectory, entryScheduleFile);
let dailyEntrySchedule = await readEntrySchedule(dailySchedulePath);
const randomHoursPath = join(runtimeDirectory, randomEntryHoursFile);
let randomEntryHours = await readRandomEntryHours(randomHoursPath);
let savingEntryOverride = false;
const runnerConfigured = process.env.DASHBOARD_ALLOW_LBANK_START === '1' &&
  Boolean(process.env.LBANK_WEB_SIGNING_KEY_B64);
let runner = null;
let runnerStatus = runnerConfigured ? 'Ready to start' : 'Live launch is disabled';
let drainAction = null;
let runnerReady = false;

function sendRunnerControl(child, action, threshold, leverage, schedule) {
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
    child.send({ type: 'lbank-controls', id, action, threshold, leverage, schedule }, error => {
      if (error) finish('Could not reach the runner');
    });
  });
}

function startLbankRunner() {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../../scripts/run-lbank-cycle.mjs', assetRoot))], {
    cwd: fileURLToPath(new URL('../../', assetRoot)),
    env: { ...process.env, LBANK_ENABLE_LIVE: '1',
      LBANK_EXPECTED_ACCOUNT_KEY: accountSwitch.expectedAccountKey() ?? '' },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    windowsHide: true,
  });
  runner = child;
  runnerReady = false;
  runnerStatus = 'Live runner starting';
  child.on('message', message => {
    if (message?.type === 'account-limit-flat' && ['account_hour_elapsed','target_reached'].includes(message.reason)) {
      const note = message.reason === 'target_reached' ? 'Futures balance target reached.' : 'The session time limit has been reached.';
      if (process.platform === 'win32') {
        const popup = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
          "(New-Object -ComObject WScript.Shell).Popup('" + note +
          " Trading stopped. LBank confirmed zero positions and zero open orders.', 120, 'LBank trading bot', 64) | Out-Null"],
          { windowsHide: true, detached: true, stdio: 'ignore' });
        popup.on('error', error => console.error('Could not display stop notification', error.message));
        popup.unref();
      }
    }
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
    runnerReady = false;
    drainAction = null;
    if (action === 'restart-live' && code === 0 && accountSwitch.allowsStart()) {
      startLbankRunner();
      return;
    }
    runnerStatus = code === 0 ? 'Live runner stopped' :
      'Live runner exited (code ' + (code ?? 'unknown') + ')';
  });
}

async function drainForAccountSwitch() {
  if (!runner) return;
  const child = runner;
  if (!child.connected) throw Error('old_runner_did_not_stop_cleanly');
  drainAction = 'switch-account';
  runnerStatus = 'Stopping before switching accounts. Waiting for a flat account.';
  await new Promise((resolve, reject) => {
    const onExit = code => code === 0 ? resolve() : reject(Error('old_runner_did_not_stop_cleanly'));
    child.once('exit', onExit);
    child.send('drain', error => {
      if (error) { child.off('exit', onExit); reject(Error('old_runner_did_not_stop_cleanly')); }
    });
  });
}
const accountSwitch = await openAccountSwitch({ path: join(runtimeDirectory, accountSwitchFile),
  drainRunner: drainForAccountSwitch,
  runHelper: async (mode, options) => {
    const result = await runAccountSwitchHelper(mode, { ...options, runtimeDirectory });
    if (mode === 'confirm') {
      // A newly confirmed account gets its requested initial three active
      // hours at the next actual Start, not while the login window is open.
      randomEntryHours = prepareRandomEntryHours(await readRandomEntryHours(randomHoursPath), Date.now(),
        { enabled: true, boost: true, activate: false });
      await saveRandomEntryHours(randomHoursPath, randomEntryHours);
      await saveSchedule(overridePath, null); entryOverride = null;
    }
    return result;
  } });
const paperComparison = await createPaperController({ directory: join(runtimeDirectory, 'paper-comparison') });
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_INITIAL_BYTES = 16 * 1024 * 1024;
const MAX_ROWS = 3000;
const SCHEDULE_WINDOW_MS = 2 * 60 * 60 * 1000;
const ASSETS = new Map(await Promise.all([
  ['/', 'dashboard.html', 'text/html'],
  ['/style.css', 'dashboard.css', 'text/css'],
  ['/app.js', 'dashboard.js', 'text/javascript'],
  ['/workspace-controls.js', 'workspace-controls.js', 'text/javascript'],
  ['/daily-entry-schedule.js', '../live/daily-entry-schedule.mjs', 'text/javascript'],
  ['/position-timeline.js', 'position-timeline.js', 'text/javascript'],
  ['/position-stats.js', 'position-stats.js', 'text/javascript'],
].map(async ([path, file, type]) => {
  const body = await readFile(new URL(file, assetRoot), 'utf8');
  return [path, { body, type }];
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
let journalData = { sessions: [], signals: [], attempts: [], updatedAt: null };
let todayView = null;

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

// Stream today's files from their first complete event, so rotation and the archive tail limit cannot discard today's fills.
async function readDayJournal(url, end, previous) {
  const rows = previous ? previous.rows.slice() : [];
  const accountKeys = new Set(previous?.accountKeys);
  let offset = previous?.offset ?? 0;
  let remainder = Buffer.alloc(0);
  if (offset < end) {
    for await (const chunk of createReadStream(url, { start: offset, end: end - 1 })) {
      const buffer = remainder.length ? Buffer.concat([remainder, chunk]) : chunk;
      let start = 0;
      for (let newline; (newline = buffer.indexOf(10, start)) >= 0; start = newline + 1) {
        let row;
        try { row = JSON.parse(buffer.toString('utf8', start, newline)); } catch { continue; }
        if (typeof row?.event !== 'string') continue;
        if (/^[a-f0-9]{64}$/.test(row.accountKey ?? '')) accountKeys.add(row.accountKey);
        if (row.event === 'feed_health' || row.event === 'venue_response_diagnostic') {
          rows.push({ event: row.event, at: row.at, entryGate: row.entryGate, venuePermission: row.venuePermission });
        } else rows.push(row);
      }
      offset += start;
      remainder = buffer.subarray(start);
    }
  }
  return { rows, accountKeys, offset };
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
      ? /^bitunix-(?:live|monitor)-.*\.jsonl$/.test(name) : /^(?:live-multi-orders-|bitunix-(?:live|monitor)-)[\w.-]+\.jsonl$/.test(name)
    )).map(async name => {
      const url = new URL(name, root);
      try { return { name, id: index + '/' + name, url, info: await stat(url) }; }
      catch (error) {
        if (error.code !== 'ENOENT') console.error('Dashboard journal stat:', error.code ?? error.name);
        return null;
      }
    }));
  }));
  const sorted = groups.flat().filter(file => file?.info.isFile()).sort((a, b) => a.info.mtimeMs - b.info.mtimeMs);
  const dayStart = tokyoDayStart(Date.now());
  const fullDay = file => file.name.startsWith('live-multi-orders-') && file.info.mtimeMs >= dayStart;
  const files = sorted.filter((file, index) => index >= sorted.length - 32 || fullDay(file));
  const ids = new Set(files.map(file => file.id));
  const scheduleKey = JSON.stringify(schedule);
  let changed = scheduleKey !== publishedSchedule;
  for (const key of cache.keys()) {
    if (!ids.has(key)) { cache.delete(key); changed = true; }
  }
  for (const file of files) {
    const { id, url, info } = file;
    const prev = cache.get(id);
    if (prev?.size === info.size && prev?.mtime === info.mtimeMs) continue;
    changed = true;
    const end = info.size;
    if (fullDay(file)) {
      try {
        const previous = prev?.full && prev.size < end ? prev : null;
        const entry = await readDayJournal(url, end, previous);
        cache.set(id, { ...entry, size: end, mtime: info.mtimeMs, full: true });
      } catch (error) {
        console.error('Dashboard day journal:', id, error.code ?? error.name);
      }
      continue;
    }
    const canAppend = prev && prev.size < end && end - prev.offset <= MAX_BYTES;
    const start = canAppend ? prev.offset : Math.max(0, end - MAX_INITIAL_BYTES);
    const buffer = Buffer.alloc(end - start);
    let bytesRead, startup = canAppend ? prev.startup : null;
    const isAnchor = event => event === 'startup' || event === 'account_safety_started';
    try {
      const handle = await open(url, 'r');
      try {
        ({ bytesRead } = await handle.read(buffer, 0, buffer.length, start));
        if (!startup && start > 0) {
          const head = Buffer.alloc(128 * 1024);
          const { bytesRead: count } = await handle.read(head, 0, head.length, 0);
          for (const line of head.subarray(0, count).toString('utf8').split('\n')) {
            if (!line.includes('"startup"') && !line.includes('"account_safety_started"')) continue;
            try {
              const event = JSON.parse(line);
              if (isAnchor(event.event)) { startup = event; break; }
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
    startup ??= rows.find(row => isAnchor(row.event));
    const accountKeys = new Set(canAppend ? prev.accountKeys : []);
    for (const row of rows) if (/^[a-f0-9]{64}$/.test(row.accountKey ?? '')) accountKeys.add(row.accountKey);
    if (startup?.accountKey) accountKeys.add(startup.accountKey);
    const tail = rows.slice(-MAX_ROWS);
    cache.set(id, { rows: startup && !tail.includes(startup) ? [startup, ...tail] : tail, startup, accountKeys,
      offset: start + Math.max(0, lastLine + 1),
      size: end, mtime: info.mtimeMs });
  }
  if (changed) {
    const data = journalModel(files.filter(file => cache.has(file.id)).map(file => [file.id, cache.get(file.id)]), Infinity);
    journalData = { ...data, schedule, updatedAt: Date.now() };
    todayView = null;
    snapshot = JSON.stringify({ ...journalData, signals: data.signals.slice(0, 3000), attempts: data.attempts.slice(0, 3000) });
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
createServer(async (req, res) => {
  const path = new URL(req.url, 'http://127.0.0.1').pathname;
  if (path === '/api/snapshot/today' || (path === '/api/snapshot' &&
      (runnerConfigured || accountSwitch.snapshot().phase !== 'idle'))) {
    const now = Date.now(), accountKey = accountSwitch.expectedAccountKey();
    if (!todayView || todayView.dayStart !== tokyoDayStart(now) || todayView.accountKey !== accountKey) {
      const data = currentAccountDay(journalData, accountKey, now);
      todayView = { dayStart: data.dayStart, accountKey, body: JSON.stringify({ ...data,
        schedule: accountKey ? journalData.schedule : null, updatedAt: journalData.updatedAt }) };
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(todayView.body);
    return;
  }
  if (path === '/api/paper-comparison' || path === '/api/paper-comparison/report') {
    const reply = (status, body, headers = {}) => res.writeHead(status, {
      'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers,
    }).end(JSON.stringify(body));
    if (req.headers.host !== localHost) return reply(403, { message: 'Open ' + localOrigin });
    if (req.method === 'GET') {
      if (path.endsWith('/report')) {
        const report = await paperComparison.report();
        return report ? reply(200, report, { 'Content-Disposition': 'attachment; filename="paper-comparison-report.json"' }) : reply(404, { message: 'No completed paper report yet.' });
      }
      return reply(200, await paperComparison.snapshot());
    }
    if (req.method !== 'POST' || path.endsWith('/report')) return reply(405, { message: 'Method not allowed' });
    if (req.headers.origin !== localOrigin) return reply(403, { message: 'Use the local dashboard.' });
    let text = '';
    for await (const chunk of req) {
      text += chunk.toString();
      if (text.length > 4096) return reply(413, { message: 'Request is too large.' });
    }
    let body;
    try { body = JSON.parse(text); } catch { return reply(400, { message: 'Invalid JSON.' }); }
    if (!body || typeof body !== 'object' || !['start', 'stop', 'loss-experiment'].includes(body.action) ||
        req.headers['x-lbank-action'] !== 'paper-' + body.action) return reply(400, { message: 'Unknown paper action.' });
    try {
      if (body.action === 'start') {
        const jumpThresholdBps = await readJumpThreshold(join(runtimeDirectory, jumpThresholdFile));
        const major = await readMajorEntryCycle(join(runtimeDirectory, majorEntryCycleFile));
        return reply(202, await paperComparison.start(body, { jumpThresholdBps, ordersPerMajor: major?.ordersPerMajor ?? 10 }));
      }
      if (body.action === 'stop') return reply(202, paperComparison.stop());
      return reply(202, await paperComparison.experiment(body));
    } catch (error) { return reply(409, { message: String(error?.message ?? 'Paper request failed').slice(0, 180) }); }
  }
  if (path === '/api/lbank-runner') {
    const reply = (status, body) => res.writeHead(status, {
      'Content-Type': 'application/json', 'Cache-Control': 'no-store',
    }).end(JSON.stringify(body));
    if (req.headers.host !== localHost) return reply(403, { status: 'Open ' + localOrigin });
    if (req.method === 'GET') {
      // Reconcile a runner save even if its acknowledgement arrived after the request timed out.
      try { dailyEntrySchedule = await readEntrySchedule(dailySchedulePath);
        randomEntryHours = await readRandomEntryHours(randomHoursPath); }
      catch { return reply(500, { status: 'Could not read the saved daily schedule.' }); }
      let countdown;
      try { countdown = await accountCountdown(runtimeDirectory, accountSwitch.expectedAccountKey()); }
      catch { return reply(503, { status: 'Could not read the account session limit.' }); }
      return reply(200, { countdown, canStart: runnerConfigured && !runner && accountSwitch.allowsStart() && !countdown?.reason,
      canStop: Boolean(runnerReady && runner?.connected && !drainAction), status: runnerStatus,
      canSetHours: runnerConfigured, entrySchedule: entryScheduleStatus(Date.now(), entryOverride, dailyEntrySchedule, randomEntryHours),
      randomEntryHours: randomEntryHoursStatus(Date.now(), randomEntryHours), accountSwitch: accountSwitch.snapshot(),
      dailyEntrySchedule: dailyEntrySchedule ?? defaultDailySchedule(),
      customEntrySchedule: Boolean(dailyEntrySchedule),
      canChangeControls: Boolean(runnerReady && runner?.connected && !drainAction),
      gapThreshold: await readJumpThreshold(join(runtimeDirectory, jumpThresholdFile)).catch(() => null),
      majorSettings: await readMajorEntryCycle(join(runtimeDirectory, majorEntryCycleFile)).catch(() => null) });
    }
    if (req.method !== 'POST') return reply(405, { status: 'Method not allowed' });
    const action = req.headers['x-lbank-action'];
    if (req.headers.origin !== localOrigin) {
      return reply(403, { status: 'Start from the local dashboard' });
    }
    if (!runnerConfigured) return reply(409, { status: runnerStatus });
    if (['switch-account', 'confirm-account-login'].includes(action)) {
      try {
        const state = action === 'switch-account' ? await accountSwitch.begin() : await accountSwitch.confirm();
        return reply(202, { status: state.status, accountSwitch: state });
      } catch { return reply(409, { status: 'Account switch is busy or needs review.', accountSwitch: accountSwitch.snapshot() }); }
    }
    if (['start-live', 'restart-live'].includes(action) && !accountSwitch.allowsStart()) {
      return reply(409, { status: accountSwitch.snapshot().status, accountSwitch: accountSwitch.snapshot() });
    }
    if (savingEntryOverride && ['start-live', 'restart-live'].includes(action)) return reply(409, { status: 'Wait for the schedule change to finish.' });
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
          const error = await sendRunnerControl(runner, action, null, null, schedule);
          if (error) return reply(409, { status: error });
        } else {
          await mkdir(runtimeDirectory, { recursive: true });
          await saveSchedule(dailySchedulePath, schedule);
          randomEntryHours = prepareRandomEntryHours(await readRandomEntryHours(randomHoursPath), Date.now(), { enabled: false });
          await saveRandomEntryHours(randomHoursPath, randomEntryHours);
          await saveSchedule(overridePath, null);
        }
        dailyEntrySchedule = schedule;
        entryOverride = null;
        return reply(200, { status: 'Daily schedule saved. Following schedule.', dailyEntrySchedule: schedule });
      } catch { return reply(500, { status: 'Could not save the daily schedule.' }); }
      finally { savingEntryOverride = false; }
    }
    if (['random-hours-enable', 'random-hours-boost', 'random-hours-disable'].includes(action)) {
      if (savingEntryOverride) return reply(409, { status: 'Another schedule change is pending' });
      if (runner && (!runnerReady || !runner.connected || drainAction)) return reply(409, { status: 'Wait until the runner is ready or stopped.' });
      savingEntryOverride = true;
      try {
        if (runner) {
          const error = await sendRunnerControl(runner, action);
          if (error) return reply(409, { status: error });
          randomEntryHours = await readRandomEntryHours(randomHoursPath);
        } else {
          randomEntryHours = prepareRandomEntryHours(await readRandomEntryHours(randomHoursPath), Date.now(),
            { enabled: action !== 'random-hours-disable', activate: false, boost: action === 'random-hours-boost' });
          await saveRandomEntryHours(randomHoursPath, randomEntryHours);
          await saveSchedule(overridePath, null);
        }
        entryOverride = null;
        return reply(200, { status: 'Entry hours saved.', randomEntryHours: randomEntryHoursStatus(Date.now(), randomEntryHours),
          entrySchedule: entryScheduleStatus(Date.now(), null, dailyEntrySchedule, randomEntryHours) });
      } catch { return reply(500, { status: 'Could not save randomized entry hours.' }); }
      finally { savingEntryOverride = false; }
    }
    if (['set-gap', 'defer-major', 'set-major'].includes(action)) {
      if (!runnerReady || !runner?.connected || drainAction) return reply(409, { status: runnerStatus });
      const threshold = Number(req.headers[action === 'set-major' ? 'x-lbank-major-count' : 'x-lbank-gap-bps']);
      const leverage = Number(req.headers['x-lbank-major-leverage']);
      if (action === 'set-gap' && !validJumpThreshold(threshold)) {
        return reply(400, { status: 'Enter a positive gap threshold in basis points' });
      }
      if (action === 'set-major' && !validMajorSettings(threshold, leverage))
        return reply(400, { status: 'Enter a positive whole order count and leverage from 10× to 50×' });
      const error = await sendRunnerControl(runner, action, threshold || null, leverage || null);
      return error ? reply(409, { status: error }) : reply(200, { status: 'Applied' });
    }
    if (['hours-active', 'hours-idle', 'hours-scheduled'].includes(action)) {
      if (savingEntryOverride) return reply(409, { status: 'Another schedule change is pending' });
      savingEntryOverride = true;
      try {
        const override = action === 'hours-scheduled' ? null : makeEntryOverride(action === 'hours-active', Date.now(), dailyEntrySchedule, randomEntryHours);
        await mkdir(runtimeDirectory, { recursive: true });
        await saveSchedule(overridePath, override);
        entryOverride = override;
        if (runner?.connected) runner.send({ type: 'entry-override', override }, () => {});
        return reply(200, { entrySchedule: entryScheduleStatus(Date.now(), entryOverride, dailyEntrySchedule, randomEntryHours) });
      } catch (error) {
        console.error('Dashboard schedule change:', error.code ?? error.name);
        return reply(500, { status: 'Could not save the schedule change' });
      } finally {
        savingEntryOverride = false;
      }
    }
    if (!['start-live', 'stop-live', 'restart-live'].includes(action)) {
      return reply(400, { status: 'Unknown runner action' });
    }
    if (action === 'start-live') {
      if (runner) return reply(409, { status: runnerStatus });
      startLbankRunner();
    } else {
      if (!runnerReady || !runner?.connected || drainAction) return reply(409, { status: runnerStatus });
      const child = runner;
      drainAction = action;
      runnerStatus = action === 'restart-live' ? 'Restart queued. Waiting for a flat account.' :
        'Stopping after active orders and positions are resolved.';
      child.send('drain', error => {
        if (!error || runner !== child) return;
        drainAction = null;
        runnerStatus = 'Could not send stop request';
      });
    }
    return reply(202, { status: runnerStatus });
  }
  if (req.method !== 'GET') { res.writeHead(405).end(); return; }
  if (path === '/style.css') {
    try {
      const body = await readFile(new URL('dashboard.css', assetRoot), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }).end(body);
    } catch { res.writeHead(500).end(); }
    return;
  }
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
    (path === '/api/snapshot' || path === '/api/snapshot/history') ? { body: snapshot, type: 'application/json' } : ASSETS.get(path);
  if (!asset) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'Content-Type': asset.type + '; charset=utf-8', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff' }).end(asset.body);
}).listen(port, '127.0.0.1', () => console.log('Execution dashboard http://127.0.0.1:' + port + '/'));
