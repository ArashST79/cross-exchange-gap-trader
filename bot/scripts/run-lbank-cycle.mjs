import {mkdir} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
if(process.env.LBANK_ENABLE_LIVE!=='1'){console.error('Live trading is disabled. Set LBANK_ENABLE_LIVE=1 after reviewing docs/lbank-cycle.md.');process.exit(1);}
const runtime=process.env.LBANK_RUNTIME_DIR?resolve(process.env.LBANK_RUNTIME_DIR):fileURLToPath(new URL('../journals/lbank-cycle/',import.meta.url));
await mkdir(runtime,{recursive:true});process.chdir(runtime);
const plan='fee-recovery.json';
const {existsSync}=await import('node:fs');
if (process.env.LBANK_PRESET !== 'kharaki2' && existsSync(plan)) {
  const {runPlan}=await import('../src/live/fee-recovery.mjs');
  await runPlan(plan);
} else await import('../src/run-lbank-cycle.mjs');
