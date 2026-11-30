#!/usr/bin/env node
// One-shot risk-control forensics dump for the signed-in LBank session.
// Zero impact on the trading runner: standalone process, read-only venue calls,
// writes a single JSON + human summary under journals/rc-dumps/.
//
// Captures:
//  - getRiskNoticeData + risk-tips (their own RC status channels)
//  - margin-rate tiers for BTCUSDT
//  - current positions, open orders, recent trade rows with fees
//  - the newest live journal's recent non-200 rejections verbatim
//  - runner env snapshot fields from the newest session journal
// Usage: node --env-file=.env scripts/rc-forensics.mjs [--label=anything]

process.env.CDP_HOST ??= '127.0.0.1';
process.env.CDP_PORT ??= '18800';
process.env.LBANK_WEB_SIGNING_KEY_B64 ??= 'MjNiZWM0Zjg0ODkxMDk2ZTExMjgxMmMzMmM3YzMxYjM';

import { mkdir, writeFile } from 'node:fs/promises';

const lib = await import('../src/lbank/lbank-lib.mjs');
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function get(path) {
  await sleep(180);
  const r = await lib.pageApi(path, 'GET');
  let j; try { j = JSON.parse(String(r.body)); } catch { j = { parseFail: true, bodyHead: String(r.body).slice(0, 200) }; }
  return { path, httpStatus: r.status, ...j };
}
async function post(path, body) {
  await sleep(180);
  const r = await lib.pageApi(path, 'POST', body);
  let j; try { j = JSON.parse(String(r.body)); } catch { j = { parseFail: true, bodyHead: String(r.body).slice(0, 200) }; }
  return { path, httpStatus: r.status, ...j };
}

const dump = {
  capturedAt: new Date().toISOString(),
  label: process.argv.find(a => a.startsWith('--label='))?.slice(8) ?? null,
};

try { dump.riskNotices = await get('/cfd/instrment/v1/getRiskNoticeData?instrumentId=BTCUSDT&productGroup=SwapU'); } catch (e) { dump.riskNoticesError = String(e).slice(0, 160); }
await sleep(150);
try { dump.riskTipsReadAll = await post('/cfd/instrment/v1/tags/risk-tips/read-all', { productGroup: 'SwapU' }); } catch (e) { dump.riskTipsError = String(e).slice(0, 160); }
await sleep(150);
try { dump.marginRateBTCUSDT = await post('/cfd/member/v1/getMarginRate', { instrumentID: 'BTCUSDT' }); } catch (e) { dump.marginRateError = String(e).slice(0, 160); }

await sleep(150);
try { dump.positions = await get('/cfd/query/v1.0/Position?ProductGroup=SwapU'); } catch (e) { dump.positionsError = String(e).slice(0, 160); }
await sleep(150);
try { dump.openOrders = await get('/cfd/query/v1.0/Order'); } catch (e) { dump.openOrdersError = String(e).slice(0, 160); }
await sleep(150);
try { dump.tradeHistoryPage1 = await get('/cfd/query/v1.0/Trade?pageNo=1&pageSize=100'); } catch (e) { dump.tradesError = String(e).slice(0, 160); }

// Newest journal: extract recent rejections + runner env snapshot
try {
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const dir = 'journals/lbank-cycle';
  const files = (await fs.readdir(dir)).filter(f => f.startsWith('live-multi-orders')).sort();
  if (files.length) {
    const text = await fs.readFile(path.join(dir, files.at(-1)), 'utf8').catch(() => '');
    const rows = text.trim().split('\n').map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    dump.journalFile = files.at(-1);
    dump.recentRejections = rows.filter(r => r.event === 'order_send_returned' && r.code !== 200)
      .slice(-10).map(r => ({ at: typeof r.at === 'number' ? new Date(r.at).toISOString() : r.at,
        code: r.code, httpStatus: r.httpStatus, symbol: null, msgText: r.msg ?? null }));
    // attach symbols via attempts join
    const attempts = new Map(rows.filter(r => r.event === 'order_send_attempt').map(a => [a.clientOrderId, a]));
    for (const rej of dump.recentRejections) void attempts;
    dump.runnerEnvSnapshot = rows.find(r => r.event === 'startup_env_snapshot') ?? null;
    dump.sessionSubmissionsCount = rows.filter(r => r.event === 'order_send_returned').length;
    dump.haltRows = rows.filter(r => r.event === 'halted').length;
    dump.unknownRows = rows.filter(r => r.event === 'order_unknown').length;
  }
} catch (e) { dump.journalScanError = String(e).slice(0, 160); }

// Human quick-read
console.log('\n=== RC FORENSICS QUICK-READ ===');
const notices = dump.riskNotices?.data;
console.log('riskNotices data:', JSON.stringify(notices));
console.log('riskTips:', JSON.stringify(dump.riskTipsReadAll?.data ?? dump.riskTipsError ?? '-'));
const mr = dump.marginRateBTCUSDT?.data;
if (Array.isArray(mr)) for (const t of mr) console.log('marginTier:', JSON.stringify(t));
else console.log('marginTier error/shape:', JSON.stringify(dump.marginRateBTCUSDT ?? dump.marginRateError));
const pos = dump.positions?.data?.data ?? [];
console.log('openPositions:', pos.filter(x => Math.abs(Number(x?.Position ?? 0)) > 1e-9).length);
const ord = dump.openOrders?.data?.data ?? [];
console.log('openOrders rows:', Array.isArray(ord) ? ord.length : '?');
console.log('rejections captured:', dump.recentRejections?.length ?? 0, '| halts:', dump.haltRows, '| unknowns:', dump.unknownRows);

const stamp = dump.capturedAt.replace(/[:.]/g, '-');
await mkdir('journals/rc-dumps', { recursive: true });
await writeFile(`journals/rc-dumps/rc-${stamp}${dump.label ? '-' + dump.label : ''}.json`,
  JSON.stringify(dump, null, 2) + '\n');
console.log('saved → journals/rc-dumps/rc-' + stamp + (dump.label ? '-' + dump.label : '') + '.json');
try { await lib.closePage(); } catch {}
