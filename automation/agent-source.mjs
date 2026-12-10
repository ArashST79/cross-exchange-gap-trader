// Bot-side agent, shipped to every VPS. Small HTTP server on loopback:18950 that
// the controller reaches through the remote transport. Owns: starting the runner,
// draining it, reading its exit summary, and login detection.
//
// The runner's drain contract: src/run-lbank-cycle.mjs sets operatorDrain on the
// IPC message 'drain' (line 36), then its main loop verifies flat + zero open
// orders via broker.account() before exiting with a summary JSON. The dashboard
// uses the same channel (startLbankRunner spawns with stdio ipc). The agent
// replicates that spawn shape exactly.
//
// Endpoints (loopback only, bearer FLEET_AGENT_TOKEN):
//   POST /start-runner   spawn runner with IPC channel, report pid
//   POST /halt-drain     send 'drain' over IPC; runner closes and verifies flat
//   GET  /status         {runnerAlive, lastExit, summary}
//   GET  /login-state     LBank token present in the signed-in Chrome profile?
//
// Repo conventions: no dependencies, JSON output only.

import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));
// The scheduled task runs without the .env in its SYSTEM environment; load it
// here so FLEET_AGENT_TOKEN, BOT_EMAIL, CDP_PORT etc. are available.
const envFile = resolve(root, '.env');
if (existsSync(envFile)) Object.assign(process.env, parseEnv(readFileSync(envFile, 'utf8')));
const PORT = Number(process.env.FLEET_AGENT_PORT ?? 18950);
const TOKEN = process.env.FLEET_AGENT_TOKEN ?? '';

let runner = null;
let lastExit = null;
let signup = null;
let signupResult = null;

async function latestSummary() {
  const runtimeDir = resolve(root, 'journals', 'lbank-cycle');
  try {
    const files = (await readdir(runtimeDir)).filter(f => /^live-multi-result-.*\.json$/.test(f));
    if (!files.length) return null;
    files.sort();
    const path = resolve(runtimeDir, files.at(-1));
    const info = await stat(path);
    const summary = await readFile(path, 'utf8').then(JSON.parse).catch(() => null);
    return { summary, writtenAt: info.mtimeMs };
  } catch { return null; }
}

async function loginState() {
  // Same check as scripts/start.mjs (login detection via CDP).
  try {
    const cdpPort = process.env.CDP_PORT ?? '18800';
    const targets = await fetch('http://127.0.0.1:' + cdpPort + '/json/list',
      { signal: AbortSignal.timeout(3000) }).then(r => r.json());
    const page = targets.find(t => t.type === 'page' && /lbank\.(com|info)/.test(t.url ?? ''));
    if (!page) return { loggedIn: false, reason: 'no_lbank_tab' };
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    const result = await new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error('cdp_timeout')), 5000);
      ws.onmessage = ev => {
        const msg = JSON.parse(ev.data);
        if (msg.id === 1) { clearTimeout(timer); res(msg.result); }
      };
      ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: {
        expression: `(() => { try { const root = JSON.parse(localStorage.getItem('persist:root') || '{}'); const state = root.state || root; return Boolean((state.auth || {}).token); } catch { return false; } })()`,
        returnByValue: true } }));
    });
    ws.close();
    return { loggedIn: result?.result?.value === true };
  } catch (error) {
    return { loggedIn: false, reason: String(error?.message ?? error).slice(0, 80) };
  }
}

async function evalOnPage(expression) {
  const cdpPort = process.env.CDP_PORT ?? '18800';
  const targets = await fetch('http://127.0.0.1:' + cdpPort + '/json/list',
    { signal: AbortSignal.timeout(3000) }).then(r => r.json());
  const page = targets.find(t => t.type === 'page' && /lbank\.(com|info)/.test(t.url ?? ''));
  if (!page) return { error: 'no_lbank_tab' };
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  const result = await new Promise((res, rej) => {
    const timer = setTimeout(() => rej(new Error('cdp_timeout')), 6000);
    ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id === 1) { clearTimeout(timer); res(m.result); } };
    ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate',
      params: { expression, returnByValue: true, awaitPromise: true } }));
  });
  ws.close();
  return { value: result?.result?.value };
}

async function marginBalance() {
  const { value } = await evalOnPage(`(() => {
    const lines = (document.body.innerText || '').split(String.fromCharCode(10)).map(s => s.trim());
    const label = /^(?:available balance|available margin|avail)\\s*[:：]?\\s*/i;
    const i = lines.findIndex(line => label.test(line));
    if (i < 0) return null;
    let v = lines[i].replace(label, '');
    if (!v) { for (let j = i + 1; j < lines.length; j++) { if (lines[j]) { v = lines[j]; break; } } }
    const m = v.match(/^([0-9,]+(?:[.][0-9]+)?)/);
    return m ? m[1] : null;
  })()`);
  const n = Number(String(value ?? '').replaceAll(',', ''));
  return Number.isFinite(n) && n > 0 ? n : null;
}

const server = createServer(async (req, res) => {
  if (!TOKEN || req.headers.authorization !== 'Bearer ' + TOKEN) { res.writeHead(401).end(); return; }
  const url = new URL(req.url, 'http://127.0.0.1');
  try {
    if (req.method === 'POST' && url.pathname === '/open-futures') {
      const r = await evalOnPage(`(() => { const p = '/futures/btcusdt'; if (!location.pathname.startsWith('/futures')) { location.href = 'https://www.lbank.com' + p; return 'navigating'; } return 'already'; })()`);
      reply(res, 200, { ok: !r.error, ...r });
    } else if (req.method === 'GET' && url.pathname === '/margin-balance') {
      reply(res, 200, { balance: await marginBalance().catch(() => null) });
    } else if (req.method === 'POST' && url.pathname === '/open-dashboard') {
      // Ensure the dashboard runs, then open it in a new Chrome tab. Keep the
      // futures tab intact (the runner scrapes it).
      let up = false;
      try { up = (await fetch('http://127.0.0.1:8793/', { signal: AbortSignal.timeout(2000) })).ok; } catch {}
      if (!up) {
        const child = spawn(process.execPath, [resolve(root, 'src', 'dashboard', 'dashboard.mjs'), '8793'],
          { cwd: root, env: process.env, stdio: 'ignore', windowsHide: true, detached: true });
        child.unref();
        for (let i = 0; i < 20 && !up; i++) {
          await new Promise(r => setTimeout(r, 500));
          try { up = (await fetch('http://127.0.0.1:8793/', { signal: AbortSignal.timeout(1500) })).ok; } catch {}
        }
      }
      if (!up) { reply(res, 500, { error: 'dashboard_not_up' }); return; }
      const port = process.env.CDP_PORT ?? '18800';
      const info = await fetch('http://127.0.0.1:' + port + '/json/version',
        { signal: AbortSignal.timeout(3000) }).then(r => r.json());
      const ws = new WebSocket(info.webSocketDebuggerUrl);
      await new Promise((res2, rej) => { ws.onopen = res2; ws.onerror = rej; });
      const r = await new Promise((res2, rej) => {
        const timer = setTimeout(() => rej(new Error('cdp_timeout')), 6000);
        ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id === 1) { clearTimeout(timer); res2(m.result); } };
        ws.send(JSON.stringify({ id: 1, method: 'Target.createTarget', params: { url: 'http://127.0.0.1:8793/' } }));
      });
      ws.close();
      reply(res, 200, { opened: true, tab: r?.targetId ?? null });
    } else if (req.method === 'POST' && url.pathname === '/signup') {
      // Spawns scripts/auto-signup.mjs against the signed-in Chrome. The
      // verification code is delivered separately via /fill-verification; this
      // endpoint only starts the flow and reports its eventual result.
      if (signup) { reply(res, 409, { error: 'signup_already_running' }); return; }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const payload = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      const email = String(payload.email ?? process.env.BOT_EMAIL ?? '').trim();
      if (!email) { reply(res, 400, { error: 'email_required' }); return; }
      signupResult = null;
      signup = spawn(process.execPath, [resolve(root, 'scripts', 'auto-signup.mjs'), email],
        { cwd: root, env: { ...process.env, BOT_EMAIL: email }, stdio: 'ignore', windowsHide: true });
      const pid = signup.pid;
      signup.once('exit', async (code, signal) => {
        signup = null;
        signupResult = await readFile(resolve(root, 'runtime', 'signup-credentials.json'), 'utf8')
          .then(JSON.parse).catch(() => null);
        signupResult = { ...(signupResult ?? {}), exitCode: code, signal };
      });
      reply(res, 200, { started: true, pid });
    } else if (req.method === 'GET' && url.pathname === '/signup-state') {
      reply(res, 200, { running: Boolean(signup), lastResult: signupResult });
    } else if (req.method === 'POST' && url.pathname === '/start-runner') {
      if (runner) { reply(res, 409, { error: 'runner_already_running' }); return; }
      runner = spawn(process.execPath, [resolve(root, 'scripts', 'run-lbank-cycle.mjs')],
        { cwd: root, env: process.env, stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
          windowsHide: true });
      const pid = runner.pid;
      runner.once('exit', (code, signal) => { lastExit = { code, signal, at: Date.now() }; runner = null; });
      reply(res, 200, { started: true, pid });
    } else if (req.method === 'POST' && url.pathname === '/halt-drain') {
      if (!runner?.connected) { reply(res, 409, { error: 'runner_not_running' }); return; }
      runner.send('drain');
      reply(res, 200, { drainSent: true });
    } else if (req.method === 'POST' && url.pathname === '/fill-verification') {
      // Controller delivers the verification code/link it extracted from the
      // bot's mailbox. Persisted for the signup flow; the CDP-driven form fill
      // (signup automation) reads this file. No human is needed for this step.
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!payload.code && !payload.link) { reply(res, 400, { error: 'code_or_link_required' }); return; }
      const record = { code: payload.code ?? null, link: payload.link ?? null,
        botEmail: process.env.BOT_EMAIL ?? null, receivedAt: Date.now() };
      await writeFile(resolve(root, 'last-verification.json'), JSON.stringify(record, null, 2));
      reply(res, 200, { delivered: true, ...record });
    } else if (req.method === 'GET' && url.pathname === '/verification') {
      const record = await readFile(resolve(root, 'last-verification.json'), 'utf8')
        .then(JSON.parse).catch(() => null);
      reply(res, 200, record ?? { none: true });
    } else if (req.method === 'GET' && url.pathname === '/status') {
      const latest = await latestSummary();
      reply(res, 200, { runnerAlive: Boolean(runner), lastExit,
        summary: latest?.summary ?? null, summaryWrittenAt: latest?.writtenAt ?? null });
    } else if (req.method === 'GET' && url.pathname === '/login-state') {
      reply(res, 200, await loginState());
    } else {
      res.writeHead(404).end();
    }
  } catch (error) {
    reply(res, 500, { error: String(error?.message ?? error).slice(0, 120) });
  }
});

function reply(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

setInterval(() => {}, 60_000); // hold the event loop: the agent is the runner's owner
server.listen(PORT, '127.0.0.1', () => console.error('agent listening on ' + PORT));
