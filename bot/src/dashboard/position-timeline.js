const panels = new Map();

function element(tag, text) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  return node;
}

function timeLabel(time, precision) {
  const value = new Date(time).toISOString();
  if (precision === 'second') return value.slice(11, 19) + '.xxx';
  return (precision === 'approximate' ? '≈' : '') + value.slice(11, 23);
}

function value(number, suffix = '') {
  return Number.isFinite(number) ? String(number) + suffix : '—';
}

function notesFor(timeline) {
  const parts = [];
  if (timeline.pending) parts.push(element('p', 'Collecting exchange records…'));
  if (timeline.gapRange) {
    const [low, high] = timeline.gapRange;
    parts.push(element('p', 'Sampled entry gap of ' + low.toFixed(2) + ' to ' + high.toFixed(2) + ' bps'));
  }
  for (const note of timeline.notes ?? []) parts.push(element('p', note));
  if (!timeline.rows?.length && !timeline.pending) parts.push(element('p', 'Timeline unavailable for this position.'));
  return parts;
}

function tradeTable(events) {
  const table = element('table');
  const headings = element('tr');
  for (const label of ['Time (UTC)', 'Source', 'Event', 'Binance', 'Bitunix', 'Gap']) {
    const cell = element('th', label);
    cell.scope = 'col';
    headings.append(cell);
  }
  const thead = element('thead');
  thead.append(headings);
  const rows = element('tbody');
  for (const row of events) {
    const tr = element('tr');
    if (row.source !== 'Binance print') tr.className = 'position-timeline-event';
    const time = element('td', timeLabel(row.time, row.precision));
    time.title = new Date(row.time).toISOString();
    tr.append(time);
    const detail = [row.event, row.detail, Number.isFinite(row.quantity) ? 'qty ' + row.quantity : null].filter(Boolean).join(' · ');
    const gap = Number.isFinite(row.gapBps) ? row.gapBps.toFixed(2) + ' bps' : '—';
    for (const field of [row.source, detail, value(row.binance), value(row.bitunix), gap]) tr.append(element('td', field));
    rows.append(tr);
  }
  table.append(thead, rows);
  return table;
}

export function positionTimelinePanel(row) {
  const id = String(row.positionId);
  if (panels.has(id)) return panels.get(id);
  const details = element('details');
  details.className = 'position-timeline';
  const summary = element('summary', 'Millisecond timeline');
  const notes = element('div');
  const controls = element('div');
  controls.className = 'position-timeline-controls';
  controls.setAttribute('role', 'group');
  controls.setAttribute('aria-label', 'Timeline rows');
  controls.hidden = true;
  const scroll = element('div');
  scroll.className = 'position-timeline-scroll';
  scroll.tabIndex = 0;
  scroll.setAttribute('aria-label', 'Position timeline');
  scroll.hidden = true;
  const buttons = [element('button', 'Key events'), element('button', 'All prints')];
  for (const button of buttons) button.type = 'button';
  controls.append(...buttons);
  details.append(summary, notes, controls, scroll);
  panels.set(id, details);
  let requested = false;
  let timeline;
  let mode = 0;
  const offsets = [{ top: 0, left: 0 }, { top: 0, left: 0 }];
  function rememberScroll() {
    if (!scroll.hidden) offsets[mode] = { top: scroll.scrollTop, left: scroll.scrollLeft };
  }
  function renderRows() {
    const rows = timeline?.rows ?? [];
    const events = mode ? rows : rows.filter(row => row.source !== 'Binance print');
    controls.hidden = !rows.some(row => row.source === 'Binance print');
    buttons.forEach((button, index) => button.setAttribute('aria-pressed', String(index === mode)));
    scroll.hidden = !events.length;
    scroll.replaceChildren(...(events.length ? [tradeTable(events)] : []));
    scroll.scrollTop = offsets[mode].top;
    scroll.scrollLeft = offsets[mode].left;
  }
  buttons.forEach((button, index) => button.addEventListener('click', () => {
    if (index === mode) return;
    rememberScroll();
    mode = index;
    renderRows();
  }));
  async function load() {
    try {
      const response = await fetch('/api/position-timeline/' + encodeURIComponent(id), { signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw Error('unavailable');
      const next = await response.json();
      rememberScroll();
      timeline = next;
      notes.replaceChildren(...notesFor(timeline));
      renderRows();
      if (timeline.pending) setTimeout(() => {
        if (details.open && details.isConnected) void load();
        else requested = false;
      }, 2500);
    } catch {
      const retry = element('button', 'Retry timeline');
      retry.type = 'button';
      retry.addEventListener('click', load, { once: true });
      notes.replaceChildren(element('p', 'Could not load the timeline.'), retry);
    }
  }
  details.addEventListener('toggle', () => {
    if (!details.open || requested) return;
    requested = true;
    notes.replaceChildren(element('p', 'Loading timeline…'));
    void load();
  });
  return details;
}
