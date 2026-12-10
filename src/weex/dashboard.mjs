// Weex dashboard: owns the feed, signal side and live runner, and serves the
// control page on its own port so it runs beside Bitbase rather than inside it.
import { createServer } from 'node:http';
import { createWeexAdapter } from './adapter.mjs';
import { startWeexFeed } from './feed.mjs';
import { startWeexPaper } from './paper-runner.mjs';
import { createWeexLive } from './live-runner.mjs';
import { readFile } from 'node:fs/promises';

const JOURNAL = 'journals/weex/live-orders.jsonl';
async function readJournalTail(limit = 40) {
  try {
    const lines = (await readFile(JOURNAL, 'utf8')).trim().split('\n').slice(-limit * 4);
    return lines.map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

const PORT = Number(process.env.WEEX_DASHBOARD_PORT ?? 8795);
const adapter = createWeexAdapter({ directory: 'journals/weex' });
const live = createWeexLive(adapter, {}, { directory: 'journals/weex' });
let wanted = false;
const state = { feed: null, paper: null, error: null, balance: null, positions: null, candidates: [], started: Date.now() };

const retry = async (fn, attempts = 8) => {
  for (let attempt = 0; attempt < attempts; attempt++) {
    try { return await fn(); } catch (error) { if (attempt === attempts - 1) throw error; await new Promise(r => setTimeout(r, 2000)); }
  }
};

async function boot() {
  await retry(() => adapter.attestation());
  state.feed = await startWeexFeed(adapter, { log: message => console.log('feed', message) });
  state.paper = startWeexPaper(adapter, state.feed, {
    onCandidate: entry => {
      state.candidates.unshift({ ...entry, at: Date.now() });
      state.candidates = state.candidates.slice(0, 50);
      const side = entry.side === 'buy' ? 'long' : 'short';
      live.candidate({ ...entry, side, leverage: 50 }).catch(error => { state.error = error.message; });
    },
  });
  await state.paper.start();
  const status = await retry(() => adapter.status());
  state.balance = status.availableMargin;
  state.positions = status.positions;
  if (wanted && status.positions === 0) await live.start().catch(error => { state.error = error.message; });
  setInterval(async () => {
    const next = await adapter.status().catch(() => null);
    if (next) { state.balance = next.availableMargin; state.positions = next.positions; }
    // Transient failures used to leave the runner off; re-arm it while it is wanted.
    if (wanted && live.state.status === 'off' && !live.state.busy) {
      await live.start().catch(error => { state.error = error.message; });
    }
  }, 6000).unref?.();
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url, 'http://localhost');
  const json = (body, code = 200) => { response.writeHead(code, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)); };

  if (url.pathname === '/api/status') {
    const paper = state.paper?.state ?? {};
    return json({ venue: 'weex', live: live.state.status, reason: live.state.lastReason,
      balance: state.balance, positions: state.positions, weexBooks: paper.weexBookPairs ?? 0,
      binanceBooks: paper.binanceBookPairs ?? 0, pairs: paper.pairs ?? 0,
      evaluated: paper.evaluated ?? 0, candidates: paper.candidates ?? 0,
      thresholdBps: paper.thresholdBps ?? null, error: state.error, recent: state.candidates.slice(0, 8),
      contracts: adapter.contracts.map ? Object.keys(adapter.contracts.map).length : 0 });
  }

  if (url.pathname === '/api/live' && request.method === 'POST') {
    const action = url.searchParams.get('action');
    try {
      if (action === 'start') { wanted = true; await live.start(); }
      else if (action === 'stop') { wanted = false; await live.stop({ flatten: true }); }
      return json({ ok: true, live: live.state.status });
    } catch (error) { return json({ ok: false, error: error.message }, 409); }
  }

  if (url.pathname === '/api/trades') {
    const rows = await readJournalTail();
    const trades = [];
    let open = null, fees = 0, latencies = [];
    for (const row of rows) {
      if (row.event === 'entry_intent') open = { at: row.at, symbol: row.symbol, side: row.side, gapBps: row.gapBps };
      else if (row.event === 'entry_ack' && open && open.at) open.ackMs = row.at - open.at;
      else if (row.event === 'entry_terminal' && open) { open.filled = row.filled; open.fillPrice = row.fillPrice; open.fee = row.fee; fees += row.fee ?? 0; if (open.ackMs) latencies.push(open.ackMs); }
      else if (row.event === 'trade_terminal' && open) { open.result = row.reason; trades.push(open); open = null; }
      else if (row.event === 'entry_timing') latencies.push(row.toAck);
    }
    latencies.sort((a, b) => a - b);
    return json({ trades: trades.reverse().slice(0, 12), fees, medianAck: latencies[Math.floor(latencies.length / 2)] ?? null });
  }

  if (url.pathname === '/api/threshold' && request.method === 'POST') {
    const value = Number(url.searchParams.get('bps'));
    if (!(value >= 5 && value <= 500)) return json({ ok: false, error: 'bps out of range' }, 400);
    state.paper?.setThreshold?.(value);
    return json({ ok: true, thresholdBps: value });
  }

  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  response.end(PAGE);
});

const PAGE = `<!doctype html><meta charset="utf-8"><title>Weex execution monitor</title>
<style>
 body{font:13px/1.5 ui-monospace,monospace;background:#0d1117;color:#c9d1d9;margin:0;padding:16px}
 h1{font-size:15px;margin:0 0 12px} .row{display:flex;gap:16px;flex-wrap:wrap;margin-bottom:12px}
 .card{background:#161b22;border:1px solid #30363d;border-radius:6px;padding:10px 12px;min-width:130px}
 .k{color:#8b949e;font-size:11px;text-transform:uppercase} .v{font-size:18px;font-weight:600}
 button{background:#21262d;color:#c9d1d9;border:1px solid #30363d;border-radius:6px;padding:7px 14px;cursor:pointer;margin-right:8px}
 button.on{background:#238636;border-color:#2ea043;color:#fff} button.off{background:#8b1f1f;border-color:#b62324;color:#fff}
 table{border-collapse:collapse;width:100%} td,th{border-bottom:1px solid #21262d;padding:4px 8px;text-align:left}
 .live{color:#3fb950} .halted{color:#f85149}
</style>
<h1>Weex execution monitor</h1>
<div class="row">
 <div class="card"><div class="k">runner</div><div class="v" id="live">â€“</div></div>
 <div class="card"><div class="k">balance</div><div class="v" id="bal">â€“</div></div>
 <div class="card"><div class="k">position</div><div class="v" id="pos">â€“</div></div>
 <div class="card"><div class="k">weex books</div><div class="v" id="wb">â€“</div></div>
 <div class="card"><div class="k">binance books</div><div class="v" id="bb">â€“</div></div>
 <div class="card"><div class="k">evaluated</div><div class="v" id="ev">â€“</div></div>
 <div class="card"><div class="k">candidates</div><div class="v" id="cd">â€“</div></div>
 <div class="card"><div class="k">contracts</div><div class="v" id="ct">â€“</div></div>
</div>
<div class="row">
 <button id="start">Start</button><button id="stop">Stop</button>
 <span style="margin-left:12px;color:#8b949e">threshold</span>
 <input id="bps" type="number" min="5" max="500" step="1" style="width:70px;background:#0d1117;color:#c9d1d9;border:1px solid #30363d;border-radius:4px;padding:4px">
 <button id="set">Apply</button>
</div>
<div class="row"><div class="card" style="min-width:100%"><div class="k">last reason</div><div id="reason" style="margin-top:4px">â€“</div></div></div>
<h3 style="font-size:12px;color:#8b949e">signals</h3>
<table><thead><tr><th>time</th><th>symbol</th><th>side</th><th>gap bps</th></tr></thead><tbody id="cands"></tbody></table>
<h3 style="font-size:12px;color:#8b949e;margin-top:16px">trades</h3>
<table><thead><tr><th>time</th><th>symbol</th><th>side</th><th>fill</th><th>ack ms</th><th>fee</th><th>result</th></tr></thead><tbody id="trades"></tbody></table>
<script>
 const get = async (p) => (await fetch(p)).json();
 const post = async (p) => (await fetch(p, { method: 'POST' })).json();
 async function tick() {
  const s = await get('/api/status');
  document.getElementById('live').textContent = s.live;
  document.getElementById('live').className = 'v ' + (s.live === 'live' ? 'live' : s.live === 'halted' ? 'halted' : '');
  document.getElementById('bal').textContent = s.balance?.toFixed(2) ?? 'â€“';
  document.getElementById('pos').textContent = s.positions ?? 'â€“';
  document.getElementById('wb').textContent = s.weexBooks;
  document.getElementById('bb').textContent = s.binanceBooks;
  document.getElementById('ev').textContent = s.evaluated;
  document.getElementById('cd').textContent = s.candidates;
  document.getElementById('ct').textContent = s.contracts;
  const t = await get('/api/trades');
  document.getElementById('lat').textContent = t.medianAck ? Math.round(t.medianAck) : '–';
  document.getElementById('fees').textContent = t.fees.toFixed(2);
  document.getElementById('trades').innerHTML = (t.trades || []).map(x =>
    '<tr><td>' + new Date(x.at).toLocaleTimeString() + '</td><td>' + x.symbol + '</td><td>' + x.side +
    '</td><td>' + (x.filled ?? '–') + '</td><td>' + (x.ackMs ?? '–') + '</td><td>' + (x.fee?.toFixed(4) ?? '–') +
    '</td><td>' + (x.result ?? '') + '</td></tr>').join('');
  document.getElementById('reason').textContent = s.reason ?? 'â€“';
  if (document.activeElement !== document.getElementById('bps')) document.getElementById('bps').value = s.thresholdBps ?? '';
  document.getElementById('cands').innerHTML = (s.recent || []).map(c =>
    '<tr><td>' + new Date(c.at).toLocaleTimeString() + '</td><td>' + c.symbol + '</td><td>' + c.side +
    '</td><td>' + (c.gapBps == null ? 'â€“' : Math.round(c.gapBps)) + '</td></tr>').join('');
 }
 document.getElementById('start').onclick = () => post('/api/live?action=start').then(tick);
 document.getElementById('stop').onclick = () => post('/api/live?action=stop').then(tick);
 document.getElementById('set').onclick = () => post('/api/threshold?bps=' + document.getElementById('bps').value).then(tick);
 setInterval(tick, 1500); tick();
</script>`;

server.listen(PORT, '127.0.0.1', () => console.log('weex dashboard on http://127.0.0.1:' + PORT));
const bootWithRetry = async () => {
  for (;;) {
    try { await boot(); return; }
    catch (error) { state.error = error.message; console.error('boot failed', error.message); await new Promise(r => setTimeout(r, 5000)); }
  }
};
bootWithRetry();




