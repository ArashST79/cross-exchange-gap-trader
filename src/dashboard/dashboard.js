import { positionTimelinePanel } from './position-timeline.js';
import { closeReasonLabel, filterPositions, positionClosed, positionOpened, positionStats, renderPositionStats } from './position-stats.js';

const $ = id => document.getElementById(id);
const count = new Intl.NumberFormat('en-US');
const time = new Intl.DateTimeFormat('en-GB', {
  month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: 'UTC',
});
const format = (value, suffix = '', digits = 1) => Number.isFinite(value) ? value.toFixed(digits) + suffix : '—';
const date = value => Number.isFinite(value) ? time.format(value) : '—';
const values = (rows, key) => rows.map(row => row[key]).filter(Number.isFinite).sort((a,b) => a-b);
const quantile = (sorted, fraction) => {
  if (!sorted.length) return null;
  const index = (sorted.length - 1) * fraction;
  return sorted[Math.floor(index)] + (sorted[Math.ceil(index)] - sorted[Math.floor(index)]) * (index % 1);
};
const labels = {
  quote_gate: 'Initial quote did not qualify', pre_dispatch_gate: 'Pre-dispatch gap too small',
  quote_not_usable: 'Price feed missing or stale', no_book: 'Missing execution book',
  signal_stale: 'Signal too old', reserving: 'Another signal is being handled',
  attempt_gap: 'Minimum time between attempts', global_cooldown: 'Global cooldown',
  pair_cooldown: 'Pair cooldown', size_below_min: 'Below venue minimum size',
  busy: 'Order or position in progress', max_trades: 'Trade limit reached',
};
const reason = key => labels[key] ?? String(key).replaceAll('_', ' ');
const set = (id,text) => { $(id).textContent = text; };
let snapshot = null;
let tab = 'signals';
let limit = 20;
let filtered = [];
let chartRows = [];
let dots = [];
let disconnected = false;
let selectedAttempt = null;
let detailSignature;
let distributionSignature;
const attemptKey = row => JSON.stringify([row.session,row.at,row.symbol]);

function status(latest) {
  set('venueLabel', latest?.venue ? latest.referenceVenue + ' → ' + latest.venue +
    (latest.mode ? ' · ' + latest.mode.toUpperCase() + ' MODE' : '') : 'Cross-exchange');
  const age = latest?.heartbeat?.at == null ? Infinity : Date.now() - latest.heartbeat.at;
  const live = !disconnected && !latest?.fatal && !latest?.ended && age < 40000;
  const label = disconnected ? 'Reconnecting' : latest?.fatal ? String(latest.fatal) :
    live && latest?.heartbeat?.state === 'managing' ? 'Managing order or position' :
    latest?.ended ? 'Session ended' : live ? (latest?.mode === 'live' ? 'Live feed active' : 'Feed active') :
      latest && Date.now() - latest.lastAt < 95000 ? 'Awaiting heartbeat' : 'Feed heartbeat unavailable';
  $('health').classList.toggle('good', live);
  $('health').lastChild.nodeValue = label;
  set('updated', snapshot?.updatedAt ? 'Local · ' + date(snapshot.updatedAt) + ' UTC' : 'Local · Read-only');
  set('symbolCount', latest?.symbols.length ? latest.symbols.length + ' monitored pairs' +
    (latest.tradingSymbols.length !== latest.symbols.length ? ' · ' + latest.tradingSymbols.length + ' enabled' : '') : 'Pairs unavailable');
  $('symbolCount').title = [
    latest?.nextFastRotationAt && 'Next 10-minute ranking at ' + date(latest.nextFastRotationAt) + ' UTC',
    latest?.nextRotationAt && 'Next 24-hour ranking at ' + date(latest.nextRotationAt) + ' UTC',
  ].filter(Boolean).join(' · ');
  set('bookRate', Number.isFinite(latest?.heartbeat?.booksPerMin) ?
    count.format(latest.heartbeat.booksPerMin) + ' book updates/min' : 'Book rate unavailable');
  set('strategy', latest?.moveBps != null && latest?.minGapBps != null ?
    latest.moveBps + ' bps trigger · ' + latest.minGapBps + ' bps minimum gap' +
      (latest.sizing ? ' · ' + Math.round(latest.sizing.marginMinShare * 100) + '–' +
        Math.round(latest.sizing.marginMaxShare * 100) + '% margin' : '') +
      (latest.sides?.includes('sell') ? ' · Long and short' : '') : 'Strategy settings unavailable');
}

function metric(id, detailId, rows, field, unit, digits, label) {
  const samples = values(rows, field);
  set(id, format(quantile(samples, .5), unit, digits));
  set(detailId, samples.length ? label(samples) : 'No verified samples in this view');
}

function renderReasons(signals) {
  const reasons = new Map();
  for (const signal of signals) {
    for (const key of new Set(signal.reasons)) reasons.set(key,(reasons.get(key) ?? 0) + 1);
  }
  const ranked = [...reasons].sort((a,b) => b[1]-a[1]).slice(0,5);
  const nodes = ranked.map(([key,n]) => {
    const row = document.createElement('div');
    row.className = 'reason';
    const label = document.createElement('span');
    label.textContent = reason(key);
    const total = document.createElement('b');
    total.textContent = count.format(n);
    const track = document.createElement('div');
    track.className = 'track';
    const bar = document.createElement('span');
    bar.style.width = n / ranked[0][1] * 100 + '%';
    track.append(bar);
    row.append(label,total,track);
    return row;
  });
  if (!nodes.length) {
    const empty = document.createElement('p');
    empty.className = 'empty';
    empty.textContent = 'No skipped signals with a recorded reason.';
    nodes.push(empty);
  }
  $('reasons').replaceChildren(...nodes);
}

function draw() {
  const chart = $('chart');
  const rows = chartRows;
  $('chartEmpty').hidden = rows.length !== 0;
  chart.hidden = !rows.length;
  dots = [];
  if (!rows.length) return;
  const width = chart.clientWidth;
  const height = chart.clientHeight;
  if (!width || !height) return;
  const dpr = Math.min(devicePixelRatio || 1, 2);
  chart.width = width * dpr;
  chart.height = height * dpr;
  const ctx = chart.getContext('2d');
  ctx.scale(dpr,dpr);
  const nums = [...values(rows,'gapBps'), ...values(rows,'captureBps')];
  const min = Math.min(0,...nums);
  const max = Math.max(5,...nums);
  const pad = { left: 46, top: 14, right: 20, bottom: 27 };
  const plot = height - pad.bottom - pad.top;
  const y = value => pad.top + (max - value) / (max - min) * plot;
  const x = index => pad.left + (rows.length === 1 ? .5 : index / (rows.length - 1)) * (width - pad.left - pad.right);
  ctx.font = '11px "Segoe UI", sans-serif';
  ctx.fillStyle = '#9aadaa';
  for (let index = 0; index <= 4; index++) {
    const value = min + (max - min) * index / 4;
    ctx.strokeStyle = '#2f4540';
    ctx.beginPath(); ctx.moveTo(pad.left,y(value)); ctx.lineTo(width-pad.right,y(value)); ctx.stroke();
    ctx.textAlign = 'right'; ctx.fillText(value.toFixed(0),pad.left-8,y(value)+3);
  }
  for (const [key,color] of [['gapBps','#93a8bd'],['captureBps','#8deec7']]) {
    let previous = false;
    ctx.strokeStyle = color; ctx.lineWidth = 1.45; ctx.beginPath();
    rows.forEach((row,index) => {
      const value = row[key];
      if (!Number.isFinite(value)) { previous = false; return; }
      if (previous) ctx.lineTo(x(index),y(value)); else ctx.moveTo(x(index),y(value));
      previous = true;
    });
    ctx.stroke();
    ctx.fillStyle = color;
    rows.forEach((row,index) => {
      if (!Number.isFinite(row[key])) return;
      ctx.beginPath(); ctx.arc(x(index),y(row[key]),3,0,Math.PI*2); ctx.fill();
      dots.push({ x:x(index), y:y(row[key]), row });
    });
  }
  ctx.fillStyle = '#9aadaa'; ctx.textAlign = 'left'; ctx.fillText(date(rows[0].at),pad.left,height-7);
  if (rows.length > 1) { ctx.textAlign = 'right'; ctx.fillText(date(rows.at(-1).at),width-pad.right,height-7); }
}

function details(row) {
  $('detail').hidden = false;
  selectedAttempt = attemptKey(row);
  const signature = JSON.stringify(row);
  if (signature === detailSignature) return;
  detailSignature = signature;
  const formatPrice = value => Number.isFinite(value) ? String(value) : '—';
  const venue = row.venue ?? 'Execution venue';
  const header = document.createElement('h3');
  header.textContent = row.symbol + ' · ' + (row.side === 'sell' ? 'Short' : row.side === 'buy' ? 'Long' : 'Side unknown') +
    ' · ' + date(row.at) + ' UTC';
  const assessment = document.createElement('p');
  if (!Number.isFinite(row.tradeMoveBps)) {
    assessment.textContent = 'Trade return requires verified entry and exit fills.';
  } else {
    const entry = !Number.isFinite(row.captureBps) ? 'Entry gap is unknown.' : row.captureBps > 0
      ? 'The fill retained a favorable entry gap.' : 'The fill left no favorable entry gap.';
    const outcome = row.tradeMoveBps < 0 ? 'The exit price was worse for the position than the entry fill.'
      : row.tradeMoveBps > 0 ? 'The exit price was better for the position than the entry fill.'
      : 'The entry and exit filled at the same price.';
    assessment.textContent = entry + ' ' + outcome;
  }
  const exitReason = row.closeReason || positionClosed(row) ? closeReasonLabel(row.closeReason) : '—';
  const costs = row.economics ?? {};
  const afterFees = costs.netReturnBps != null ? format(costs.netReturnBps,' bps')
    : costs.estimatedNetReturnBps != null ? format(costs.estimatedNetReturnBps,' bps') + ' estimated' : 'Unknown';
  const fees = costs.feeCostBps != null ? format(costs.feeCostBps,' bps')
    : costs.estimatedFeeCostBps != null ? format(costs.estimatedFeeCostBps,' bps') + ' estimated' : 'Unknown';
  const latency = row.executionTiming ?? {};
  const range = bounds => bounds?.length === 2 ? bounds[0] + '–' + bounds[1] + ' ms' : 'Unknown';
  const groups = [
    ['Entry gap', [
      ['Gap at decision', format(row.gapBps,' bps')],
      ['Gap retained', format(row.captureBps,' bps') + (row.capturePct == null ? '' : ' · ' + format(row.capturePct,'%'))],
      ['Reference price at decision', formatPrice(row.binanceDecisionPrice)],
      [venue + ' at decision', formatPrice(row.touch)],
      [venue + ' entry fill', row.fillPriceVerified ? formatPrice(row.fillPrice) :
        row.basket != null ? formatPrice(row.fillPrice) + ' simulated' : 'Unverified'],
      ['Entry slippage',format(row.slippageBps,' bps')],
    ]],
    ['Trade outcome', [
      ['Exit reason',exitReason],
      [venue + ' exit fill',formatPrice(row.closePrice)],
      ['Gain at exit midpoint',format(costs.grossAtExitMidBps,' bps')],
      ['Estimated exit spread and depth cost',format(costs.exitSpreadCostBps,' bps')],
      ['Exit slippage cost',format(costs.exitSlippageBps ?? row.exitSlippageBps,' bps')],
      ['Actual fill-to-fill return before fees',format(row.tradeMoveBps,' bps')],
      ['Round-trip fees',fees],
      ['Net return after fees',afterFees],
      ['Net USDT',format(costs.netUsdt,' USDT',4)],
      ['Reported entry commission',format(costs.entryCommissionUsdt,' USDT',4)],
      ['Reported close commission',format(costs.closeCommissionUsdt ?? row.closeFee,' USDT',4)],
    ]],
    ['Execution evidence', [
      ['Order state',row.status],
      ['Gap at execution', row.gapAtExecutionBps == null ? 'Unknown' : format(row.gapAtExecutionBps,' bps')],
      ['Reference event → execution',range(latency.binanceEventToExecutionWindowMs)],
      ['Reference trade → execution',range(latency.binanceTradeToExecutionWindowMs)],
      ['Local signal → execution',range(latency.localExecutionWindowMs)],
        [row.basket == null ? 'Dispatch → fill observed' : 'Signal → simulated fill', format(row.fillObservedMs,' ms')],
        ['Close HTTP round trip', format(row.closeHttpMs,' ms')],
        ['Venue order ID', row.orderId ?? '—'],
    ]],
  ];
  const grid = document.createElement('div');
  grid.className = 'detail-grid';
  for (const [title, rows] of groups) {
    const section = document.createElement('section');
    const heading = document.createElement('h4');
    heading.textContent = title;
    const list = document.createElement('dl');
    for (const [key,value] of rows) {
      const label = document.createElement('dt');
      const field = document.createElement('dd');
      label.textContent = key;
      field.textContent = value;
      list.append(label,field);
    }
    section.append(heading,list);
    if (title === 'Execution evidence' && latency.crossClockBasis) {
      const note = document.createElement('p');
      note.textContent = 'Binance ranges assume the venue and computer clocks align.';
      section.append(note);
    }
    grid.append(section);
  }
  const timeline = row.venue?.toLowerCase() === 'bitunix' && row.flatConfirmed && row.fillPriceVerified && row.positionId
    ? positionTimelinePanel(row) : null;
  $('detailSummary').replaceChildren(header, assessment, grid);
  const timelineHost = $('detailTimeline');
  if (timelineHost.firstElementChild !== timeline) {
    timelineHost.replaceChildren(...(timeline ? [timeline] : []));
  }
}

function table(rows) {
  const orders = tab === 'attempts';
  const keys = orders
    ? ['Time (UTC)','Pair','Side','Order status','Close reason','Decision gap','Gap captured','Trade return',
      'Signal → dispatch','HTTP round trip','Fill observed','Strategy']
    : ['Time (UTC)','Pair','Side','Reference move','Gap','Spread','Outcome'];
  const head = document.createElement('tr');
  for (const key of keys) {
    const cell = document.createElement('th'); cell.scope = 'col';
    cell.textContent = key; head.append(cell);
  }
  $('tableHead').replaceChildren(head);
  const nodes = rows.slice(0,limit).map((row,index) => {
    const tr = document.createElement('tr');
    if (orders) { tr.dataset.index = index; tr.tabIndex = 0; }
    const side = row.side?.toUpperCase() ?? '—';
    const cells = orders
      ? [date(row.at),row.symbol,side,row.status,positionClosed(row) ? closeReasonLabel(row.closeReason) : '—',
        format(row.gapBps,' bps'),format(row.captureBps,' bps'),
        format(row.tradeMoveBps,' bps'),format(row.preSendMs,' ms',2),format(row.httpMs,' ms',0),
        format(row.fillObservedMs,' ms',0),row.strategy === 'scheduled' ? 'Scheduled' : 'Gap']
      : [date(row.at),row.symbol,side,format(row.moveBps,' bps'),format(row.gapBps,' bps'),
        format(row.spreadBps,' bps'),row.intent ? 'Entry intent' : row.reasons.map(reason).join(', ') || 'Skipped'];
    cells.forEach((value,col) => {
      const td = document.createElement('td');
      if (col === 1) td.className = 'pair';
      if (col === 2) td.className = row.side === 'buy' ? 'buy' : row.side === 'sell' ? 'sell' : '';
      if (orders && col === 6 && Number.isFinite(row.captureBps)) td.className = row.captureBps >= 0 ? 'positive' : 'negative';
      if (orders && col === 7 && Number.isFinite(row.tradeMoveBps)) td.className = row.tradeMoveBps >= 0 ? 'positive' : 'negative';
      td.textContent = value ?? '—';
      tr.append(td);
    });
    return tr;
  });
  $('tableBody').replaceChildren(...nodes);
  $('tableEmpty').hidden = rows.length !== 0;
  $('more').hidden = rows.length <= limit;
  set('rowCount',rows.length ? 'Showing ' + nodes.length + ' of ' + count.format(rows.length) : '');
  set('journalHint',orders ? 'Click a row to inspect the fill and execution timing.' : 'Newest first · UTC');
}

function renderSchedule(slot) {
  $('schedulePanel').hidden = !slot;
  if (!slot) return;
  const utc = value => new Date(value).toISOString().slice(11, 19);
  const status = slot.status.charAt(0).toUpperCase() + slot.status.slice(1);
  set('scheduleStatus', utc(slot.start) + '–' + utc(slot.end) + ' UTC · Drawn time ' + utc(slot.dueAt) + ' UTC · ' + status);
  const intent = slot.intent;
  const description = intent ? [intent.symbol, intent.side === 'buy' ? 'Long' : 'Short', intent.entryKind.toUpperCase(),
    Math.round(intent.marginShare * 100) + '% margin at 20×', (intent.holdMs / 60000).toFixed(1) + ' min hold'] : [];
  if (slot.waitingReason || slot.outcome) description.push(reason(slot.waitingReason ?? slot.outcome));
  set('scheduleDetail', description.join(' · '));
}

function render() {
  if (!snapshot) { status(null); return; }
  const venueFilter = $('filterVenue');
  const venueName = venueFilter.value;
  const venues = [...new Set(snapshot.sessions.map(session => session.venue))].filter(Boolean).sort();
  if ([...venueFilter.options].slice(1).map(option => option.value).join() !== venues.join()) {
    venueFilter.replaceChildren(new Option('All venues','all'), ...venues.map(name => new Option(name,name)));
    venueFilter.value = venues.includes(venueName) ? venueName : 'all';
  }
  const mode = $('filterMode').value;
  const sessions = snapshot.sessions.filter(session => (venueFilter.value === 'all' || session.venue === venueFilter.value) &&
    (mode === 'all' || session.mode === mode));
  const sessionIds = new Set(sessions.map(session => session.id));
  const latest = sessions[0];
  status(latest);
  const pairs = [...new Set([...sessions.flatMap(s => s.symbols),
    ...snapshot.signals.filter(row => sessionIds.has(row.session)).map(row => row.symbol)])].filter(Boolean).sort();
  const select = $('filterSymbol');
  const before = select.value;
  const movers = new Map([
    ...[...(latest?.movers?.gainers ?? []), ...(latest?.movers?.losers ?? [])]
      .map(row => [row.symbol, { ...row, window: '24h' }]),
    ...(latest?.movers?.fast ?? []).map(row => [row.symbol, { ...row, window: '10m' }]),
  ]);
  const optionText = pair => {
    const row = movers.get(pair);
    return row ? pair + ' · ' + (row.changePct > 0 ? '+' : '') + format(row.changePct, '%', 2) + ' (' + row.window + ')' : pair;
  };
  if ([...select.options].slice(1).map(option => option.text).join() !== pairs.map(optionText).join()) {
    select.replaceChildren(new Option('All pairs','all'), ...pairs.map(pair => new Option(optionText(pair),pair)));
    select.value = pairs.includes(before) ? before : 'all';
  }
  const window = $('filterTime').value;
  const strategy = $('filterStrategy');
  const hasScheduled = Boolean(latest?.schedule || snapshot.attempts.some(row => row.strategy === 'scheduled'));
  $('strategyFilter').hidden = !hasScheduled;
  if (!hasScheduled) strategy.value = 'all';
  renderSchedule(latest?.schedule);
  const include = row => sessionIds.has(row.session) && (select.value === 'all' || row.symbol === select.value) &&
    (strategy.value === 'all' || (row.strategy ?? 'gap') === strategy.value) &&
    (window === 'all' || (window === 'current' && row.session === latest?.id) ||
      (window === 'hour' && row.at >= Date.now()-3600000));
  const signals = snapshot.signals.filter(include);
  const attempts = snapshot.attempts.filter(include);
  const fills = attempts.filter(positionOpened);
  set('signals',count.format(signals.length));
  set('signalDetail',count.format(attempts.length) + ' entry intents · ' + count.format(fills.length) + ' filled');
  metric('captured','captureDetail',attempts,'captureBps',' bps',1,samples => samples.length + ' fills in this view · before fees');
  metric('dispatch','dispatchDetail',attempts,'preSendMs',' ms',2,samples => 'Median · ' + samples.length + ' instrumented orders');
  if (!values(attempts,'preSendMs').length) {
    const legacy = values(attempts,'legacyPreSendMs');
    if (legacy.length) set('dispatchDetail','Earlier pre-send checkpoint: ' + format(quantile(legacy,.5),' ms',2) + ' median');
  }
  metric('http','httpDetail',attempts,'httpMs',' ms',0,samples =>
    'p95 ' + format(quantile(samples,.95),' ms',0) + ' · ' + samples.length + ' submissions');
  chartRows = attempts.filter(row => Number.isFinite(row.gapBps)).slice(0,24).reverse();
  draw();
  renderReasons(signals);
  const stats = positionStats(attempts);
  const signature = JSON.stringify(stats);
  if (distributionSignature !== signature) {
    renderPositionStats($('positionDistributions'), stats);
    distributionSignature = signature;
  }
  const closeFilter = $('filterCloseReason');
  const selectedReason = closeFilter.value;
  const closeReasons = stats.closeReasons.map(([reason]) => reason).sort();
  if ([...closeFilter.options].slice(1).map(option => option.value).join() !== closeReasons.join()) {
    closeFilter.replaceChildren(new Option('All reasons', 'all'), ...closeReasons.map(reason => new Option(reason, reason)));
    closeFilter.value = closeReasons.includes(selectedReason) ? selectedReason : 'all';
  }
  $('orderFilters').hidden = tab !== 'attempts';
  filtered = tab === 'attempts' ? filterPositions(attempts, $('filterPosition').value, closeFilter.value) : signals;
  table(filtered);
  if (selectedAttempt) {
    const selected = attempts.find(row => attemptKey(row) === selectedAttempt);
    if (selected) details(selected);
  }
}

function reset() { limit = 20; selectedAttempt = null; $('detail').hidden = true; render(); }
$('filterTime').addEventListener('change',reset);
$('filterVenue').addEventListener('change',reset);
$('filterMode').addEventListener('change',reset);
$('filterSymbol').addEventListener('change',reset);
$('filterStrategy').addEventListener('change',reset);
$('filterPosition').addEventListener('change',reset);
$('filterCloseReason').addEventListener('change',reset);
for (const button of document.querySelectorAll('[data-tab]')) {
  button.addEventListener('click',() => {
    tab = button.dataset.tab;
    for (const item of document.querySelectorAll('[data-tab]')) item.setAttribute('aria-pressed',String(item === button));
    reset();
  });
}
$('more').addEventListener('click',() => { limit += 20; table(filtered); });
function inspectRow(event) {
  const row = event.target.closest('tr[data-index]');
  if (row) details(filtered[Number(row.dataset.index)]);
}
$('tableBody').addEventListener('click',inspectRow);
$('tableBody').addEventListener('keydown',event => {
  if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); inspectRow(event); }
});
$('chart').addEventListener('click',event => {
  const near = dots.map(dot => [Math.hypot(dot.x-event.offsetX,dot.y-event.offsetY),dot.row])
    .reduce((best,next) => next[0] < best[0] ? next : best,[Infinity,null]);
  if (near[0] <= 15) { details(near[1]); $('detail').scrollIntoView({ block:'nearest' }); }
});
new ResizeObserver(draw).observe($('chart'));
const poll = async () => {
  try {
    const response = await fetch('/api/snapshot',{ signal: AbortSignal.timeout(3500) });
    if (!response.ok) throw Error('snapshot unavailable');
    snapshot = await response.json();
    disconnected = false;
    render();
  } catch { disconnected = true; status(snapshot?.sessions[0]); }
  setTimeout(poll,4000);
};
poll();
