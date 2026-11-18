import { createServer } from 'node:http';
import { open, readdir, readFile, stat } from 'node:fs/promises';
import { bitunixModel } from '../bitunix/dashboard-model.mjs';

const venue = 'Bitunix';
const assetRoot = new URL('./', import.meta.url);
const root = new URL('../bitunix/', import.meta.url);
const port = Number(process.argv[2] ?? 18793);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('invalid dashboard port');
const MAX_BYTES = 256 * 1024;
const MAX_ROWS = 3000;
const ASSETS = new Map(await Promise.all([
  ['/', 'dashboard.html', 'text/html'],
  ['/style.css', 'dashboard.css', 'text/css'],
  ['/app.js', 'dashboard.js', 'text/javascript'],
].map(async ([path, file, type]) => {
  let body = await readFile(new URL(file, assetRoot), 'utf8');
  if (path === '/') body = body.replaceAll('BTCC', 'Bitunix')
    .replace('<html lang="en">', '<html lang="en" data-venue="Bitunix">')
    .replace('Signal → fetch', 'Signal → dispatch');
  return [path, { body, type }];
})));

const cache = new Map();
let snapshot = JSON.stringify({ sessions: [], signals: [], attempts: [], updatedAt: null });
async function refresh() {
  const pattern = /^bitunix-(?:live|monitor)-\d{4}(?:-[\dTZ.]+)+\.jsonl$/;
  const names = (await readdir(root)).filter(name => pattern.test(name))
    .sort((a, b) => a.split('-').slice(2).join('-').localeCompare(b.split('-').slice(2).join('-'))).slice(-32);
  let changed = false;
  for (const key of cache.keys()) {
    if (!names.includes(key)) { cache.delete(key); changed = true; }
  }
  for (const name of names) {
    const url = new URL(name, root);
    const info = await stat(url);
    const prev = cache.get(name);
    if (prev?.size === info.size && prev?.mtime === info.mtimeMs) continue;
    changed = true;
    const end = info.size;
    const canAppend = prev && prev.size < end && end - prev.offset <= MAX_BYTES;
    const start = canAppend ? prev.offset : Math.max(0, end - MAX_BYTES);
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
    cache.set(name, { rows: startup && !tail.includes(startup) ? [startup, ...tail] : tail, startup,
      offset: start + Math.max(0, lastLine + 1),
      size: end, mtime: info.mtimeMs });
  }
  if (changed) {
    snapshot = JSON.stringify({ ...bitunixModel(names.filter(name => cache.has(name)).map(name => [name, cache.get(name)])),
      updatedAt: Date.now() });
  }
}

async function poll() {
  try { await refresh(); } catch (error) { console.error('Dashboard journal read:', error.code ?? error.name); }
  setTimeout(poll, 3000).unref();
}
await poll();
createServer((req, res) => {
  if (req.method !== 'GET') { res.writeHead(405).end(); return; }
  const path = new URL(req.url, 'http://127.0.0.1').pathname;
  const asset = path === '/api/snapshot' ? { body: snapshot, type: 'application/json' } : ASSETS.get(path);
  if (!asset) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'Content-Type': asset.type + '; charset=utf-8', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff' }).end(asset.body);
}).listen(port, '127.0.0.1', () => console.log(venue + ' dashboard http://127.0.0.1:' + port + '/'));
