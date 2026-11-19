import { createServer } from 'node:http';
import { open, readdir, readFile, stat } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { journalModel } from './journal-model.mjs';
import { createPositionTimelines, positionTimelinePath } from '../bitunix/position-timeline.mjs';

const assetRoot = new URL('./', import.meta.url);
const roots = process.env.DASHBOARD_JOURNAL_DIR
  ? [pathToFileURL(resolve(process.env.DASHBOARD_JOURNAL_DIR) + sep)]
  : [new URL('../bitunix/', import.meta.url), pathToFileURL(resolve('journals') + sep)];
const port = Number(process.argv[2] ?? 18793);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('invalid dashboard port');
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_ROWS = 3000;
const SCHEDULE_WINDOW_MS = 2 * 60 * 60 * 1000;
const ASSETS = new Map(await Promise.all([
  ['/', 'dashboard.html', 'text/html'],
  ['/style.css', 'dashboard.css', 'text/css'],
  ['/app.js', 'dashboard.js', 'text/javascript'],
  ['/position-timeline.js', 'position-timeline.js', 'text/javascript'],
  ['/position-stats.js', 'position-stats.js', 'text/javascript'],
].map(async ([path, file, type]) => {
  const body = await readFile(new URL(file, assetRoot), 'utf8');
  return [path, { body, type }];
})));

const cache = new Map();
const timelines = createPositionTimelines({
  directory: new URL('./position-timelines/', roots.at(-1)),
  async openClient() {
    const { open: connect } = await import('../bitunix/bitunix-lib.mjs');
    return connect();
  },
});
let snapshot = JSON.stringify({ sessions: [], signals: [], attempts: [], updatedAt: null });
let publishedSchedule = null;

async function loadSchedule(root) {
  try {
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
  const schedules = await Promise.all(roots.map(loadSchedule));
  const schedule = schedules.filter(Boolean).sort((a,b) => b.windowStart - a.windowStart)[0] ?? null;
  const groups = await Promise.all(roots.map(async (root, index) => {
    let names;
    try { names = await readdir(root); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    return Promise.all(names.filter(name => (index === 0 && roots.length > 1
      ? /^bitunix-(?:live|monitor)-.*\.jsonl$/.test(name) : /^(?:live-multi-orders-|bitunix-(?:live|monitor)-)[\w.-]+\.jsonl$/.test(name)
    )).map(async name => {
      const url = new URL(name, root);
      return { name, id: index + '/' + name, url, info: await stat(url) };
    }));
  }));
  const files = groups.flat().filter(file => file.info.isFile())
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
    const start = canAppend ? prev.offset : 0;
    const buffer = Buffer.alloc(end - start);
    const handle = await open(url, 'r');
    let bytesRead;
    try { ({ bytesRead } = await handle.read(buffer, 0, buffer.length, start)); }
    finally { await handle.close(); }
    const lastLine = buffer.lastIndexOf(10, bytesRead - 1);
    const firstLine = !canAppend && start > 0 ? buffer.indexOf(10) + 1 : 0;
    const rows = canAppend ? prev.rows : [];
    for (const line of buffer.subarray(firstLine, Math.max(firstLine, lastLine + 1)).toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      try { rows.push(JSON.parse(line)); } catch { /* A malformed log row is skipped. */ }
    }
    const startup = prev?.startup ?? rows.find(row => row.event === 'startup');
    const tail = rows.slice(-MAX_ROWS);
    cache.set(id, { rows: startup && !tail.includes(startup) ? [startup, ...tail] : tail, startup,
      offset: start + Math.max(0, lastLine + 1),
      size: end, mtime: info.mtimeMs });
  }
  if (changed) {
    const data = journalModel(files.map(file => [file.id, cache.get(file.id)]));
    timelines.update(data.attempts.filter(row => row.venue?.toLowerCase() === 'bitunix'), cache);
    snapshot = JSON.stringify({ ...data, schedule, updatedAt: Date.now() });
    publishedSchedule = scheduleKey;
  }
}

async function poll() {
  try { await refresh(); } catch (error) { console.error('Dashboard journal read:', error.code ?? error.name); }
  void timelines.poll();
  setTimeout(poll, 3000).unref();
}
await poll();
createServer(async (req, res) => {
  if (req.method !== 'GET') { res.writeHead(405).end(); return; }
  const path = new URL(req.url, 'http://127.0.0.1').pathname;
  if(path.startsWith('/api/price-window/')) {
    const id=path.slice('/api/price-window/'.length);
    if(!/^[a-f0-9-]{36}(?:-try-[23])?$/i.test(id)){res.writeHead(400).end();return;}
    for(const root of roots){try{const body=await readFile(new URL('price-windows/'+id+'.json',root),'utf8');res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'}).end(body);return;}catch(e){if(e.code!=='ENOENT'){res.writeHead(500).end();return;}}}
    res.writeHead(404).end();return;
  }
  const positionId = positionTimelinePath.exec(path)?.[1];
  const timeline = positionId ? timelines.get(positionId) : null;
  const asset = timeline ? { body: JSON.stringify(timeline), type: 'application/json' } :
    path === '/api/snapshot' ? { body: snapshot, type: 'application/json' } : ASSETS.get(path);
  if (!asset) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'Content-Type': asset.type + '; charset=utf-8', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff' }).end(asset.body);
}).listen(port, '127.0.0.1', () => console.log('Execution dashboard http://127.0.0.1:' + port + '/'));
