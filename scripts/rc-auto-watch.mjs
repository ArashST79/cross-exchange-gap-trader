#!/usr/bin/env node
// Passive watcher: tails the newest runner journal and, when venue-state risk
// signals stack up (order_unknown clusters or any non-200 submission), invokes
// scripts/rc-forensics.mjs automatically. Runs as a separate process — zero
// effect on runner performance (it only reads files at 5 s cadence).
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

const dir = process.env.RC_WATCH_DIR ?? 'journals/lbank-cycle';
const POLL_MS = Number(process.env.RC_WATCH_POLL_MS ?? 5000);
const UNKNOWN_THRESHOLD = Number(process.env.RC_UNKNOWN_THRESHOLD ?? 2);   // in window
const WINDOW_MS = Number(process.env.RC_WINDOW_MS ?? 600000);              // 10 min
const COOLDOWN_MS = Number(process.env.RC_DUMP_COOLDOWN_MS ?? 1800000);    // ≥30 min between dumps

let lastCount = null;
let unknownTimes = [];
let rejectSeenAt = null;
let lastDumpAt = 0;

function newest() {
  return new Promise(async resolve => {
    try {
      const files = (await fs.readdir(dir)).filter(f => f.startsWith('live-multi-orders')).sort();
      resolve(files.length ? path.join(dir, files.at(-1)) : null);
    } catch { resolve(null); }
  });
}

async function maybeDump(reason) {
  const now = Date.now();
  if (now - lastDumpAt < COOLDOWN_MS) return;
  lastDumpAt = now;
  console.log('[rc-watch]', reason, '→ capturing forensics');
  const child = spawn(process.execPath,
    ['scripts/rc-forensics.mjs', '--label=auto-' + String(now)],
    { stdio: 'inherit', cwd: process.cwd() });
  await new Promise(r => child.on('exit', r));
}

console.log(`[rc-watch] armed · poll=${POLL_MS}ms · unknownThreshold=${UNKNOWN_THRESHOLD}/${WINDOW_MS}ms · cooldown=${COOLDOWN_MS / 60000}min`);
while (true) {
  const file = await newest();
  if (!file) { await new Promise(r => setTimeout(r, POLL_MS)); continue; }
  const text = await fs.readFile(file, 'utf8').catch(() => '');
  const rows = text.trim().split('\n').map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  if (lastCount === null) lastCount = rows.length;
  if (rows.length > lastCount) {
    for (const r of rows.slice(lastCount)) {
      if (!r) continue;
      if (r.event === 'order_unknown') {
        const t = typeof r.at === 'number' ? r.at : (r.at?.wallMs ?? Date.now());
        unknownTimes.push(t);
        unknownTimes = unknownTimes.filter(x => x > Date.now() - WINDOW_MS);
        if (unknownTimes.length >= UNKNOWN_THRESHOLD) await maybeDump('unknown-storm x' + unknownTimes.length);
      }
      if (r.event === 'order_send_returned' && r.code !== 200) {
        rejectSeenAt = typeof r.at === 'number' ? r.at : (r.at?.wallMs ?? Date.now());
        await maybeDump('non-200 submission code=' + r.code);
      }
    }
    lastCount = rows.length;
  }
  await new Promise(r => setTimeout(r, POLL_MS));
}
