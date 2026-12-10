// Builds the bot tarball pushed to every VPS: the trading script and its
// imports, without trading data or local state. One command, no build step:
//   node automation/bot-bundle.mjs       # writes runtime/bot-bundle.tar.gz, prints bytes
//   node automation/bot-bundle.mjs --check  # prints the file list only
//
// Layout on the guest (C:/gapbot): package.json, scripts/, src/, plus
// .env.example for the runner's prepareEnv defaults. Everything else (journals,
// chrome profile, agent, real .env) is guest-local.

import { spawn } from 'node:child_process';
import { mkdir, stat, readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const botRoot = resolve(root, 'bot');
const OUT = resolve(root, 'runtime', 'bot-bundle.tar.gz');

// Paths relative to the repo root, exactly what the runner needs. The manifest
// lives in code so a reviewer sees the shipped set without a tar listing.
export const BUNDLE_PATHS = Object.freeze([
  'package.json',
  'scripts/run-lbank-cycle.mjs',
  'scripts/auto-signup.mjs',
  'src/',
  'docs/lbank-cycle.md',
]);

// Repo root arg keeps the command testable without touching the real tree.
export function bundleCommand(repoRoot = botRoot) {
  const args = ['-czf', OUT, '--transform', 's,^,bot/,', ...BUNDLE_PATHS];
  return { cmd: 'tar', args, cwd: repoRoot };
}

export async function buildBotBundle({ repoRoot = botRoot, outFile = OUT } = {}) {
  await mkdir(dirname(outFile), { recursive: true });
  const { cmd, args, cwd } = bundleCommand(repoRoot);
  const result = await new Promise((resolveP, rejectP) => {
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', rejectP);
    child.once('exit', code => code === 0 ? resolveP() : rejectP(new Error('tar_failed: ' + stderr.slice(0, 400))));
  });
  const { size } = await stat(outFile);
  return { path: outFile, size };
}

// Top-level members of the tarball; a guest-side sanity check compares against
// the expected set before extracting.
export async function botBundleSha256(outFile = OUT) {
  const { createHash } = await import('node:crypto');
  const buf = await readFile(outFile);
  return createHash('sha256').update(buf).digest('hex');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes('--check');
  if (check) {
    // Build (or reuse) the real bundle, then list it: the reviewer sees the
    // exact shipped member set, not a parallel path.
    await buildBotBundle();
    const list = await new Promise((resolveP, rejectP) => {
      const child = spawn('tar', ['-tzf', OUT], { stdio: ['ignore', 'pipe', 'inherit'] });
      let out = '';
      child.stdout.on('data', c => { out += c; });
      child.once('error', rejectP);
      child.once('exit', code2 => code2 === 0 ? resolveP(out.split('\n').filter(Boolean)) : rejectP(new Error('tar_list_failed')));
    });
    console.log(JSON.stringify(list, null, 2));
  } else {
    const result = await buildBotBundle();
    console.log(JSON.stringify({ path: result.path, bytes: result.size, sha256: await botBundleSha256() }, null, 2));
  }
}
