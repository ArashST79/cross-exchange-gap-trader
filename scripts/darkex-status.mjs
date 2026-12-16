// Read-only local diagnostics. No exchange connection or runner actions.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { validPort } from './start.mjs';
import { journalModel } from '../src/dashboard/journal-model.mjs';

const dir = new URL('../journals/darkex/', import.meta.url);
const sessions = (existsSync(dir) ? readdirSync(dir) : []).filter(id => /^binance-darkex-live-\d+\.jsonl$/.test(id)).sort().slice(-2);
const files = sessions.map(id => {
  const data = readFileSync(new URL(id, dir), 'utf8');
  const complete = data.slice(0, data.lastIndexOf('\n') + 1);
  return [id, { rows: complete.split('\n').filter(Boolean).map(line => JSON.parse(line)) }];
});
const view = journalModel(files);
const active = view.sessions[0];
const time = ms => new Date(ms).toISOString().slice(0,19).replace('T', ' ') + ' UTC';
const ms = n => Number.isFinite(n) ? n.toFixed(2) + ' ms' : 'unavailable';
const port = validPort(process.env.DARKEX_DASHBOARD_PORT ?? 8796);
const runner = await fetch('http://127.0.0.1:' + port + '/api/darkex-runner', {signal:AbortSignal.timeout(2000)})
  .then(r => r.json()).catch(() => null);
console.log('Darkex | ' + time(Date.now()));
console.log('Dashboard reports ' + (runner?.venue === 'Darkex' ? runner.status : 'status unavailable'));
if (!active) console.log('No live Darkex journal yet.');
if (active) {
  const pulse = active.heartbeat, state = active.readiness;
  const age = pulse?.at ? Math.floor((Date.now() - pulse.at) / 1000) : null;
  console.log('Latest journal | ' + (active.ended ? 'ended' : age === null ? 'waiting for heartbeat' :
    (age > 35 ? 'STALE' : pulse.state) + ' | heartbeat ' + age + ' seconds ago'));
  if (state && !active.ended) console.log('Entry leverage ' + state.entryLeverage + 'x | ' + state.ready + '/' + state.total + ' ready | ' +
    (Object.entries(state.blocked).map(([reason,n]) => reason+' '+n).join(', ') || 'none blocked'));
  const rows = files.find(([id]) => id === active.id)[1].rows;
  const count = (event, status) => rows.filter(r => r.event === event && (!status || r.status === status)).length;
  const sent = count('order_dispatch') - count('order_abandoned');
  console.log('Latest session' + (active.start ? ' since ' + time(active.start) : '') +
    ' | ' + sent + ' submissions | ' + count('order_ack','accepted') + ' accepted | ' +
    count('order_ack','rejected') + ' rejected | ' +
    rows.filter(r => r.event === 'order_fill' && r.phase === 'open').length + ' filled');
  if (count('signal_skipped')) console.log('Skipped signals | ' + Object.entries(
    Object.groupBy(rows.filter(r => r.event === 'signal_skipped'), r => r.reason)
  ).map(([name,group]) => name + ' ' + group.length).join(', '));
  if (active.fatal) console.log(active.fatal);
}
if (view.attempts.length) console.log('\nMost recent attempts from the last two live sessions');
for (const a of view.attempts.slice(0,6)) {
  // Old rejected entries have no explicit latency, but both journal timestamps exist.
  const ack = a.status === 'rejected' && a.httpMs == null && Number.isFinite(a.dispatchAt)
    ? files.find(([id]) => id === a.session)?.[1].rows.find(r => r.event === 'order_ack' &&
      r.phase === 'open' && r.signalId === a.signalId && r.status === 'rejected' && r.at >= a.dispatchAt) : null;
  console.log(time(a.at), a.symbol, a.leverage ? a.leverage+'x' : '', a.status,
    '| signal to submit',ms(a.preSendMs),'| response', ack ? '~' + ms(ack.at - a.dispatchAt) : ms(a.httpMs));
  if (a.reasons?.length) console.log('  '+a.reasons.join(' | '));
}
