export function positionOpened(row) {
  return row.fillPriceVerified === true || Boolean(row.positionId) || row.status === 'filled' || row.status === 'closed';
}

export function positionClosed(row) {
  return positionOpened(row) && (row.flatConfirmed === true || row.status === 'closed');
}

export function closeReasonLabel(reason, group = false) {
  if (typeof reason !== 'string' || !reason) return 'Unknown';
  const stop = /^stop_loss(?:_(\d+)bps)?$/.exec(reason);
  if (stop) return group || !stop[1] ? 'Stop loss' : 'Stop loss (' + stop[1] + ' bps)';
  const labels = {
    opposite_gap: 'Reverse gap',
    maximum_hold: 'Maximum hold',
    operator_stop: 'Operator stop',
    manual_close: 'Manually closed',
    close_source_unverified: 'Close source unverified',
    venue_position_closed: 'Closed at venue',
    venue_stop_unverified: 'Stop could not be verified',
    entry_residual_after_venue_close: 'Residual after venue close',
    price_unavailable: 'Exit price unavailable',
    liquidation: 'Liquidation',
  };
  return Object.hasOwn(labels, reason) ? labels[reason] : reason.replaceAll('_', ' ').replace(/^./, c => c.toUpperCase());
}

function tally(rows, key) {
  const result = new Map();
  for (const row of rows) {
    const label = key(row);
    result.set(label, (result.get(label) ?? 0) + 1);
  }
  return [...result].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

export function positionStats(attempts) {
  const closed = attempts.filter(positionClosed);
  const outcome = tally(attempts, row => {
    if (positionOpened(row)) return 'Position opened';
    if (row.status?.startsWith('simulated')) return 'Simulated';
    switch (row.status) {
      case 'unfilled': return 'No fill';
      case 'rejected': return 'Rejected';
      case 'skipped': return 'Skipped';
      case 'unknown': return 'Unresolved';
      default: return 'Pending or unknown';
    }
  });
  const closeReasons = tally(closed, row => closeReasonLabel(row.closeReason, true));
  const pnl = tally(closed, row => {
    const value = row.economics?.netUsdt;
    return !Number.isFinite(value) ? 'P&L unavailable' : value > 0 ? 'Profit' : value < 0 ? 'Loss' : 'Break-even';
  });
  const latencies = attempts.map(row => row.signalToAckMs).filter(ms => Number.isFinite(ms) && ms >= 0);
  const limits = [0, 50, 100, 200, 500, Infinity];
  const labels = ['Under 50 ms', '50–99 ms', '100–199 ms', '200–499 ms', '500 ms or more'];
  const latency = labels.map((label, i) => [label, latencies.filter(ms => ms >= limits[i] && ms < limits[i + 1]).length]);
  return { outcome, closeReasons, pnl, latency, attempts: attempts.length, closed: closed.length, acked: latencies.length };
}

export function filterPositions(rows, status, closeReason) {
  return rows.filter(row => {
    if (closeReason !== 'all' && (!positionClosed(row) || closeReasonLabel(row.closeReason, true) !== closeReason)) return false;
    if (status === 'opened') return positionOpened(row);
    if (status === 'closed') return positionClosed(row);
    return true;
  });
}

const locale = new Intl.NumberFormat('en-US');
const percent = new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 1 });

export function renderPositionStats(target, stats) {
  const cards = [
    ['Close reasons', stats.closed, 'closed positions', stats.closeReasons],
    ['Order outcomes', stats.attempts, 'entry records', stats.outcome],
    ['Net position results', stats.closed, 'closed positions · after fees', stats.pnl],
    ['Signal → acknowledgment', stats.acked, 'acknowledged orders with timings', stats.latency],
  ];
  target.replaceChildren(...cards.map(([label, total, unit, rows]) => {
    const card = document.createElement('article');
    card.className = 'panel distribution-card';
    const title = document.createElement('h3');
    title.textContent = label;
    const caption = document.createElement('p');
    caption.textContent = locale.format(total) + ' ' + unit;
    card.append(title, caption);
    if (!total) return card;
    const list = document.createElement('ul');
    for (const [name, count] of rows) {
      const row = document.createElement('li');
      const nameCell = document.createElement('span');
      nameCell.textContent = name;
      const value = document.createElement('span');
      value.textContent = locale.format(count) + ' · ' + percent.format(count / total);
      const bar = document.createElement('span');
      bar.className = 'distribution-bar';
      bar.style.setProperty('--share', (100 * count / total) + '%');
      bar.setAttribute('aria-hidden', 'true');
      row.append(nameCell, value, bar);
      list.append(row);
    }
    card.append(list);
    return card;
  }));
}
