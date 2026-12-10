import { createServer } from 'node:http';
import { open, readFile, unlink, writeFile } from 'node:fs/promises';

const [statusPath = 'paper-current.status.json', scanPath = 'discovery.json', rawPort = '18790',
  livePath = 'live-current.status.json'] = process.argv.slice(2);
const port = Number(rawPort);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Invalid dashboard port');
const origin = 'http://127.0.0.1:' + port;
const page = await readFile(new URL('./dashboard.html', import.meta.url));
const client = await readFile(new URL('./dashboard-ui.js', import.meta.url));

async function snapshot(path, optional = false) {
  let file;
  try { file = await open(path, 'r'); }
  catch (error) { if (optional && error.code === 'ENOENT') return null; throw error; }
  try {
    if ((await file.stat()).size > 2 * 1024 * 1024) throw Error('Snapshot exceeds display limit');
    return JSON.parse(await file.readFile('utf8'));
  } finally { await file.close(); }
}

function send(response, status, data, contentType = 'application/json; charset=utf-8') {
  response.writeHead(status, { 'Content-Type': contentType, 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'" });
  response.end(Buffer.isBuffer(data) ? data : JSON.stringify(data));
}

createServer(async (request, response) => {
  if (request.headers.host !== '127.0.0.1:' + port) return send(response, 403, { error: 'Loopback dashboard only' });
  if (request.method === 'GET' && request.url === '/') return send(response, 200, page, 'text/html; charset=utf-8');
  if (request.method === 'GET' && request.url === '/ui.js') return send(response, 200, client, 'text/javascript; charset=utf-8');
  try {
    if (request.method === 'GET' && request.url === '/state') {
      const [status, scan, live] = await Promise.all([snapshot(statusPath, true),
        snapshot(scanPath, true), livePath === '-' ? null : snapshot(livePath, true)]);
      return send(response, 200, { status, live, discovery: scan?.universe ? {
        validatedAt: scan.universe.validatedAt, count: scan.universe.discovery.length,
      } : null, adaptive: scan?.adaptive ?? null });
    }
    if (request.method === 'POST' && ['/pause', '/resume'].includes(request.url)) {
      if (request.headers.origin !== origin || request.headers['x-monitor-action'] !== 'paper-control') {
        return send(response, 403, { error: 'Dashboard control requires a same-origin request' });
      }
      const marker = statusPath + '.pause';
      if (request.url === '/pause') await writeFile(marker, 'Paper signal gate paused\n');
      else { try { await unlink(marker); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
      return send(response, 200, { paused: request.url === '/pause' });
    }
    return send(response, 404, { error: 'Not found' });
  } catch {
    return send(response, 503, { error: 'Snapshot or control unavailable' });
  }
}).listen(port, '127.0.0.1', () => console.log('Local dashboard ' + origin));
