#!/usr/bin/env node
// Read-only Bitbase connectivity probe. It never submits, cancels or modifies an order.
//
//   node scripts/bitbase-probe.mjs [--json]
//
// It attaches to the signed-in Bitbase tab over the loopback Chrome debugging
// endpoint already used by the LBank tooling. Chrome is not restarted and other
// tabs are untouched. Exit codes: 0 ok, 2 no usable tab, 3 page not ready.
import { connectBitbase, discover } from '../src/bitbase/cdp-session.mjs';
import { createBitbaseResearchService } from '../src/bitbase/service.mjs';

const json = process.argv.includes('--json');
const startedAt = Date.now();
const report = { kind: 'bitbase_probe', readOnly: true, at: new Date().toISOString(), checks: {}, errors: [] };
function check(name, fn) { return Promise.resolve().then(fn).then(v => { report.checks[name] = { ok: true, value: v }; return v; }, e => { report.errors.push({ check: name, message: String(e.message ?? e).slice(0, 160) }); report.checks[name] = { ok: false, message: String(e.message ?? e).slice(0, 160) }; return null; }); }

let cdp;
try {
  const tabs = await discover();
  report.tabs = tabs.map(t => ({ url: t.url }));
  if (!tabs.length) { console.error('No signed-in Bitbase futures tab found on the debugging endpoint.'); process.exit(2); }
  cdp = await connectBitbase();
  const svc = createBitbaseResearchService({ cdp });
  if (!(await svc.warm())) { console.error('Bitbase page runtime not ready (reload the tab once and retry).'); process.exit(3); }
  await check('session', async () => {
    const account = await svc.account();
    return { flat: account.flat, openOrderCount: account.openOrderCount, positionCount: account.positions.length, balanceCoins: account.balance.map(b => b.coin) };
  });
  await check('catalog', async () => {
    const symbols = await svc.symbols();
    return { count: symbols.length, tradeable: symbols.filter(s => s.tradeable).length, sample: symbols.find(s => s.symbol === 'btc_usdt') ?? null };
  });
  await check('rules_btc', () => svc.rules('btc_usdt'));
  await check('depth_btc', async () => {
    const raw = await cdp.eval("(async () => { const C = window.__next_require__(92920).E$; const P = window.__next_require__(70547).bl; const r = await C.get('/fapi/market/v1/public/q/depth', { params: { symbol: 'btc_usdt', level: 5 } }); return JSON.stringify(r); })()", { timeoutMs: 15000 });
    const row = JSON.parse(raw);
    const bid = Number(row.b[0][0]), ask = Number(row.a[0][0]);
    return { bid, ask, spread: Number((ask - bid).toFixed(4)), updateId: Number(row.u) };
  });
  await check('open_orders_btc', async () => ({ count: (await svc.openOrders('btc_usdt')).length }));
  await check('capabilities', () => svc.capabilities());
  report.elapsedMs = Date.now() - startedAt;
  report.result = report.errors.length === 0 ? 'ok' : 'partial';
  if (json) console.log(JSON.stringify(report, null, 2));
  else {
    const ok = k => report.checks[k]?.ok ? 'ok  ' : 'FAIL';
    console.log('Bitbase read-only probe ' + report.result + ' (' + report.elapsedMs + ' ms)');
    for (const [name, v] of Object.entries(report.checks)) console.log('  ' + ok(name) + ' ' + name + (v.ok ? '  ' + JSON.stringify(v.value).slice(0, 180) : '  ' + v.message));
  }
} catch (error) {
  console.error('probe_failed: ' + String(error.message ?? error).slice(0, 200));
  process.exit(1);
} finally { try { cdp?.close(); } catch {} }
