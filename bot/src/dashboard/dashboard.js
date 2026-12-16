function detailTimeline(row){const section=document.createElement('section');section.append(positionTimeline(row.timeline));if(row.venue?.toLowerCase()==='bitunix'&&row.flatConfirmed&&row.fillPriceVerified&&row.positionId)section.append(positionTimelinePanel(row));return section;}
import { positionTimelinePanel } from './position-timeline.js';
import { dailyMinuteStates, toggleDailyHour } from './daily-entry-schedule.js';
import { closeReasonLabel, filterPositions, positionClosed, positionOpened, positionStats, renderPositionStats } from './position-stats.js';
function groupEntryAttempts(rows) {
 const groups=new Map();
 for(const row of rows){const key=JSON.stringify([row.session,row.signalId??row.entryClientOrderId??row.at,row.symbol]);if(!groups.has(key))groups.set(key,[]);groups.get(key).push(row);}
 return [...groups.values()].map(attempts=>{
  attempts.sort((a,b)=>(a.attemptNumber??1)-(b.attemptNumber??1)||a.at-b.at);
  const chosen=attempts.findLast(r=>closedPosition(r))??attempts.findLast(r=>r.opened)??attempts.at(-1);
  const seen=new Set(),timeline=[];
  for(const attempt of attempts)for(const event of attempt.timeline??[]){const key=event.at+'/'+event.label;if(seen.has(key))continue;seen.add(key);timeline.push({...event,label:'Try '+(attempt.attemptNumber??1)+' · '+event.label});}
  return {...chosen,at:Math.min(...attempts.map(r=>r.at)),grouped:true,attempts,attemptCount:attempts.length,opened:attempts.some(r=>r.opened),timeline:timeline.sort((a,b)=>a.at-b.at)};
 }).sort((a,b)=>b.at-a.at);
}
function appendAttemptPrices(panel,attempt) {
 const key=attempt.entryClientOrderId??attempt.priceWindowId??attempt.signalId;
 if([...panel.querySelectorAll('[data-attempt-prices]')].some(el=>el.dataset.attemptPrices===String(key)))return;
 const section=document.createElement('section');section.dataset.attemptPrices=String(key);section.className='attempt-prices';
 const heading=document.createElement('h4');heading.textContent='Try '+(attempt.attemptNumber??1)+' · '+attempt.status+' · Price recording';section.append(heading);
 const content=document.createElement('p');content.textContent='Loading recorded prices…';section.append(content);panel.append(section);
 loadAttemptPrices(section,attempt,content);
}

function eventTone(label='') {
  if(/detected|signal triggered/i.test(label))return ['signal','◆ SIGNAL'];
  if(/dispatched|submission recorded/i.test(label))return ['dispatch','➜ SENT'];
  if(/acknowledged/i.test(label))return ['ack','✓ ACK'];
  if(/fill|managing the open/i.test(label))return ['fill','● FILL'];
  if(/cancel/i.test(label))return ['cancel','× CANCEL'];
  if(/stop|closed|flat|exit/i.test(label))return ['exit','■ EXIT'];
  return ['quote','· UPDATE'];
}
function priceTable(data,order) {
  const records=[...data.rows].sort((a,b)=>a.receiptMs-b.receiptMs);
  const samples=distributedPrices(data).map(x=>({...x,marker:null}));
  const markers=[{at:data.anchor,label:order.attemptNumber>1?'Retry entry decision.':'Bot detected the signal.',marker:'signal'}];
  if(order.triggerMode==='lbank_cycle'&&Number.isFinite(order.measurementStartAt)&&order.measurementStartAt>=data.start)markers.push({at:order.measurementStartAt,label:'LBank cycle starts · Binance baseline '+order.baselinePrice,marker:'baseline'});
  for(const event of order.timeline??[]){if(event.at<data.start||event.at>data.end||event.precision==='venue second')continue;
    if(/^(Entry order dispatched|Order submission recorded|(?:LBank|Bitbase) acknowledged|Bot confirmed the entry fill)/.test(event.label))markers.push({at:event.at,label:event.label,marker:eventTone(event.label)[0]});}
  let index=0,binance=null,lbank=null;
  const venue = order.venue ?? 'LBank';
  for(const marker of markers.sort((a,b)=>a.at-b.at)){while(index<records.length&&records[index].receiptMs<=marker.at){const r=records[index++];if(r.venue==='binance')binance=r;if(r.venue===venue.toLowerCase())lbank=r;}samples.push({...marker,binance,lbank});}
  samples.sort((a,b)=>a.at-b.at);
  const table=document.createElement('table');table.dataset.priceSamples='true';table.className='price-tape';const head=table.createTHead().insertRow();
  for(const label of ['UTC · received','Δ signal','Binance trade','Move',venue+' bid / ask','Quote age','Gap vs trade','Observation']){const th=document.createElement('th');th.textContent=label;head.append(th);}
  const body=table.createTBody();let previousB=null,previousL=null;
  const direction=(value,previous)=>previous==null||value==null?['','']:value>previous?['price-up','↑']:value<previous?['price-down','↓']:['price-flat','→'];
  for(const sample of samples){const tr=body.insertRow();if(sample.marker)tr.className='tape-event tape-'+sample.marker;
    const b=sample.binance,l=sample.lbank;const [bc,ba]=direction(b?.price,previousB);const [lc,la]=direction(l?(l.bid+l.ask)/2:null,previousL);
    tr.insertCell().textContent=new Date(sample.at).toISOString().slice(11,23);
    const offset=sample.at-data.anchor;tr.insertCell().textContent=(offset>=0?'+':'')+Math.round(offset)+' ms';
    const bp=tr.insertCell();bp.className=bc;bp.textContent=b?ba+' '+b.price:'—';
    const move=tr.insertCell();move.className=bc;move.textContent=b&&previousB?((b.price/previousB-1)*10000).toFixed(2)+' bps':'—';
    const lp=tr.insertCell();lp.className=lc;lp.textContent=l?la+' '+l.bid+' / '+l.ask:'—';
    const ages=tr.insertCell();ages.textContent=(b?Math.round(sample.at-b.receiptMs):'—')+' / '+(l?Math.round(sample.at-l.receiptMs):'—')+' ms';if((b&&sample.at-b.receiptMs>100)||(l&&sample.at-l.receiptMs>(venue==='Bitbase'?2000:500)))ages.className='quote-aged';
    const gap=b&&l?(order.side==='sell'?l.bid/b.price-1:b.price/l.ask-1)*10000:null;tr.insertCell().textContent=gap==null?'—':gap.toFixed(2)+' bps';
    const observation=tr.insertCell();if(sample.marker){const badge=document.createElement('strong');badge.className='event-badge '+sample.marker;badge.textContent=sample.marker==='baseline'?'◆ BASELINE':sample.marker==='signal'?(order.attemptNumber>1?'◆ RETRY':'◆ SIGNAL'):eventTone(sample.label)[1];observation.append(badge);const text=document.createElement('span');text.textContent=sample.label;observation.append(text);}else observation.textContent=sample.label.replace('Binance sample','Binance observation').replace('Venue book change','◆ '+venue+' book update');
    if(b)previousB=b.price;if(l)previousL=(l.bid+l.ask)/2;
  }
  return table;
}

function distributedPrices(data) {
  const rows=[...data.rows].filter(r=>Number.isFinite(r.receiptMs)).sort((a,b)=>a.receiptMs-b.receiptMs);
  const trades=rows.filter(r=>r.venue==='binance'&&Number.isFinite(r.price));
  const chosen=new Map();const add=(r,label)=>{if(!r)return;const labels=chosen.get(r)??[];if(!labels.includes(label))labels.push(label);chosen.set(r,labels);};
  if(trades.length){
    let index=0;
    const pointCount=Math.max(2,Math.round((data.end-data.start)*30/2000));
    for(let i=0;i<pointCount;i++){const target=data.start+(data.end-data.start)*i/(pointCount-1);while(index+1<trades.length&&Math.abs(trades[index+1].receiptMs-target)<=Math.abs(trades[index].receiptMs-target))index++;add(trades[index],'Binance sample');}
    add(trades.reduce((a,b)=>a.price<=b.price?a:b),'Binance low');add(trades.reduce((a,b)=>a.price>=b.price?a:b),'Binance high');
    add(trades.reduce((a,b)=>Math.abs(a.receiptMs-data.anchor)<=Math.abs(b.receiptMs-data.anchor)?a:b),'Near signal');
  }
  for(const r of rows)if(r.venue!=='binance')add(r,'Venue book change');
  const result=[];let binance=null,lbank=null;
  for(const r of rows){if(r.venue==='binance'&&Number.isFinite(r.price))binance=r;if(r.venue!=='binance')lbank=r;if(chosen.has(r))result.push({at:r.receiptMs,binance,lbank,label:chosen.get(r).join(' · ')});}
  return result;
}

const $ = id => document.getElementById(id);
const managedVenue = document.body.dataset.tradingVenue ?? 'LBank';
const isBitbase = managedVenue === 'Bitbase';
const runnerEndpoint = isBitbase ? '/api/bitbase-runner' : '/api/lbank-runner';
const count = new Intl.NumberFormat('en-US');
const time = new Intl.DateTimeFormat('en-GB', {
  month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: 'UTC',
});
const format = (value, suffix = '', digits = 1) => Number.isFinite(value) ? value.toFixed(digits) + suffix : '—';
const date = value => Number.isFinite(value) ? time.format(value) : '—';
const utcClock = value => new Date(value).toISOString().slice(11,19);
const entrySource = row => (row.source === 'scheduled'||row.strategy === 'scheduled')
  ? 'Scheduled' + (row.orderKind ? ' · ' + ({ market: 'Market', ioc: 'IOC limit', gtc: 'GTC limit' }[row.orderKind] ?? row.orderKind) : '')
  : row.source === 'binance_jump' ? 'Binance jump' : 'Gap signal';
let currentLbankGap;
const triggerLabel = row => row.triggerMode === 'confirmed_binance_jump' ? '≥' + (row.triggerThresholdBps ?? 80) + ' bps / confirmed Binance jump'
  : row.triggerMode==='lbank_cycle' ? '≥80 bps / LBank cycle' : row.triggerWindowMs != null
  ? row.triggerThresholdBps + ' bps / ' + row.triggerWindowMs + ' ms' : '—';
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
  cycle_target_missed: 'Missed the cycle dispatch deadline',
  cycle_advanced_before_send: 'A new LBank book cycle began before dispatch',
  cycle_timer_late: 'Cycle dispatch timer ran too late',
  schedule_idle: 'New entries paused during idle hours',
  manual_close: 'Manually closed',
  close_source_unverified: 'Close source unverified',
  attempt_gap: 'Minimum time between attempts', global_cooldown: 'Global cooldown',
  pair_cooldown: 'Pair cooldown', size_below_min: 'Below venue minimum size',
  busy: 'Order or position in progress', max_trades: 'Trade limit reached',
  stop_loss_100bps: 'Stop loss', opposite_gap: 'Reverse gap', maximum_hold: 'Maximum hold',
  timed_exit_10_30s: 'Timed exit · 10–30 seconds',
  recovery_reason_unavailable: 'Recovery close · reason unavailable', reason_unavailable: 'Reason unavailable',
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

function renderLbankSchedule(schedule, showLbank) {
  $('scheduledPanel').hidden = !showLbank;
  if (!showLbank) return;
  if (schedule?.kind !== 'order-cycle') {
    set('scheduledWindow', 'Order countdown starts with the updated runner');
    set('scheduledTime', '');
    set('scheduledStatus', 'Runner restart required');
    return;
  }
  const next = schedule.pending[0];
  const ordersLeft = next?.ordersRemaining || schedule.ordersPerMajor + (schedule.extraOrders ?? 0) - schedule.count;
  set('scheduledWindow', ordersLeft + ' gap ' + (ordersLeft === 1 ? 'order' : 'orders') +
    (next && !next.ordersRemaining ? ' left to queue another entry' : ' left'));
  set('scheduledTime', next && !next.ordersRemaining ? 'Next eligible at ' + utcClock(next.at) + ' UTC' : '');
  set('scheduledStatus', next?.ordersRemaining ? 'Entry deferred' :
    next ? (Date.now() >= next.at ? 'Due · awaiting eligibility' : 'Entry queued') : 'Counting orders');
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
  const theme = getComputedStyle(document.documentElement);
  const chartMuted = theme.getPropertyValue('--muted').trim() || '#9aadaa';
  ctx.fillStyle = chartMuted;
  for (let index = 0; index <= 4; index++) {
    const value = min + (max - min) * index / 4;
    ctx.strokeStyle = theme.getPropertyValue('--chart-grid').trim() || '#2f4540';
    ctx.beginPath(); ctx.moveTo(pad.left,y(value)); ctx.lineTo(width-pad.right,y(value)); ctx.stroke();
    ctx.textAlign = 'right'; ctx.fillText(value.toFixed(0),pad.left-8,y(value)+3);
  }
  for (const [key,color] of [['gapBps','#93a8bd'],['captureBps',theme.getPropertyValue('--teal').trim() || '#8deec7']]) {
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
  ctx.fillStyle = chartMuted; ctx.textAlign = 'left'; ctx.fillText(date(rows[0].at),pad.left,height-7);
  if (rows.length > 1) { ctx.textAlign = 'right'; ctx.fillText(date(rows.at(-1).at),width-pad.right,height-7); }
}

const closedPosition = row => row.status === 'closed' || row.status === 'simulated close';

function distribution(id, rows, group) {
  const tallies = new Map();
  for (const row of rows) {
    const name = group(row);
    tallies.set(name, (tallies.get(name) ?? 0) + 1);
  }
  const items = [...tallies].sort((a,b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const nodes = items.map(([name, total]) => {
    const item = document.createElement('div');
    item.className = 'reason';
    const label = document.createElement('span');
    label.textContent = name;
    const share = document.createElement('b');
    const percentage = 100 * total / rows.length;
    share.textContent = count.format(total) + ' · ' + format(percentage, '%', 1);
    const bar = document.createElement('div');
    bar.className = 'track';
    bar.setAttribute('aria-hidden', 'true');
    const fill = document.createElement('span');
    fill.style.width = percentage + '%';
    bar.append(fill);
    item.append(label, share, bar);
    return item;
  });
  if (!nodes.length) {
    const empty = document.createElement('p');
    empty.className = 'muted';
    empty.textContent = id === 'closeReasons' ? 'No confirmed closes in this view.'
      : id === 'triggerDistribution' ? 'No Binance jump signals in this view.' : 'No entry attempts in this view.';
    nodes.push(empty);
  }
  $(id).replaceChildren(...nodes);
}

function positionTimeline(events) {
  const section = document.createElement('section');
  section.className = 'timeline';
  const heading = document.createElement('h4');
  heading.textContent = 'Position timeline';
  section.append(heading);
  if (!events?.length) {
    const empty = document.createElement('p');
    empty.textContent = 'No timestamped events were recorded for this attempt.';
    section.append(empty);
    return section;
  }
  const table = document.createElement('table');
  const head = table.createTHead().insertRow();
  for (const label of ['Time (UTC)', 'What happened']) {
    const cell = document.createElement('th');
    cell.scope = 'col';
    cell.textContent = label;
    head.append(cell);
  }
  const body = table.createTBody();
  for (const event of [...events].sort((a,b) => a.at - b.at)) {
    const tr = body.insertRow();
    const [tone,badgeText]=eventTone(event.label);tr.className='event-'+tone;
    const clock = new Date(event.at).toISOString();
    const secondsOnly = event.precision === 'venue second';
    tr.insertCell().textContent = (event.precision === 'estimated' ? '≈' : '') +
      clock.slice(11, secondsOnly ? 19 : 23);
    const description=tr.insertCell();const badge=document.createElement('strong');badge.className='event-badge '+tone;badge.textContent=badgeText;description.append(badge,document.createTextNode(event.label + (secondsOnly ? ' Timestamp recorded to the second.' : '')));
  }
  section.append(table);
  return section;
}

function details(row) {
  const panel=$('detail');
  const sameOrder=!panel.hidden && selectedAttempt===attemptKey(row);
  const fingerprint=JSON.stringify([row,(snapshot?.attempts??[]).filter(x=>x.signalId===row.signalId&&x.session===row.session).map(x=>[x.entryClientOrderId,x.status,x.attemptNumber])]);
  if(sameOrder && panel.dataset.fingerprint===fingerprint)return;
  panel.dataset.fingerprint=fingerprint;
  const priorPrices=sameOrder?panel.querySelector('[data-price-panel]'):null;
  const pageX=window.scrollX,pageY=window.scrollY;
  $('detail').hidden = false;
  selectedAttempt = attemptKey(row);
  const signature = JSON.stringify(row);
  if (signature === detailSignature) return;
  detailSignature = signature;
  const formatPrice = value => Number.isFinite(value) ? String(value) : '—';
  const venue = row.venue ?? 'Execution venue';
  const header = document.createElement('h3');
  header.textContent = row.symbol + ' · ' + (row.side === 'sell' ? 'Short' : row.side === 'buy' ? 'Long' : 'Side unknown') +
    ' · ' + date(row.at) + ' UTC · '+(row.attemptCount??1)+' attempt'+((row.attemptCount??1)===1?'':'s');
  const assessment = document.createElement('div');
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
  const siblings=row.attempts??[row];
  const venueFills = siblings.flatMap(attempt => attempt.venueFills ?? []);
  const fillLines = phase => venueFills.filter(fill => fill.phase === phase).map(fill => {
    const time = Number.isFinite(fill.executionMs)
      ? new Date(fill.executionMs).toISOString().slice(11, fill.precision === 'second' ? 19 : 23) + ' UTC'
      : 'Exchange time unavailable';
    return [venue + (phase === 'entry' ? ' entry fill' : ' exit fill'),
      time + ' · price ' + formatPrice(fill.price) +
      (Number.isFinite(fill.quantity) ? ' · qty ' + fill.quantity : '')];
  });
  const attemptTable=document.createElement('table');attemptTable.className='attempt-overview';
  const attemptHead=attemptTable.createTHead().insertRow();
  for(const label of ['Attempt','Time UTC','Status','Submitted limit','Signal → sent','Order ACK','Cancel audit']){const th=document.createElement('th');th.textContent=label;attemptHead.append(th);}
  const attemptBody=attemptTable.createTBody();
  for(const attempt of siblings){const tr=attemptBody.insertRow();for(const value of ['Try '+(attempt.attemptNumber??1),new Date(attempt.at).toISOString().slice(11,23),attempt.status,attempt.requested??'—',format(attempt.preSendMs,' ms',1),format(attempt.httpMs,' ms',1),attempt.cancelAckPending?'ACK accepted · final check pending':attempt.flatConfirmed?'Flat confirmed':'—'])tr.insertCell().textContent=value;}
  const attemptScroll=document.createElement('div');attemptScroll.className='attempt-overview-scroll';attemptScroll.append(attemptTable);assessment.append(attemptScroll);
  const overview=document.createElement('div');overview.className='detail-summary';
  for(const [label,value] of [['Trigger',triggerLabel(row)],['Signal → dispatch',format(row.preSendMs,' ms',2)],['Order round trip',format(row.httpMs,' ms',2)],['Exit',row.closeReason?reason(row.closeReason):row.status]]){const item=document.createElement('div');const key=document.createElement('span');key.textContent=label;const val=document.createElement('strong');val.textContent=value;item.append(key,val);overview.append(item);}assessment.append(overview);
  const exitReason = row.closeReason || positionClosed(row) ? closeReasonLabel(row.closeReason) : '—';
  const costs = row.economics ?? {};
  const afterFees = costs.netReturnBps != null ? format(costs.netReturnBps,' bps')
    : costs.estimatedNetReturnBps != null ? format(costs.estimatedNetReturnBps,' bps') + ' estimated' : 'Unknown';
  const fees = costs.feeCostBps != null ? format(costs.feeCostBps,' bps')
    : costs.estimatedFeeCostBps != null ? format(costs.estimatedFeeCostBps,' bps') + ' estimated' : 'Unknown';
  const latency = row.executionTiming ?? {};
  const captureRef = row.captureReference;
  const exchangeTime = ms => Number.isFinite(ms) ? new Date(ms).toISOString().slice(11, 23) + ' UTC' : '—';
  const range = bounds => bounds?.length === 2 ? bounds[0] + '–' + bounds[1] + ' ms' : 'Unknown';
  const groups = [
    ['Entry gap', [
      ['Gap at decision', format(row.gapBps,' bps')],
      [venue === 'LBank' || venue === 'Bitbase' ? 'Estimated captured gap' : 'Gap retained',
        format(row.captureBps,' bps') + (row.capturePct == null ? '' : ' · ' + format(row.capturePct,'%'))],
      ...(venue === 'LBank' || venue === 'Bitbase' ? [
        [venue + ' order acknowledgement', exchangeTime(row.ackAt ?? captureRef?.ackAt)],
        ['Binance trade at acknowledgement', formatPrice(captureRef?.binancePrice)],
        ['Binance trade · exchange time', exchangeTime(captureRef?.binanceExchangeMs)],
      ] : []),
      ['Reference price at decision', formatPrice(row.binanceDecisionPrice)],
      [venue + ' at decision', formatPrice(row.touch)],
      ...(venueFills.some(fill => fill.phase === 'entry') ? fillLines('entry') : [
        [venue + ' entry fill', row.fillPriceVerified ? formatPrice(row.fillPrice) :
          row.basket != null ? formatPrice(row.fillPrice) + ' simulated' : 'Unverified'],
      ]),
      ['Entry slippage',format(row.slippageBps,' bps')],
      ...(venue === 'Bitbase' ? [
        ['Trading preset', row.preset ?? '—'],
        ['Requested contracts', row.requestedQuantity ?? '—'],
        ['Filled contracts', row.quantity ?? '—'],
        ['Initial margin budget', format(row.marginBudget, ' USDT', 2)],
        ['Estimated initial margin', format(row.estimatedMargin, ' USDT', 2)],
        ['Sizing leverage', format(row.sizingLeverage, '×', 0)],
      ] : []),
    ]],
    ['Trade outcome', [
      ['Exit reason',exitReason],
      ...fillLines('exit'),
      ['Exit policy',row.exitPolicy ?? '—'],
      ['Selected hold',format(row.plannedHoldMs / 1000,' seconds',1)],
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
      ...(row.entryWire ? [
        ['Dispatch → browser transport', format(row.entryWire.dispatchToTransportMs,' ms',2)],
        ['Durable write before send', format(row.entryWire.preSendJournalMs,' ms',2)],
        ['Dispatch → HTTP send (estimate)', format(row.entryWire.dispatchToSendMs,' ms',2)],
        ['Chrome request → HTTP send', format(row.entryWire.browserRequestToSendMs,' ms',2)],
        ['Matched CORS preflight', format(row.entryWire.browserPreflightMs,' ms',2)],
        ['Browser transport → fetch', format(row.entryWire.transportToFetchMs,' ms',2)],
        ['Fetch → Chrome request', format(row.entryWire.fetchToBrowserRequestMs,' ms',2)],
        ['Chrome signing', format(row.entryWire.signToFetchMs,' ms',2)],
        ['HTTP send → first response headers', format(row.entryWire.sendToHeadersMs,' ms',2)],
        ...(venue === 'Bitbase' ? [
          ['Chrome request → response headers', format(row.entryWire.requestToHeadersMs,' ms',2)],
          ['Response headers → acknowledgement', format(row.entryWire.headersToAckMs,' ms',2)],
        ] : []),
      ] : []),
      ['Entry source',entrySource(row)],
      ['Trigger rule',triggerLabel(row)],
      ['Entry attempt',(row.attemptNumber??1)+' / '+(row.maxAttempts??1)],
      ['Cancellation audit',row.cancelAudit ?? (row.cancelAckPending?'Cancel ACK accepted; final result pending':'—')],
      ['Retry stop reason',row.retryStopReason?reason(row.retryStopReason):'—'],
      ['Current retry rule',row.maxAttempts>1?'Fixed first-cycle Binance baseline · move ≥80 bps · gap ≥30 bps':'—'],
      ['Cycle wait',format(row.cycleTiming?.waitMs,' ms',1)],
      ['Estimated book period',format(row.cycleTiming?.periodMs,' ms',1)],
      ['Send lead before predicted update',format(row.cycleTiming?.leadMs,' ms',1)],
      ['Dispatch target error',format(row.cycleTiming?.targetErrorMs,' ms',1)],
      ['Binance/gap checks during wait',row.cycleTiming?.checks??'—'],
      ['Sent before next public update arrived',format(row.cycleObservation?.dispatchBeforeActualUpdateMs,' ms',1)],
      ['Next-update prediction error',format(row.cycleObservation?.predictionErrorMs,' ms',1)],
      ['Observed Binance move',format(row.moveBps,' bps',2)],
      ['Observed move duration',format(row.observedDurationMs,' ms',1)],
      ['Cycle baseline Binance price',row.triggerMode==='lbank_cycle'?row.baselinePrice:'—'],
      ['Cycle measurement starts UTC',row.measurementStartAt?new Date(row.measurementStartAt).toISOString().slice(11,23):'—'],
      ['Cycle decision UTC',row.measurementEndAt?new Date(row.measurementEndAt).toISOString().slice(11,23):'—'],
      ['Binance signal price',Number.isFinite(row.signalPrice) ? String(row.signalPrice) : '—'],
      ['Limit-price anchor',row.entryRevalidation ? venue + ' current bid/ask' : row.source==='binance_jump' ? 'Binance original signal' : '—'],
      ['Entry price concession',row.entryRevalidation ? format(row.entryRevalidation.offsetBps,' bps',2) : row.source==='binance_jump' ? format(Math.abs(row.moveBps)/2,' bps',2) : '—'],
      ['Executable gap at final check',format(row.entryRevalidation?.gapBps,' bps',2)],
      ['Gap retained at submitted limit',format(row.entryRevalidation?.retainedGapBps,' bps',2)],
      ['Submitted limit',formatPrice(row.requested)],
      ['Order state',row.status],
      ['Decision / venue response', row.reasons?.map(reason).join(', ') || '—'],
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
  const prices=priorPrices??document.createElement('section');
  prices.dataset.pricePanel='true';
  const content=document.createElement('p');
  if(!priorPrices){
  const title=document.createElement('h4');title.textContent='Prices · all entry attempts';prices.append(title);

  }
  if(priorPrices){
    for(const attempt of row.attempts??[row])appendAttemptPrices(prices,attempt);
    panel.children[0].replaceWith(header);panel.children[1].replaceWith(assessment);
    panel.children[3].replaceWith(grid);panel.lastElementChild.replaceWith(detailTimeline(row));
    window.scrollTo(pageX,pageY);
    return;
  }
  $('detail').replaceChildren(header,assessment,prices,grid,detailTimeline(row));
  for(const attempt of row.attempts??[row])appendAttemptPrices(prices,attempt);

}

function loadAttemptPrices(prices,row,content) {
  if(!row.signalId)content.textContent='Price recording unavailable for this older order.';
  else fetch('/api/price-window/'+encodeURIComponent(row.priceWindowId??row.signalId)).then(async response=>{
    if(!response.ok){content.textContent='No price recording available. New orders record this window automatically.';return;}
    const data=await response.json();
    prices.querySelector('h4').textContent='Try '+(row.attemptNumber??1)+' · Prices · '+(row.attemptNumber>1?'retry':'signal')+' −'+((data.anchor-data.start)/1000)+' seconds to +'+((data.end-data.anchor)/1000)+' seconds';
    const note=document.createElement('p');
    note.textContent='The tape samples Binance trades across the window and shows every recorded '+(row.venue??'venue')+' book change. Age shows how old each quote was. The displayed trade gap is indicative; entry checks use executable books.';
    const legend=document.createElement('div');legend.className='tape-legend';
    for(const [label,kind] of [['↑ Price up','price-up'],['↓ Price down','price-down'],['◆ Signal','signal'],['➜ Sent','dispatch'],['✓ Acknowledged','ack']]){const item=document.createElement('span');item.className=kind;item.textContent=label;legend.append(item);}
    const table=priceTable(data,row);
    const scroll=document.createElement('div');scroll.className='price-scroll';scroll.style.cssText='max-height:480px;overflow:auto';scroll.append(table);
    const full=document.createElement('details');const summary=document.createElement('summary');summary.textContent='Show all '+data.rows.length+' recorded prices';full.append(summary);
    const rawTable=document.createElement('table');const rawHead=document.createElement('tr');for(const label of ['Received UTC','Exchange UTC','Source','Trade / bid','Ask']){const th=document.createElement('th');th.textContent=label;rawHead.append(th);}rawTable.append(rawHead);
    for(const record of [...data.rows].sort((a,b)=>a.receiptMs-b.receiptMs)){const tr=document.createElement('tr');for(const value of [new Date(record.receiptMs).toISOString().slice(11,23),record.exchangeMs?new Date(record.exchangeMs).toISOString().slice(11,23):'—',record.venue,record.price??record.bid??'—',record.ask??'—']){const td=document.createElement('td');td.textContent=value;tr.append(td);}rawTable.append(tr);}
    const rawScroll=document.createElement('div');rawScroll.style.cssText='max-height:480px;overflow:auto';rawScroll.append(rawTable);full.append(rawScroll);content.replaceWith(legend,note,scroll,full);
  }).catch(()=>{content.textContent='Price recording could not be loaded.';});
}

function table(rows) {
  const orders = tab === 'attempts';
  const keys = orders
    ? ['Time (UTC)','Pair','Side','Order status','Decision gap','Captured gap (est.)','Trade return',
      'Signal → dispatch','HTTP round trip','Fill observed','Close reason','Entry source','Trigger','Attempts']
    : ['Time (UTC)','Pair','Side','Reference move','Gap','Spread','Outcome','Trigger'];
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
    const skipReason = row.status === 'skipped' ? row.reasons?.map(reason).join(', ') : '';
    const cells = orders
      ? [date(row.at),row.symbol,side,skipReason ? 'Skipped · ' + skipReason : row.status,
        format(row.gapBps,' bps'),format(row.captureBps,' bps'),
        format(row.tradeMoveBps,' bps'),format(row.preSendMs,' ms',2),format(row.httpMs,' ms',0),
        format(row.fillObservedMs,' ms',0),closedPosition(row) ? reason(row.closeReason ?? 'reason_unavailable') : '—',
        entrySource(row),triggerLabel(row),(row.attemptCount??1)+' attempt'+((row.attemptCount??1)===1?'':'s')]
      : [date(row.at),row.symbol,side,format(row.moveBps,' bps'),format(row.gapBps,' bps'),
        format(row.spreadBps,' bps'),row.intent ? 'Entry candidate' : row.reasons.map(reason).join(', ') || 'Skipped',
        triggerLabel(row)];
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
  const balance = snapshot.sessions.reduce((latest, session) => {
    const reading = session.marginBalance;
    return reading && (!latest || reading.at > latest.at) ? reading : latest;
  }, null);
  set('lbankMarginBalance', balance ? format(balance.usdt, ' USDT', 4) : '—');
  set('lbankMarginReadAt', balance ? 'Last read ' + utcClock(balance.at) + ' UTC' : 'No recorded balance');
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
  renderLbankSchedule(snapshot.schedule, sessions.some(session => session.venue === managedVenue && session.mode === 'live'));
  if (isBitbase) {
    $('deferMajor').hidden = true;
    $('majorSettings').hidden = true;
    $('majorSettings').style.display = 'none';
  }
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
  const trigger = $('filterTrigger').value;
  const include = row => sessionIds.has(row.session) && (select.value === 'all' || row.symbol === select.value) &&
    (strategy.value === 'all' || (row.strategy ?? 'gap') === strategy.value) &&
    (trigger === 'all' || (trigger === 'confirmed' ? row.triggerMode === 'confirmed_binance_jump'
      : trigger === 'cycle' ? row.triggerMode === 'lbank_cycle'
      : !row.triggerMode && String(row.triggerWindowMs) === trigger)) &&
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
  const jumpSignals = signals.filter(row => row.source === 'binance_jump');
  distribution('triggerDistribution',jumpSignals,triggerLabel);
  distribution('triggerOutcomes',attempts.filter(row => row.source === 'binance_jump'),
    row => triggerLabel(row) + ' · ' + (row.opened && !closedPosition(row) ? 'Position opened' : reason(row.status)));
  if (jumpSignals.length) set('strategy','Binance jump · 80 bps / 100 ms · 120 bps / 200 ms · 160 bps / 300 ms' + (jumpSignals.some(r=>r.entryPolicy==='jump_gap_lbank') ? ' · Gap ≥30 bps · LBank-priced limits' : ''));
  if(latest?.signalMode==='lbank_cycle')set('strategy','Binance move ≥80 bps per LBank cycle · decide 200 ms before next update · Gap ≥30 bps');
  if (latest?.signalMode === 'confirmed_binance_jump') {
    const count = latest.signalConfirmations ?? 3;
    set('strategy', 'Binance move ≥' + (currentLbankGap ?? latest.signalThresholdBps ?? 80) +
      ' bps · ' + (count === 1 ? 'First qualifying trade' : count + ' qualifying trades') + ' · Gap ≥30 bps');
  }
  distribution('closeReasons', attempts.filter(closedPosition), row => reason(row.closeReason ?? 'reason_unavailable'));
  distribution('orderOutcomes', attempts, row => row.opened && !closedPosition(row) ? 'Position opened' : reason(row.status));
  $('orderFilter').hidden = tab !== 'attempts';
  const orderFilter = $('filterOrders').value;
  const sourceFilter = $('filterEntrySource').value;
  const groupedAttempts=groupEntryAttempts(attempts);
  filtered = tab === 'attempts'
    ? filterPositions(groupedAttempts,'all',closeFilter.value).filter(row => (sourceFilter === 'all' || (row.source??row.strategy??'gap') === sourceFilter) &&
      (orderFilter === 'all' || (orderFilter === 'opened' ? row.opened : closedPosition(row))))
    : signals;
  table(filtered);
  if (selectedAttempt) {
    const selected = groupedAttempts.find(row => attemptKey(row) === selectedAttempt);
    if (selected) details(selected);
  }
}

function reset() { limit = 20; selectedAttempt = null; $('detail').hidden = true; render(); }
$('filterTime').addEventListener('change',reset);
$('filterVenue').addEventListener('change',reset);
$('filterMode').addEventListener('change',reset);
$('filterSymbol').addEventListener('change',reset);
$('filterStrategy').addEventListener('change',reset);
$('filterCloseReason').addEventListener('change',reset);
$('filterTrigger').addEventListener('change',reset);
$('filterOrders').addEventListener('change',reset);
$('filterEntrySource').addEventListener('change',reset);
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
  if (near[0] <= 15) { details(groupEntryAttempts(snapshot.attempts).find(r=>r.session===near[1].session&&r.signalId===near[1].signalId)??near[1]); $('detail').scrollIntoView({ block:'nearest' }); }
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
const startLbankButton = document.querySelector('#startLbank');
const stopLbankButton = document.querySelector('#stopLbank');
const restartLbankButton = document.querySelector('#restartLbank');
const cancelLbankStart = document.querySelector('#cancelLbankStart');
const lbankRunnerStatus = document.querySelector('#lbankRunnerStatus');
let lbankStartConfirmed = false;
let lbankStartPending = false;
let lbankStartError = '';
let lbankRestartConfirmed = false;
const hoursActive = document.querySelector('#hoursActive');
const hoursIdle = document.querySelector('#hoursIdle');
const hoursScheduled = document.querySelector('#hoursScheduled');
const hoursAlways = document.querySelector('#hoursAlways');

function renderEntryHours(schedule, canSetHours = false) {
  const mode = document.querySelector('#entryHoursMode');
  const next = document.querySelector('#entryHoursNext');
  const known = typeof schedule?.active === 'boolean';
  mode.classList.toggle('good', known && schedule.active);
  mode.textContent = schedule?.alwaysActive ? 'Always active' : !known ? 'Trading hours unavailable' :
    (schedule.overridden ? 'Manual' : 'Schedule') + (schedule.active ? ' active' : ' idle');
  next.textContent = isBitbase && schedule?.alwaysActive ? 'No scheduled breaks when live' :
    schedule?.alwaysActive ? 'Until you select Follow schedule' : !known ? '' : schedule.nextAt === null ? 'No scheduled change · ' + schedule.timeZone :
    (schedule.active ? 'Idle' : 'Active') + ' at ' + new Intl.DateTimeFormat('en-CA', {
      timeZone: schedule.timeZone, weekday: 'short', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
    }).format(schedule.nextAt) + ' · ' + schedule.timeZone;
  hoursActive.disabled = !known || !canSetHours || lbankStartPending || schedule.active;
  hoursIdle.disabled = !known || !canSetHours || lbankStartPending || !schedule.active || Boolean(schedule?.alwaysActive);
  hoursScheduled.hidden = !canSetHours || !schedule?.overridden;
  hoursScheduled.disabled = lbankStartPending;
  if (hoursAlways) {
    hoursAlways.hidden = isBitbase || !canSetHours;
    hoursAlways.disabled = !known || !canSetHours || lbankStartPending || Boolean(schedule?.alwaysActive);
  }
}

function resetLbankConfirmation() {
  lbankStartConfirmed = false;
  lbankRestartConfirmed = false;
  startLbankButton.textContent = 'Start live ' + managedVenue + ' bot';
  restartLbankButton.textContent = isBitbase ? 'Restart live' : 'Restart';
  cancelLbankStart.hidden = true;
}

let dashboardInstance = document.body.dataset.dashboardInstance ?? null;
let runnerPoll = null;
async function refreshLbankRunner() {
  const poll = runnerPoll = AbortSignal.timeout(8000);
  try {
    const response = await fetch(runnerEndpoint, { cache: 'no-store', signal: poll });
    const state = await response.json();
    if (poll !== runnerPoll) return;
    if (state.venue && state.venue !== managedVenue) {
      location.replace('/');
      return;
    }
    if (dashboardInstance && state.instance && state.instance !== dashboardInstance) {
      location.reload();
      return;
    }
    if (!response.ok || typeof state.status !== 'string' || typeof state.canStart !== 'boolean' ||
        typeof state.canStop !== 'boolean') throw Error('Invalid runner status response (' + response.status + ')');
    dashboardInstance = state.instance ?? null;
    if (isBitbase && $('bitbaseLeverageProgress')) {
      const planner = state.leveragePlanner;
      set('bitbaseLeverageProgress', planner?.active
        ? 'Leverage · ' + planner.ready + ' ready · ' + planner.pending + ' pending' +
          (planner.error ? ' · ' + planner.error.replaceAll('_', ' ') : '')
        : 'Leverage updates paused');
    }
    const restartProjectButton = $('restartProject');
    if (restartProjectButton) {
      restartProjectButton.hidden = false;
      restartProjectButton.disabled = lbankStartPending || !state.canRestartProject;
    }
    const uploadLabel = $('researchUploadStatus');
    if (uploadLabel) {
      const upload = state.researchUpload;
      const stale = upload && Date.now() - upload.updatedAt > 60_000;
      uploadLabel.textContent = !upload ? 'Research uploads: no session recorded yet' :
        'Research uploads: ' + (stale ? 'last report is stale' : upload.error ? 'retrying' : 'worker reporting') +
        ' · ' + upload.pendingObjects + ' queued · last upload ' +
        (upload.lastUploadAt ? new Date(upload.lastUploadAt).toLocaleTimeString() : 'not yet') +
        ' · account ' + (upload.accountUid || 'unattributed');
    }
    currentLbankGap = state.gapThreshold;
    const entryPriceWeight = state.entryPriceWeight;
    const entryPriceInput = $('lbankEntryPriceWeight');
    if (!entryPriceInput.value && Number.isInteger(entryPriceWeight)) entryPriceInput.value = entryPriceWeight;
    set('lbankEntryPriceCurrent', Number.isInteger(entryPriceWeight)
      ? 'Current: ' + (100 - entryPriceWeight) + '% ' + managedVenue + ' / ' + entryPriceWeight + '% Binance' : '');
    entryPriceInput.disabled = $('applyLbankEntryPrice').disabled =
      lbankStartPending || !(state.canStart || state.canChangeControls);
    const gapInput = $('lbankGap');
    if (!gapInput.value && Number.isFinite(currentLbankGap)) gapInput.value = currentLbankGap;
    set('lbankGapCurrent', Number.isFinite(currentLbankGap) ? 'Current: ' + currentLbankGap + ' bps' : '');
    for (const id of ['lbankGap', 'applyLbankGap', 'deferMajor', 'majorCount', 'applyMajorSettings', 'feeMode', 'feeLarge']) $(id).disabled =
      !state.canChangeControls || lbankStartPending;
    if (!isBitbase) {
      const settings = state.majorSettings;
      const fee = state.canChangeControls && settings?.feeMode;
      $('feeControls').hidden = false;
      $('feeMode').disabled = !state.canChangeControls || !settings || lbankStartPending;
      $('feeMode').setAttribute('aria-pressed', String(Boolean(fee)));
      $('feeMode').textContent = fee ? 'Turn off Fee mode' : 'Turn on Fee mode';
      $('feeLarge').disabled = $('feeMode').disabled || Boolean(fee);
      if (fee) $('feeLarge').checked = fee.largeSizing;
      const hourly = fee?.hour;
      let hourlyStatus = 'Hourly minimum starts above target';
      if (hourly) {
        const periods = Math.max(0, Math.floor((Date.now() - hourly.start) / 3_600_000));
        const start = hourly.start + periods * 3_600_000;
        const sent = periods ? 0 : hourly.sent;
        hourlyStatus = sent + ' major orders sent since ' + utcClock(start) + ' UTC · minimum 2/hour';
      }
      set('feeStatus', fee
        ? 'Target ' + fee.target.toFixed(2) + ' USDT · ' + settings.ordersPerMajor + ' gap orders per major entry · ' + hourlyStatus
        : 'After 4 gap orders near target, 2 at +10%, or 8 at −10%. Above target, aim for at least 2 major orders per hour.');
    }
    if (state.majorSettings) {
      const standardCount = state.majorSettings.feeMode?.standardOrders ?? state.majorSettings.ordersPerMajor ?? 10;
      if (!$('majorCount').value) $('majorCount').value = standardCount;
      set('majorSettingsCurrent', (state.majorSettings.ordersPerMajor ?? 10) + ' orders · 20× sizing assumption');
    }
    try {
      const loop = !isBitbase && state.preset === 'Kharaki2';
      document.documentElement.classList.toggle('kharaki', loop || (!isBitbase && state.preset === 'Kharaki'));
      $('kharakiSummary').hidden = isBitbase || state.preset !== 'Kharaki';
      $('kharaki2Summary').hidden = !loop;
      if (loop) {
        const s = state.kharaki2;
        const label = s?.storageError ? 'Entries paused · state unavailable' :
          s?.complete ? 'Four stages complete' :
          s?.blocked ? 'Entries paused · risk control 20003' :
          !s?.base ? 'Starts in Fee Mode at the first verified balance' :
          s.restore ? 'Fee trade or 20× restoration in progress · ' + s.restore :
          s.phase === 'fee' ? 'Fee Mode · 50× · 70–90% margin · 3–5 min' : 'Gap trading · 20× · 1–2 sec';
        const threshold = s?.base ? ' · Initial ' + s.base + ' USDT · Switch at ' +
          (s.phase === 'fee' ? '≤ ' : '≥ ') + s.target + ' USDT' : '';
        set('kharaki2State', (s?.stage ? 'Stage ' + s.stage + '/4 · ' : '') + label + (s?.complete ? '' : threshold));
      }
      renderEntryHours(state.entrySchedule, state.canSetHours);
      refreshDailyHours(state);
      renderExperiment(state);
    } catch (error) {
      // A schedule display failure must not obscure the live runner or its stop button.
      console.error('Could not display trading hours', error);
      renderEntryHours(null);
      dailyHoursAllowed = false;
      hoursZone.disabled = true;
      for (const button of hourButtons) button.disabled = true;
    }
    startLbankButton.disabled = lbankStartPending || !state.canStart;
    stopLbankButton.disabled = lbankStartPending || !state.canStop;
    restartLbankButton.disabled = lbankStartPending || !state.canStop;
    if (isBitbase) {
      stopLbankButton.title = state.canStop ? 'Stop new entries and finish any open trade' : 'Live trading is stopped';
      restartLbankButton.title = state.canStop ? 'Restart the live runner' : 'Use Restart project while live trading is stopped';
    }
    if ((lbankStartConfirmed && !state.canStart) || (lbankRestartConfirmed && !state.canStop)) resetLbankConfirmation();
    if (!lbankStartConfirmed && !lbankRestartConfirmed && !lbankStartPending) {
      lbankRunnerStatus.textContent = lbankStartError || state.status;
    }
  } catch (error) {
    if (poll !== runnerPoll) return;
    console.error(managedVenue + ' runner status check failed', error);
    renderEntryHours(null);
    startLbankButton.disabled = true;
    stopLbankButton.disabled = true;
    restartLbankButton.disabled = true;
    if ($('restartProject')) $('restartProject').disabled = true;
    for (const id of ['lbankGap', 'applyLbankGap', 'deferMajor', 'majorCount', 'applyMajorSettings', 'feeMode', 'feeLarge']) $(id).disabled = true;
    $('lbankEntryPriceWeight').disabled = $('applyLbankEntryPrice').disabled = true;
    lbankRunnerStatus.textContent = managedVenue + ' runner status unavailable. Retrying…';
  } finally {
    if (poll === runnerPoll) runnerPoll = null;
  }
}

async function sendLbankAction(action, threshold) {
  lbankStartError = '';
  resetLbankConfirmation();
  lbankStartPending = true;
  startLbankButton.disabled = true;
  stopLbankButton.disabled = true;
  restartLbankButton.disabled = true;
  if ($('restartProject')) $('restartProject').disabled = true;
  hoursActive.disabled = true;
  hoursIdle.disabled = true;
  hoursScheduled.disabled = true;
  if (hoursAlways) hoursAlways.disabled = true;
  for (const id of ['lbankGap', 'applyLbankGap', 'deferMajor', 'majorCount', 'applyMajorSettings', 'feeMode', 'feeLarge']) $(id).disabled = true;
  $('lbankEntryPriceWeight').disabled = $('applyLbankEntryPrice').disabled = true;
  lbankRunnerStatus.textContent = 'Sending request…';
  try {
    const headers = { [isBitbase ? 'X-Bitbase-Action' : 'X-LBank-Action']: action };
    if (action === 'set-major') {
      headers['X-LBank-Major-Count'] = String(threshold);
    } else if (action === 'set-entry-price-weight') {
      headers['X-LBank-Entry-Price-Weight'] = String(threshold);
    } else if (threshold !== undefined) headers['X-LBank-Gap-Bps'] = String(threshold);
    // Release the pending controls even when a dashboard replacement drops the response.
    // Poll the new state below without replaying a possibly completed action.
    const response = await fetch(runnerEndpoint, { method: 'POST', headers, signal: AbortSignal.timeout(30_000) });
    if (!response.ok) lbankStartError = (await response.json()).status || 'Request rejected';
    else if (isBitbase && ['set-gap', 'set-entry-price-weight'].includes(action)) {
      const applied = $(action === 'set-gap' ? 'applyLbankGap' : 'applyLbankEntryPrice');
      applied.textContent = 'Saved';
      setTimeout(() => { applied.textContent = 'Apply'; }, 2500);
    }
  } catch {
    lbankStartError = 'Could not send the runner request';
  } finally {
    lbankStartPending = false;
    await refreshLbankRunner();
  }
}

$('lbankGapForm').addEventListener('submit', event => {
  event.preventDefault();
  const threshold = $('lbankGap').valueAsNumber;
  if (threshold > 0) void sendLbankAction('set-gap', threshold);
});
$('lbankEntryPriceForm').addEventListener('submit', event => {
  event.preventDefault();
  const weight = $('lbankEntryPriceWeight').valueAsNumber;
  if (Number.isInteger(weight) && weight >= 0 && weight <= 100) void sendLbankAction('set-entry-price-weight', weight);
});
if (!isBitbase) $('feeMode').addEventListener('click', () => {
  const active = $('feeMode').getAttribute('aria-pressed') === 'true';
  void sendLbankAction(active ? 'fee-mode-off' : $('feeLarge').checked ? 'fee-mode-on-large' : 'fee-mode-on');
});
$('deferMajor').addEventListener('click', () => void sendLbankAction('defer-major'));
$('majorSettings').addEventListener('submit', event => {
  event.preventDefault();
  void sendLbankAction('set-major', $('majorCount').valueAsNumber);
});

startLbankButton.addEventListener('click', () => {
  if (lbankStartConfirmed) return void sendLbankAction('start-live');
  lbankStartConfirmed = true;
  startLbankButton.textContent = 'Confirm live start';
  cancelLbankStart.hidden = false;
  lbankRunnerStatus.textContent = isBitbase ? 'This can change leverage and place real Bitbase futures orders using up to 90% of available margin.' :
    'This can place real futures orders using the signed-in account’s existing contract leverage.';
});
stopLbankButton.addEventListener('click', () => void sendLbankAction('stop-live'));
$('restartProject')?.addEventListener('click', () => void sendLbankAction('restart-project'));
hoursActive.addEventListener('click', () => void sendLbankAction('hours-active'));
hoursIdle.addEventListener('click', () => void sendLbankAction('hours-idle'));
hoursScheduled.addEventListener('click', () => void sendLbankAction('hours-scheduled'));
hoursAlways?.addEventListener('click', () => void sendLbankAction('hours-always'));
restartLbankButton.addEventListener('click', () => {
  if (lbankRestartConfirmed) return void sendLbankAction('restart-live');
  lbankRestartConfirmed = true;
  restartLbankButton.textContent = 'Confirm restart';
  cancelLbankStart.hidden = false;
  lbankRunnerStatus.textContent = isBitbase ? 'The bot will finish its current operation, then restart the live runner.' :
    'The bot will finish its current operation, then load the latest code and resume live trading.';
});
cancelLbankStart.addEventListener('click', () => {
  resetLbankConfirmation();
  void refreshLbankRunner();
});

let savedDailyHours = null;
let dailyHoursSaving = false;
let dailyHoursAllowed = false;
const minuteLabel = minute => String(Math.floor(minute / 60)).padStart(2, '0') + ':' + String(minute % 60).padStart(2, '0');
const hoursZone = $('dailyHoursZone');
const localScheduleZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
if (![...hoursZone.options].some(option => option.value === localScheduleZone)) {
  hoursZone.append(new Option(localScheduleZone, localScheduleZone));
}
const hourButtons = Array.from({ length: 24 }, (_, hour) => {
  const button = document.createElement('button');
  button.type = 'button';
  button.disabled = true;
  button.textContent = String(hour).padStart(2, '0');
  button.setAttribute('aria-label', minuteLabel(hour * 60));
  button.addEventListener('click', () => void saveDailyHours(() => toggleDailyHour(savedDailyHours, hour)));
  $('dailyHoursPreview').append(button);
  return button;
});

function renderDailyHours() {
  if (!savedDailyHours) return;
  const { timeZone } = savedDailyHours;
  if (![...hoursZone.options].some(option => option.value === timeZone)) {
    hoursZone.append(new Option(timeZone, timeZone));
  }
  const disabled = !dailyHoursAllowed || dailyHoursSaving || lbankStartPending;
  hoursZone.value = timeZone;
  hoursZone.disabled = disabled;
  $('dailyHoursSaved').textContent = '· ' + timeZone;
  const minutes = dailyMinuteStates(savedDailyHours);
  for (const [hour, button] of hourButtons.entries()) {
    const active = minutes.slice(hour * 60, hour * 60 + 60).filter(state => state.active).length;
    button.setAttribute('aria-pressed', active === 60 ? 'true' : active === 0 ? 'false' : 'mixed');
    button.title = minuteLabel(hour * 60) + ' · ' + active + ' active minutes';
    button.disabled = disabled;
  }
  const intervals = [];
  for (let minute = 0; minute < minutes.length;) {
    if (!minutes[minute].active) { minute++; continue; }
    const start = minute;
    while (minute < minutes.length && minutes[minute].active) minute++;
    intervals.push(minuteLabel(start) + '–' + minuteLabel(minute));
  }
  $('dailyHoursIntervals').textContent = intervals.length
    ? 'Active hours · ' + intervals.join(', ') : 'Idle all day';
}

function refreshDailyHours(state) {
  if (!state.dailyEntrySchedule || dailyHoursSaving) return;
  dailyHoursAllowed = Boolean(state.canSetHours && (state.canStart || state.canChangeControls));
  savedDailyHours = state.dailyEntrySchedule;
  renderDailyHours();
}

hoursZone.addEventListener('change', () => {
  const timeZone = hoursZone.value;
  void saveDailyHours(() => ({ ...savedDailyHours, timeZone }));
});

async function saveDailyHours(buildSchedule) {
  if (!savedDailyHours || !dailyHoursAllowed || dailyHoursSaving || lbankStartPending) return;
  dailyHoursSaving = true;
  renderDailyHours();
  $('dailyHoursMessage').textContent = 'Saving schedule…';
  try {
    const response = await fetch(runnerEndpoint, { method: 'POST',
      headers: { 'Content-Type': 'application/json', [isBitbase ? 'X-Bitbase-Action' : 'X-LBank-Action']: 'set-entry-schedule' },
      body: JSON.stringify(buildSchedule()),
    });
    const result = await response.json();
    if (!response.ok) throw Error(result.status || 'Schedule was not saved.');
    savedDailyHours = result.dailyEntrySchedule;
    $('dailyHoursMessage').textContent = 'Schedule saved.';
  } catch (error) {
    $('dailyHoursMessage').textContent = error.message;
  } finally {
    dailyHoursSaving = false;
    renderDailyHours();
    await refreshLbankRunner();
  }
}

void refreshLbankRunner();
setInterval(() => {
  if (!runnerPoll && !lbankStartPending) void refreshLbankRunner();
}, 3000);

let experimentDirty = false;
let hunterResetPending = false;
$('experimentForm').addEventListener('input', () => { experimentDirty = true; });
function hunterUsageText(plan, slot) {
  const used = new Set([...plan.usedBase ?? [],
    ...plan.decisions.filter(d => d.active && !plan.extra.includes(d.slot)).map(d => d.slot)]);
  const remaining = Math.max(0, 24 - used.size);
  const scheduled = new Set([...plan.preferred, ...plan.fallback].filter(s => s > slot && !plan.processed.includes(s)));
  return `Daily base budget · ${remaining / 2} h remaining of 12 h · ${scheduled.size / 2} h scheduled after this block`;
}
function renderExperiment(state) {
  const p = state.experimentProfile;
  if (!p) return;
  if (!experimentDirty) {
    $('experimentEnabled').checked = p.enabled;
    $('experimentTrading').value = p.tradingMode;
    $('experimentHunter').value = p.hunterVariation;
  }
  for (const id of ['experimentEnabled','experimentTrading']) $(id).disabled = !state.canSetExperiment;
  for (const id of ['experimentHunter','saveExperiment']) $(id).disabled = !(state.canSetExperiment || state.canSetHunterLive);
  set('saveExperiment', state.canSetExperimentLive ? 'Apply live' : 'Save modes');
  $('resetHunterUsage').disabled = hunterResetPending || !state.canResetHunterUsage;
  set('experimentSaved', `Saved: ${p.enabled ? 'enabled' : 'disabled'} · trading ${p.tradingMode} · Hunter ${p.hunterVariation}`);
  const now = Date.now(), plan = state.hunterState?.plan, slot = Math.floor(now/1800000)%48;
  const today = plan?.day === Math.floor(now/86400000);
  $('hunterUsage').hidden = !p.enabled;
  set('hunterUsage', today ? hunterUsageText(plan, slot) : 'Waiting for today’s Hunter budget.');
  const d = today ? plan.decisions.find(x => x.slot === slot) : null;
  set('hunterStatus', !p.enabled ? 'Existing manual schedule applies.' :
    `${p.tradingMode === 'C' ? 'Smart Selector live entries. ' : ''}${d ? (d.active ? 'Eligible' : 'Resting') + ' · ' + d.reason.replaceAll('_',' ') : 'Waiting for runner schedule evaluation.'}`);
  if (p.enabled) {
    hoursZone.disabled=true;
    for(const button of hourButtons)button.disabled=true;
    if (!state.entrySchedule?.alwaysActive) {
      set('entryHoursMode', 'Opportunity Hunter ' + p.hunterVariation);
      set('entryHoursNext', 'UTC · see account experiment status');
    }
    for (const id of ['hoursActive','hoursIdle','saveDailyHours']) if ($(id)) $(id).disabled = true;
  }
}
$('resetHunterUsage').addEventListener('click', async () => {
  hunterResetPending = true;
  $('resetHunterUsage').disabled = true;
  set('hunterResetStatus', 'Resetting Hunter usage…');
  try {
    const response = await fetch(runnerEndpoint, { method: 'POST', headers: { 'X-LBank-Action': 'reset-hunter-usage' } });
    const result = await response.json();
    set('hunterResetStatus', result.status);
  } catch {
    set('hunterResetStatus', 'Could not reach the dashboard to reset Hunter usage.');
  } finally {
    hunterResetPending = false;
    await refreshLbankRunner();
  }
});
$('experimentForm').addEventListener('submit', async event => {
  event.preventDefault();
  $('saveExperiment').disabled = true;
  try {
    const response = await fetch(runnerEndpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-LBank-Action': 'set-experiment-profile' },
      body: JSON.stringify({version:1,enabled:$('experimentEnabled').checked,tradingMode:$('experimentTrading').value,hunterVariation:Number($('experimentHunter').value)}) });
    const result = await response.json();
    if (!response.ok) throw Error(result.status);
    experimentDirty = false;
    await refreshLbankRunner();
  } catch (e) { set('experimentSaved', e.message); $('saveExperiment').disabled = false; }
});
