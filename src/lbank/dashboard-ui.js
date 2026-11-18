const $ = id => document.getElementById(id);
const text = (id, value) => { $(id).textContent = String(value); };
const ms = n => Number.isFinite(n) ? Math.round(n) + ' ms' : '—';
const bps = n => Number.isFinite(n) ? n.toFixed(1) : '—';
const number = n => Number.isFinite(n) ? Number(n.toPrecision(8)) : '—';
const money = n => Number.isFinite(n) ? n.toFixed(2) + ' USDT' : '—';
let last;
let action;

function rows(id, values) {
  const body = $(id);
  body.replaceChildren();
  for (const valuesOfRow of values) {
    const tr = body.insertRow();
    for (const value of valuesOfRow) tr.insertCell().textContent = String(value);
  }
}

function render(data) {
  last = data;
  const status = data.status;
  if (status) {
    const lag = Date.now() - status.updatedAt;
    const running = status.state === 'running' && lag >= -1000 && lag < 3000;
    const label = running ? 'running' : status.state === 'finished' ? 'run finished' : 'status stale';
    const paper = status.mode === 'paper';
    text('run', (paper ? 'PAPER TRADING' : 'PAPER SHADOW') + ' · FROZEN · ' + label +
      ' · host clock drift ' + ms(status.localWallDriftMs));
    text('discovery', data.discovery?.count ?? status.discoveryCount);
    text('monitoring', running ? status.activeMonitoring.length : 0);
    text('trading', status.tradingEnabled.paper.length + ' / ' + status.tradingEnabled.live.length);
    text('candidate', status.liveMicroTestCandidates.join(', ') || '—');
    text('fresh', running ? Object.values(status.feeds).filter(f => f.binanceHealthy && f.lbankHealthy).length : 0);
    text('errors', status.errorCount ? status.errorCount + ' feed or collector errors · ' + status.errors.at(-1) : '');
    $('pause').disabled = !running;
    action = status.paused ? 'resume' : 'pause';
    text('pause', status.paused ? 'Resume paper entries' : 'Pause paper entries');
    renderPaper(status, paper);
    const needle = $('filter').value.trim().toLowerCase();
    const activeRows = status.frozen.filter(row => [row.symbol, row.lbank?.symbol].some(x => x?.toLowerCase().includes(needle)));
    const feed = (count, age, healthy) => count === undefined ? '—' : count + ' frames · ' +
      (!running ? 'offline' : healthy ? 'fresh ' + ms(age) : age === null ? 'missing' : 'stale ' + ms(age));
    rows('pairs', activeRows.map((row) => {
      const f = status.feeds[row.symbol];
      return [row.symbol, row.slot ?? '—', row.lbank?.symbol ?? '—', feed(f?.binance, f?.binanceAgeMs, f?.binanceHealthy),
        feed(f?.lbank, f?.lbankDepthAgeMs, f?.lbankHealthy), f?.invalid ?? '—',
        row.compatible ? 'Passed' : row.reasons.join(', ')];
    }));
    const counts = status.signalCounts;
    text('signal-counts', counts ? counts.total + ' observed · ' + counts.eligible + ' eligible · ' +
      counts.quoteGate + ' rejected · ' + counts.paused + ' paused' : '—');
    rows('signals', [...(status.recentSignals ?? [])].reverse().map(row => [
      row.symbol, row.side, bps(row.moveBps), bps(row.gapBps), row.disposition,
    ]));
  }
  renderLive(data.live);
  const ranking = $('ranking');
  ranking.replaceChildren();
  const adaptive = data.adaptive;
  text('proposals', adaptive?.error ? 'Completed window data unavailable' : adaptive ?
    adaptive.proposals.length + ' proposed · ' + adaptive.ranked.length + ' scored · ' +
      adaptive.exclusions.length + ' excluded' : 'No completed ranking input');
  for (const proposal of adaptive?.proposals ?? []) {
    const line = document.createElement('p');
    line.className = 'detail';
    line.textContent = proposal.add + ' for ' + proposal.remove + ' · +' +
      (100 * proposal.improvement).toFixed(1) + ' points · incoming warm-up and outgoing exposure checks required';
    ranking.append(line);
  }
  for (const [heading, list] of [['Score components', adaptive?.ranked ?? []], ['Exclusions', adaptive?.exclusions ?? []]]) {
    if (!list.length) continue;
    const details = document.createElement('details'), summary = document.createElement('summary');
    summary.textContent = heading;
    details.append(summary);
    for (const row of list) {
      const line = document.createElement('p');
      const description = row.reasons?.join(', ') ?? Object.entries(row.components)
        .map(([key, value]) => key + ' ' + (100 * value.contribution).toFixed(1)).join(' · ');
      line.textContent = row.symbol + ' · ' + description;
      details.append(line);
    }
    ranking.append(details);
  }
}

function renderPaper(status, paper) {
  const baskets = status.paperBaskets ?? [];
  text('paper-state', paper ? (status.paused ? 'New entries paused' : 'Live market data · 250 USDT starting cash per basket') :
    'Shadow collector observes signals only');
  rows('baskets', baskets.map(b => {
    const state = b.halted ? 'Unresolved exit' : b.position ?
      (status.state === 'finished' ? 'Unresolved at stop · ' : 'Open · ') +
        b.position.symbol + ' ' + b.position.side + ' ' + number(b.position.remaining) :
      b.pending ? 'Pending · ' + b.pending.symbol + ' ' + b.pending.side : 'Flat';
    return [b.id, money(b.cash), money(b.realized), money(b.unrealized), money(b.fees),
      b.fills + ' / ' + b.closed, b.canceled, state];
  }));
  const recent = baskets.flatMap(b => b.recent).sort((a, b) => (b.at?.wallMs ?? b.signalAt?.wallMs ?? 0) -
    (a.at?.wallMs ?? a.signalAt?.wallMs ?? 0)).slice(0, 20);
  rows('paper-events', recent.map(row => {
    const at = row.at?.wallMs ?? row.signalAt?.wallMs;
    return [Number.isFinite(at) ? new Date(at).toISOString().slice(11, 23) : '—',
      row.basket, row.symbol, row.event.replace(/^paper_/, ''), row.side ?? '—',
      number(row.price ?? row.limit), number(row.quantity ?? row.requestedQuantity),
      ms(row.signalToFillMs), row.event === 'paper_entry' && Number.isFinite(row.gapToFillBps) ? bps(row.gapToFillBps) + ' bps' : '—', row.reason ?? '—'];
  }));
  const reasons = $('basket-rejections');
  reasons.replaceChildren();
  for (const basket of baskets) {
    const entries = Object.entries(basket.reasons);
    if (!entries.length) continue;
    const details = document.createElement('details'), summary = document.createElement('summary');
    summary.textContent = basket.id + ' rejection and cancellation reasons';
    details.append(summary);
    for (const [reason, count] of entries) {
      const line = document.createElement('p');
      line.textContent = reason.replaceAll('_', ' ') + ' · ' + count;
      details.append(line);
    }
    reasons.append(details);
  }
}

$('filter').addEventListener('input', () => { if (last) render(last); });
$('pause').addEventListener('click', async () => {
  if (!action) return;
  $('pause').disabled = true;
  try {
    const response = await fetch('/' + action, { method: 'POST', headers: { 'X-Monitor-Action': 'paper-control' } });
    if (!response.ok) throw Error('Control failed');
    text('pause', 'Waiting for collector…');
  } catch { text('errors', 'The control change could not be confirmed.'); }
});
function renderLive(live) {
  const box = $('live-box');
  const banner = $('mode-banner');
  if (!live) {
    box.style.display = 'none';
    banner.className = 'banner paper';
    banner.textContent = 'PAPER MODE — simulated fills only. Live entry point is not running.';
    return;
  }
  box.style.display = '';
  const active = live.liveEnabled === true && ['running', 'stopping'].includes(live.state);
  banner.className = 'banner ' + (active ? 'live' : 'blocked');
  banner.textContent = active
    ? 'LIVE MODE — real LBank orders enabled · ' + (live.symbol ?? 'BTCUSDT') +
      (live.stopping ? ' · stopping, no new entries' : ' · entries open')
    : 'LIVE ' + String(live.state ?? 'unknown').toUpperCase() + ' — no new entries';
  const account = live.account;
  text('live-state', [live.state, live.stopping ? 'stopping' : null,
    live.entriesBlocked ? 'entries blocked: ' + (live.blockReason ?? 'yes') : null,
    live.haltReason ? 'halt: ' + live.haltReason : null,
    live.incident ? 'INCIDENT: ' + (live.incident.reason ?? 'open exposure') : null].filter(Boolean).join(' · '));
  text('live-account', account ? (account.flat === true ? 'flat' : 'open') +
    ' · ' + (Number.isFinite(account.leverage) ? account.leverage + '×' : 'leverage ?') +
    ' ' + (account.marginMode ?? 'margin ?') : 'unknown');
  const exposure = live.exposure;
  text('live-exposure', exposure ? exposure.side + ' ' + number(exposure.quantity) : 'flat');
  text('live-unresolved', String((live.orders ?? []).filter(order =>
    !['filled', 'canceled', 'rejected'].includes(order.state)).length));
  text('live-pnl', money(live.pnl?.grossPnl));
  text('live-fees', live.pnl?.fees === null || live.pnl?.fees === undefined ? '— (unavailable)' : money(live.pnl.fees));
  text('live-latency', live.latencies?.last ? ms(live.latencies.last.dispatchToAckMs) : '—');
  const blockers = live.readinessBlockers ?? live.readiness?.blockers ?? [];
  text('live-blockers', blockers.length ? 'Readiness blockers: ' + blockers.join(', ') :
    (live.haltReason ? 'Halted: ' + live.haltReason : ''));
  rows('live-orders', [...(live.orders ?? [])].reverse().map(order => [
    order.clientOrderId, order.orderId ?? '—', order.phase ?? '—', order.side ?? '—',
    number(order.requestedQuantity), number(order.filledQuantity), order.state,
  ]));
}

async function refresh() {
  try {
    const response = await fetch('/state', { signal: AbortSignal.timeout(2000) });
    if (!response.ok) throw Error('Snapshot unavailable');
    render(await response.json());
  } catch {
    text('run', 'STATUS UNAVAILABLE');
    text('fresh', 0);
    text('monitoring', 0);
    $('pause').disabled = true;
    rows('pairs', []);
    const banner = $('mode-banner');
    banner.className = 'banner blocked';
    banner.textContent = 'STATUS UNAVAILABLE — do not assume paper or live state is healthy.';
  } finally { setTimeout(refresh, 2000); }
}
refresh();
