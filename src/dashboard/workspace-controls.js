// Additional dashboard controls. All mutations require an explicit click;
// rendering and polling only read status. Live execution still uses Start.
const node = id => document.getElementById(id);
const hourMs = 3_600_000;
const tokyoTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Tokyo', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit',
});
const tokyoHour = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Tokyo', hour: '2-digit', hourCycle: 'h23' });
const finiteTime = value => Number.isFinite(value) && Math.abs(value) <= 8.64e15;
const tokyo = value => finiteTime(value) ? tokyoTime.format(value) + ' JST' : '—';
const money = value => Number.isFinite(value) ? (value > 0 ? '+' : '') + value.toFixed(2) + ' USDT' : '—';
let mounted = false;
let paperBusy = false;
let paperError = '';
let lastPaperState = null;

export function paperStartPayload(notionalUsdt, feePercent) {
  if (!Number.isFinite(notionalUsdt) || notionalUsdt < 1 || notionalUsdt > 100000 ||
      !Number.isFinite(feePercent) || feePercent < 0 || feePercent > 1) {
    throw new Error('Enter a trade notional from 1 to 100,000 USDT and a fee from 0% to 1%.');
  }
  return { action: 'start', notionalUsdt, feeRate: feePercent / 100, durationHours: 3 };
}

export function hourlyPreview(status) {
  if (!finiteTime(status?.cycleStart) || !finiteTime(status?.cycleEnd) ||
      status.cycleEnd - status.cycleStart !== 24 * hourMs || !Array.isArray(status.windows)) return [];
  const slots = [];
  for (let index = 0; index < 24; index++) {
    const start = status.cycleStart + index * hourMs;
    const matching = status.windows.filter(window => finiteTime(window.start) && finiteTime(window.end) &&
      window.start <= start && window.end >= start + hourMs && typeof window.active === 'boolean');
    if (matching.length !== 1) return [];
    slots.push({ start, end: start + hourMs, active: matching[0].active });
  }
  return slots;
}

export function latestMarginReading(sessions, { accountKey = null, switching = false } = {}) {
  if (switching) return null;
  return (sessions ?? []).reduce((latest, session) => {
    if (accountKey && session.accountKey !== accountKey) return latest;
    if (session.mixedAccounts) return latest;
    const reading = session.marginBalance;
    return reading && Number.isFinite(reading.usdt) && finiteTime(reading.at) &&
      (!latest || reading.at > latest.at) ? reading : latest;
  }, null);
}

function text(id, value) { const target = node(id); if (target) target.textContent = value; }
function disable(id, value) { const target = node(id); if (target) target.disabled = value; }

export function renderWorkspaceControls(state, { pending = false } = {}) {
  if (!node('accountPanel')) return;
  const account = state?.accountSwitch;
  disable('switchAccount', pending || account?.canSwitch !== true);
  disable('confirmAccountLogin', pending || account?.canConfirm !== true);
  node('confirmAccountLogin').hidden = account?.canConfirm !== true;
  text('accountSwitchStatus', account?.status ?? 'Account controls unavailable.');

  const hours = state?.randomEntryHours;
  const allowed = state?.canSetHours === true && !pending;
  disable('enableRandomHours', !allowed || (hours?.enabled === true && state.entrySchedule?.overridden !== true));
  disable('boostRandomHours', !allowed);
  disable('disableRandomHours', !allowed || hours?.enabled !== true);
  text('boostRandomHours', state?.canStop ? 'Active for the next 3 hours' : '3 active hours on next Start');
  let label = 'Randomized-hours status unavailable.';
  if (hours?.state === 'disabled' || hours?.enabled === false) label = 'Using the saved daily schedule. Randomized hours are off.';
  else if (hours?.state === 'pending_start' || hours?.started === false) label = 'Ready: the first 3 active hours begin with the next live Start.';
  else if (hours?.boostActive) label = 'Scheduled continuous-active period until ' + tokyo(hours.boostUntil) + '.';
  else if (hours?.enabled) label = 'Current 24-hour draw: 20 active hours and 4 idle hours.';
  if (state?.entrySchedule?.overridden) label += state.entrySchedule.active
    ? ' Manual Active is currently applied.' : ' Manual Idle currently blocks new entries.';
  if (hours?.started && state?.entrySchedule?.nextAt != null) label += ' Next entry-state change: ' + tokyo(state.entrySchedule.nextAt) + '.';
  if (hours?.started && state?.canStop !== true) label += ' This schedule does not start a stopped bot.';
  text('randomHoursStatus', label);
  const preview = node('randomHoursPreview');
  preview.replaceChildren();
  const slots = hours?.enabled ? hourlyPreview(hours) : [];
  preview.hidden = slots.length === 0;
  const now = Date.now();
  for (const slot of slots) {
    const cell = document.createElement('span');
    cell.dataset.active = String(slot.active);
    cell.dataset.current = String(now >= slot.start && now < slot.end);
    cell.textContent = tokyoHour.format(slot.start);
    cell.title = tokyo(slot.start) + ' – ' + tokyo(slot.end) + ' · ' + (slot.active ? 'Scheduled active hour' : 'Scheduled idle hour');
    preview.append(cell);
  }
  const idle = hours?.enabled && Array.isArray(hours.windows) ? hours.windows.filter(window => window.active === false) : [];
  text('randomHoursWindows', idle.length
    ? 'Idle windows: ' + idle.map(window => tokyo(window.start) + ' – ' + tokyo(window.end)).join(' · ')
    : hours?.enabled ? 'The first daily draw appears when the plan starts.' : '');
}

export function workspaceControlsUnavailable() {
  if (!node('accountPanel')) return;
  for (const id of ['switchAccount', 'confirmAccountLogin', 'enableRandomHours', 'boostRandomHours', 'disableRandomHours']) disable(id, true);
  text('accountSwitchStatus', 'Account controls unavailable.');
  text('randomHoursStatus', 'Schedule status unavailable.');
}

function renderPaper(state) {
  lastPaperState = state;
  const report = state?.report ?? state?.status;
  const data = report && typeof report === 'object' ? report : null;
  disable('startPaperComparison', paperBusy || state?.canStart !== true);
  disable('stopPaperComparison', paperBusy || state?.canStop !== true);
  for (const id of ['paperNotional', 'paperFeePercent']) disable(id, paperBusy || state?.running === true);
  const phase = data?.state;
  const phaseText = {
    collecting: 'Paper comparison is collecting public market data. New entries end at ' + tokyo(data?.entryDeadlineAt) + '.',
    draining: 'New paper entries have stopped. Waiting for simulated positions to finish normal management.',
    completed: 'Paper comparison completed at ' + tokyo(data?.finishedAt) + '.',
    incomplete: 'Paper comparison is incomplete; unresolved positions are not counted as closed profits.',
    no_data: 'No usable public quotes were observed. There is no performance result.',
    starting: 'Connecting to public market feeds…',
    failed: 'Paper comparison could not start. Check the local paper log.',
  };
  text('paperComparisonStatus', paperError || state?.message || phaseText[phase] ||
    (state?.running ? 'Paper comparison is starting…' : 'Ready for a 3-hour paper comparison.'));
  const hasData = finiteTime(data?.feed?.firstUsableAt);
  for (const [key, valueId, countId] of [
    ['withScheduled', 'paperWithScheduled', 'paperWithScheduledTrades'],
    ['gapOnly', 'paperGapOnly', 'paperGapOnlyTrades'],
  ]) {
    const arm = data?.arms?.[key];
    text(valueId, hasData ? money(arm?.netAfterFeesUsdt) : '—');
    text(countId, arm ? `${arm.tradeCount ?? 0} closed trades${arm.openPosition ? ' · position still open' : ''}` : 'No result yet');
  }
  text('paperDifference', hasData ? money(data?.comparison?.differenceAfterFeesUsdt) : '—');
  const winner = data?.comparison?.winner;
  text('paperComparisonVerdict', !hasData ? 'Waiting for observed data' :
    ['incomplete', 'failed'].includes(phase) ? 'No completed comparison: data or exits were incomplete' :
    data?.comparison?.complete !== true ? 'Provisional: open trades may change the result' :
    winner === 'withScheduled' ? 'Scheduled + gap ahead in this sample' :
    winner === 'gapOnly' ? 'Gap only ahead in this sample' :
    winner === 'tie' ? 'Equal in this sample' : 'No scheduled trade observed; no conclusion');
  if (data?.config) text('paperComparisonAssumptions',
    `Same ${data.config.notionalUsdt} USDT notional budget per trade; assumed fee ${(data.config.feeRate * 100).toFixed(3)}% per side. ` +
    'Visible-depth simulated fills; funding and real execution latency are excluded. Results describe this sample. No real orders are placed.');
  const link = node('paperReportLink');
  const path = state?.downloadUrl;
  const validDownload = typeof path === 'string' && /^\/api\/paper-comparison\/(?:report|download)(?:\.json|\.txt)?$/.test(path);
  link.hidden = !validDownload;
  if (validDownload) { link.href = path; link.setAttribute('download', 'paper-comparison-report.json'); }
  else link.removeAttribute('href');

  const experiment = data?.lossExperiment;
  disable('startPaperLossExperiment', paperBusy || !state?.running || phase !== 'collecting' || Boolean(experiment?.openPosition));
  disable('paperLossBalance', paperBusy || Boolean(experiment?.openPosition));
  text('paperLossStatus', experiment?.openPosition
    ? `Paper BTC position open. Loss-close trigger: ${experiment.openPosition.lossTargetUsdt?.toFixed(2) ?? '—'} USDT. Deadline: ${tokyo(experiment.openPosition.deadlineAt)}.`
    : experiment?.tradeCount ? 'Paper experiment closed: ' + money(experiment.netAfterFeesUsdt) + ' after assumed fees.'
    : 'Start the paper comparison to receive public market data first.');
}

async function refreshPaper() {
  try {
    const response = await fetch('/api/paper-comparison', { signal: AbortSignal.timeout(5000), cache: 'no-store' });
    if (!response.ok) throw new Error('Paper status unavailable');
    renderPaper(await response.json());
  } catch {
    disable('startPaperComparison', true); disable('stopPaperComparison', true); disable('startPaperLossExperiment', true);
    text('paperComparisonStatus', 'Paper comparison status unavailable.');
  }
}

async function paperAction(payload) {
  if (paperBusy) return;
  paperBusy = true; paperError = '';
  renderPaper(lastPaperState);
  try {
    const response = await fetch('/api/paper-comparison', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-LBank-Action': 'paper-' + payload.action },
      body: JSON.stringify(payload) });
    const result = await response.json();
    if (!response.ok) throw new Error(typeof result.message === 'string' ? result.message :
      typeof result.status === 'string' ? result.status : 'Paper request was rejected.');
  } catch (error) { paperError = error.message || 'Could not send the paper request.'; }
  finally { paperBusy = false; await refreshPaper(); }
}

export function mountWorkspaceControls({ sendAction }) {
  if (mounted || !node('accountPanel')) return;
  mounted = true;
  for (const [id, action] of [['switchAccount', 'switch-account'], ['confirmAccountLogin', 'confirm-account-login'],
    ['enableRandomHours', 'random-hours-enable'], ['boostRandomHours', 'random-hours-boost'],
    ['disableRandomHours', 'random-hours-disable']]) {
    node(id).addEventListener('click', () => void sendAction(action));
  }
  node('paperComparisonForm').addEventListener('submit', event => {
    event.preventDefault();
    try { void paperAction(paperStartPayload(node('paperNotional').valueAsNumber, node('paperFeePercent').valueAsNumber)); }
    catch (error) { paperError = error.message; renderPaper(lastPaperState); }
  });
  node('stopPaperComparison').addEventListener('click', () => void paperAction({ action: 'stop' }));
  node('paperLossForm').addEventListener('submit', event => {
    event.preventDefault();
    const balanceUsdt = node('paperLossBalance').valueAsNumber;
    if (!Number.isFinite(balanceUsdt) || balanceUsdt < 1 || balanceUsdt > 100000) return;
    void paperAction({ action: 'loss-experiment', balanceUsdt, symbol: 'BTCUSDT' });
  });
  const poll = async () => { await refreshPaper(); setTimeout(poll, 4000); };
  void poll();
}
