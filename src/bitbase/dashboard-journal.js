const byId = id => document.getElementById(id);
const asPair = value => value?.replace('_', '').toUpperCase() ?? '—';
const number = value => Number.isFinite(value) ? value.toLocaleString('en-US', { maximumFractionDigits: 10 }) : '—';
const utc = value => Number.isFinite(value) ? new Date(value).toISOString().replace('T', ' ').slice(0, 23) : '—';
const ms = value => Number.isFinite(value) ? value.toFixed(1) + ' ms' : '—';
const readable = value => value?.replaceAll('_', ' ') ?? '—';
let snapshot = { orders: [], candidates: [] };
let tab = 'orders';
let selected = null;

function cell(row, value) {
  row.insertCell().textContent = value;
}

function details(order) {
  const pane = byId('journalDetails');
  pane.hidden = !order;
  if (!order) { pane.replaceChildren(); return; }
  const heading = document.createElement('h3');
  heading.textContent = asPair(order.symbol) + ' · ' + order.status;
  const identity = document.createElement('p');
  identity.textContent = 'Bitbase order ' + (order.orderId ?? '—');
  const summary = document.createElement('dl');
  const rows = [
    ['Acknowledged (UTC)', utc(order.ackAt)],
    ['Dispatch to acknowledgement', ms(order.ackMs)],
    ['Cancel requested (UTC)', utc(order.cancelAt)],
    ['Cancel acknowledged (UTC)', utc(order.cancelAckAt)],
    ['Average entry fill price', number(order.fillPrice)],
    ['Entry margin budget (USDT)', number(order.marginBudget)],
    ['Estimated initial margin (USDT)', number(order.estimatedMargin)],
    ['Sizing leverage', Number.isFinite(order.leverage) ? order.leverage + '×' : '—'],
    ['Venue order update (UTC)', utc(order.venueUpdatedAt)],
    ['Verified flat (UTC)', utc(order.flatAt)],
    ['Close reason', readable(order.closeReason)],
    ['Browser handoff', ms(order.wire?.transportToRequestObservedMs)],
    ['Chrome request to send', ms(order.wire?.requestToHttpSendMs)],
    ['HTTP send to first header', ms(order.wire?.httpSendEndToFirstHeaderMs)],
  ];
  for (const [label, value] of rows) {
    const dt = document.createElement('dt'), dd = document.createElement('dd');
    dt.textContent = label;
    dd.textContent = value;
    summary.append(dt, dd);
  }
  const timeline = document.createElement('table');
  const head = timeline.createTHead().insertRow();
  for (const name of ['Time (UTC)', 'Event', 'Result']) {
    const th = document.createElement('th');
    th.scope = 'col';
    th.textContent = name;
    head.append(th);
  }
  const body = timeline.createTBody();
  for (const event of order.timeline) {
    const row = body.insertRow();
    cell(row, utc(event.at));
    cell(row, event.label);
    cell(row, readable(event.reason));
  }
  const scroll = document.createElement('div');
  scroll.className = 'scroll position-timeline';
  scroll.append(timeline);
  pane.replaceChildren(heading, identity, summary, scroll);
}

function render() {
  const pair = byId('journalPair').value.replaceAll('_', '').trim().toUpperCase();
  const status = byId('journalStatus').value;
  const orders = tab === 'orders';
  byId('ordersTab').setAttribute('aria-pressed', String(orders));
  byId('signalsTab').setAttribute('aria-pressed', String(!orders));
  byId('journalStatusLabel').hidden = !orders;
  const columns = orders ? ['Entry attempt (UTC)', 'Pair', 'Side', 'Status', 'Limit price', 'Filled / requested',
    'Average fill', 'Acknowledged (UTC)', 'Close reason'] : ['Signal (UTC)', 'Pair', 'Side', 'Entry gap (bps)',
    'Limit price', 'Contracts'];
  const headings = document.createElement('tr');
  for (const name of columns) {
    const th = document.createElement('th');
    th.scope = 'col';
    th.textContent = name;
    headings.append(th);
  }
  byId('journalColumns').replaceChildren(headings);
  const records = (orders ? snapshot.orders : snapshot.candidates).filter(row => {
    if (pair && !asPair(row.symbol).includes(pair)) return false;
    if (!orders || status === 'all') return true;
    if (status === 'fills') return row.filled > 0;
    if (status === 'closed') return row.status === 'Closed';
    return row.status === 'Unfilled';
  });
  const body = document.createDocumentFragment();
  for (const item of records.slice(0, 100)) {
    const row = document.createElement('tr');
    cell(row, utc(item.at));
    if (orders) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'pair';
      button.textContent = asPair(item.symbol);
      button.setAttribute('aria-expanded', String(selected === item.key));
      button.addEventListener('click', () => {
        selected = selected === item.key ? null : item.key;
        render();
        if (selected !== null) byId('journalDetails').scrollIntoView({ block: 'nearest' });
      });
      row.insertCell().append(button);
    } else cell(row, asPair(item.symbol));
    cell(row, item.side?.toUpperCase() ?? '—');
    if (orders) {
      for (const value of [item.status, number(item.limitPrice), number(item.filled) + ' / ' + number(item.requested),
        number(item.fillPrice), utc(item.ackAt), readable(item.closeReason)]) cell(row, value);
    } else {
      for (const value of [number(item.gapBps), number(item.price), number(item.size?.quantity)]) cell(row, value);
    }
    body.append(row);
  }
  if (!records.length) {
    const row = document.createElement('tr');
    const empty = row.insertCell();
    empty.colSpan = columns.length;
    empty.textContent = orders ? 'No matching order attempts' : 'No matching entry candidates this session';
    body.append(row);
  }
  byId('journalRows').replaceChildren(body);
  details(orders ? records.find(item => item.key === selected) : null);
}

for (const id of ['journalPair', 'journalStatus']) byId(id).addEventListener('input', render);
byId('ordersTab').addEventListener('click', () => { tab = 'orders'; render(); });
byId('signalsTab').addEventListener('click', () => { tab = 'signals'; render(); });

async function refreshJournal() {
  try {
    const response = await fetch('/api/journal', { signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw Error('Journal unavailable');
    snapshot = await response.json();
    byId('journalHint').textContent = snapshot.truncatedTail ? 'Newest first · Journal has incomplete records' : 'Newest first · UTC';
    render();
  } catch {
    byId('journalHint').textContent = 'Journal refresh failed';
  } finally {
    setTimeout(refreshJournal, 4000);
  }
}

void refreshJournal();
