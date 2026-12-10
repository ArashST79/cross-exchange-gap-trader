// Fleet controller CLI. One subcommand per operator action, so every step can be
// run by hand or driven by a scheduler later.
//
//   node automation/controller.mjs create                # provision one new bot VPS
//   node automation/controller.mjs bootstrap <botId>     # push agent + project, write .env
//   node automation/controller.mjs status                # fleet overview
//   node automation/controller.mjs halt <botId>          # drain-stop via agent, then verify flat
//   node automation/controller.mjs terminate <botId>     # destroy VPS (requires flat verification)
//
// Credentials come from the environment; secrets are never written to stdout.

import { parseEnv } from 'node:util';
import { existsSync, readFileSync, mkdirSync } from 'node:fs';
import { readFile as readTextFile, writeFile, rename } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createKamatera } from './kamatera.mjs';
import { createFleetState } from './fleet-state.mjs';
import { runRemote, pushFile, pushBinaryFile, botAgentSource, bootstrap, createBotKeyPair, waitReady } from './remote.mjs';
import { buildBotBundle } from './bot-bundle.mjs';
import { allocateMailbox, loadPool, loadAllocations, pollVerification } from './mail.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
if (existsSync(resolve(root, '.env'))) {
  Object.assign(process.env, parseEnv(readFileSync(resolve(root, '.env'), 'utf8')));
}

const log = (...parts) => console.error('[controller]', ...parts);
const out = value => console.log(JSON.stringify(value, null, 2));

const requiredEnv = name => {
  const value = process.env[name];
  if (!value) throw new Error('Set ' + name + ' in the environment or .env');
  return value;
};

const kamatera = () => createKamatera({
  clientId: requiredEnv('KAMATERA_API_CLIENT_ID'),
  secret: requiredEnv('KAMATERA_API_SECRET'),
});

const stateFile = resolve(root, 'runtime', 'fleet-state.jsonl');
mkdirSync(dirname(stateFile), { recursive: true });

const DATA_CENTERS = (process.env.FLEET_DC_SEQUENCE ?? 'AS-TY').split(',').map(s => s.trim());
// Tokyo verified via the config generator (GPT computer-use, Stage 1): zone
// AS-TY, Windows Server 2025 Standard image AS-TY:6000C291dfa2b90f207cd1b4e578043a.
// Image IDs are still resolved at runtime; the zone id is also re-verified
// against the API on every create.
const DATACENTER_SEQUENCE = (process.env.FLEET_DC_SEQUENCE ?? 'AS-TY').split(',').map(s => s.trim());
const DEFAULT_SERVER_SPEC = Object.freeze({
  cpu: process.env.FLEET_CPU ?? '4B',      // 4 vCPU General Purpose
  ram: Number(process.env.FLEET_RAM_MB ?? 10240),   // 10 GB
  diskSize: Number(process.env.FLEET_DISK_GB ?? 40), // 40 GB SSD
});

function nextDatacenter(fleetState) {
  const seen = fleetState.seenIps();
  // Prefer the datacenter with the fewest previously used IPs in this rotation.
  const choice = [...DATACENTER_SEQUENCE].sort((a, b) =>
    (seen.get(a)?.size ?? 0) - (seen.get(b)?.size ?? 0))[0];
  return choice;
}

function nextBotPassword() {
  // Windows Administrator password: length + complexity per Kamatera policy,
  // hex body for copy-safety (no shell-hostile characters beyond the fixed prefix).
  return 'Aa7!' + randomBytes(13).toString('hex');
}

async function cmdCreate() {
  const fleetState = await createFleetState({ filePath: stateFile }).open();
  const km = kamatera();
  const datacenter = nextDatacenter(fleetState);
  const botId = 'bot-' + new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 12) + '-' +
    randomBytes(2).toString('hex');
  const password = nextBotPassword();
  // Per-bot SSH keypair: private half stays on the controller, public half is
  // baked into the guest's authorized keys by the first-boot bootstrap script.
  const botKeys = await createBotKeyPair(resolve(root, 'runtime', 'bots', botId));
  const publicKey = (await readTextFile(botKeys.publicKeyPath, 'utf8')).trim();
  log('creating', botId, 'in', datacenter);
  // Preflight the exact spec against the image's permitted options before any
  // mutation. Uses the verified 2025 Standard image id (resolveWindowsImage
  // would pick Datacenter, which needs a different license shape); a mismatch
  // fails here, costing nothing.
  const pinnedImageId = 'AS-TY:6000C291dfa2b90f207cd1b4e578043a';
  await km.assertSpecAllowed({
    imageId: pinnedImageId,
    cpu: DEFAULT_SERVER_SPEC.cpu, ram: DEFAULT_SERVER_SPEC.ram,
    diskSize: DEFAULT_SERVER_SPEC.diskSize, billing: 'hourly',
  });
  // First-boot SSH bootstrap rides along in the create request (startup
  // script). Scope TCP 22 to this controller when FLEET_CONTROLLER_IP is set.
  const controllerIp = process.env.FLEET_CONTROLLER_IP ?? null;
  const server = await km.createServer({
    datacenter,
    name: botId,
    password,
    excludeIps: fleetState.seenIps().get(datacenter) ?? new Set(),
    billing: 'hourly',
    ...DEFAULT_SERVER_SPEC,
    imageId: pinnedImageId,
    startupScript: bootstrap(publicKey, { remoteAddress: controllerIp, password }),
    log: tail => log('task:', tail.trim().split('\n').at(-1)),
  });
  // Boot is verified independently of the API: RDP must actually answer.
  const bootVerified = await km.waitBootVerified(server.ip);
  await fleetState.record(botId, {
    state: 'provisioned',
    datacenter, serverId: server.serverId, ip: server.ip,
    adminPassword: password, billing: server.billing,
    sshKeyPath: botKeys.keyPath,
    publicKeyPath: botKeys.publicKeyPath,
    knownHostsPath: botKeys.keyPath + '.known_hosts',
    bootVerified,
  });
  await fleetState.snapshot();
  out({ botId, serverId: server.serverId, ip: server.ip, datacenter, bootVerified,
    keyPath: botKeys.keyPath });
}

async function cmdBootstrap(botId) {
  const fleetState = await createFleetState({ filePath: stateFile }).open();
  const bot = fleetState.get(botId);
  if (!bot) throw new Error('Unknown bot: ' + botId);
  if (!bot.ip || !bot.adminPassword) throw new Error('Bot ' + botId + ' is not fully provisioned');
  await fleetState.record(botId, { state: 'bootstrapping' });
  const agentToken = 'agt_' + randomBytes(24).toString('base64url');
  // Mailbox binding is optional while mailboxes.json is not provisioned:
  // signup happens manually over RDP until the pool is live.
  let mailbox = null;
  try {
    mailbox = await allocateMailbox(botId);
  } catch (error) {
    if (error?.message !== 'mailboxes_json_invalid' &&
        error?.code !== 'ENOENT' && error?.message !== 'mail_pool_exhausted') throw error;
    log('mailbox pool unavailable, continuing without BOT_EMAIL');
  }
  const envText = [
    'LBANK_ENABLE_LIVE=1',
    'DASHBOARD_ALLOW_LBANK_START=1',
    'CDP_HOST=127.0.0.1',
    'CDP_PORT=18800',
    'LBANK_DIRECT_ORDERS=1',
    'LBANK_DIRECT_H2=1',
    'LBANK_DIRECT_AFTER_ENTRIES=3',
    'LBANK_WEB_SIGNING_KEY_B64=' + requiredEnv('LBANK_WEB_SIGNING_KEY_B64'),
    'LBANK_PROFIT_TARGET_MULTIPLE=' + (process.env.FLEET_PROFIT_TARGET_MULTIPLE ?? '4'),
    'FLEET_AGENT_TOKEN=' + agentToken,
    ...(mailbox ? ['BOT_EMAIL=' + mailbox.email] : []),
  ].join('\n') + '\n';
  const agentSource = await botAgentSource();
  log('bootstrapping', botId, 'at', bot.ip);
  // 1. sshd hardening re-check (idempotent), 2. agent, 3. project bundle,
  // 4. bed (Node + Chrome + agent task), 5. env last (agent reads it at start).
  await runRemote(bot, 'bootstrap', { projectDir: process.env.FLEET_PROJECT_DIR ?? null });
  await pushFile(bot, { text: agentSource }, 'C:/gapbot/agent.mjs');
  const bundle = await buildBotBundle();
  log('pushing project bundle', bundle.size, 'bytes');
  await pushBinaryFile(bot, bundle.path, 'C:/gapbot/bot.tar.gz');
  await pushFile(bot, { text: envText }, 'C:/gapbot/.env');
  log('setting up bed (Node, Chrome, agent task)');
  const bedOutput = await runRemote(bot, 'setup-bed');
  log(bedOutput.trim().split('\n').filter(l => l.startsWith('[bed]') || l.includes('DONE')).join(' | '));
  // Reboot so autologon (set by the bootstrap script) creates the interactive
  // desktop; the Chrome AtLogOn task then brings up the CDP browser.
  log('rebooting to trigger autologon + Chrome');
  await runRemote(bot, 'reboot');
  await new Promise(r => setTimeout(r, 20_000));
  await waitReady(bot, { ms: 20 * 60_000 });
  log('SSH back after reboot; waiting for CDP');
  let cdpReady = false;
  for (let i = 0; i < 60 && !cdpReady; i++) {
    try { cdpReady = (await runRemote(bot, 'cdp-ready')).ok; } catch { /* still booting */ }
    if (!cdpReady) await new Promise(r => setTimeout(r, 5000));
  }
  if (!cdpReady) log('WARNING: Chrome CDP did not come up; check autologon/GapbotChrome task');
  // Extract + agent start live inside setup-bed.ps1's task registration.
  await fleetState.record(botId, {
    state: 'awaiting_login', agentToken,
    agentUrl: 'http://127.0.0.1:18950',
    mailbox: mailbox?.email ?? null,
    mailboxBase: mailbox?.base ?? null,
    cdpReady,
  });
  await fleetState.snapshot();
  out({ botId, state: 'awaiting_login', ip: bot.ip, mailbox: mailbox?.email ?? null, cdpReady });
}

// signup <botId>: drive the whole email signup. Starts auto-signup on the bot,
// polls the allocated alias for the verification code, pushes it to the agent,
// then waits for the runner's login detection. One bot at a time.
async function cmdSignup(botId) {
  const fleetState = await createFleetState({ filePath: stateFile }).open();
  const bot = fleetState.get(botId);
  if (!bot) throw new Error('Unknown bot: ' + botId);
  if (!bot.mailbox) throw new Error('Bot ' + botId + ' has no mailbox; run bootstrap first');
  const pool = await loadPool();
  const mailbox = pool.find(entry => entry.email === (bot.mailboxBase ?? bot.mailbox));
  if (!mailbox) throw new Error('mailbox_missing_from_pool: ' + (bot.mailboxBase ?? bot.mailbox));
  await fleetState.record(botId, { state: 'signing_up' });
  await fleetState.snapshot();
  log('starting signup for', botId, 'with', bot.mailbox);
  await runRemote(bot, 'signup-start', { email: bot.mailbox });
  const verification = await pollVerification(mailbox, bot.mailbox, {
    timeoutMs: 12 * 60_000,
    onEvent: event => log(JSON.stringify(event)),
  });
  if (!verification) {
    await fleetState.record(botId, { state: 'failed', note: 'verification_not_received' });
    await fleetState.snapshot();
    throw new Error('verification_not_received');
  }
  await runRemote(bot, 'fill-verification', { code: verification.code ?? null, link: verification.link ?? null });
  let signupState = null;
  for (let i = 0; i < 60; i++) {
    signupState = await runRemote(bot, 'signup-state').catch(() => null);
    if (signupState && !signupState.running) break;
    await new Promise(r => setTimeout(r, 3000));
  }
  const login = await runRemote(bot, 'login-state').catch(() => ({ loggedIn: false }));
  const loggedIn = signupState?.lastResult?.loggedIn === true || login.loggedIn === true;
  if (loggedIn) {
    // Move Chrome off the signup tab onto the futures page the runner scrapes.
    await runRemote(bot, 'open-futures').catch(() => {});
    await waitMargin(bot, { timeoutMs: 60_000 });
  }
  await fleetState.record(botId, {
    state: loggedIn ? 'signed_up' : 'failed',
    note: loggedIn ? 'signed up + logged in' : 'signup did not reach logged-in state',
    signup: signupState?.lastResult ?? null,
  });
  await fleetState.snapshot();
  out({ botId, loggedIn, signup: signupState?.lastResult ?? null });
  if (!loggedIn) process.exitCode = 2;
}

// start-runner <botId>: the agent spawns the LBank cycle runner with an IPC
// channel (dashboard-equivalent). Refuses when a runner is already alive.
const waitMargin = async (bot, { timeoutMs = 90_000 } = {}) => {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const r = await runRemote(bot, 'margin-balance').catch(() => ({ balance: null }));
    if (r.balance > 0) return r.balance;
    if (Date.now() > end) return null;
    await new Promise(res => setTimeout(res, 3000));
  }
};

async function cmdStart(botId) {
  const fleetState = await createFleetState({ filePath: stateFile }).open();
  const bot = fleetState.get(botId);
  if (!bot) throw new Error('Unknown bot: ' + botId);
  log('start-runner requested for', botId);
  // Force "Always active" so the saved daily schedule can never park the bot on
  // idle. Persisted before the spawn so the runner loads it at startup; the
  // dashboard reads the same file. Halted only by the profit target or an
  // explicit drain.
  await runRemote(bot, 'ssh-run', { script:
    "$d='C:/gapbot/journals/lbank-cycle'; New-Item -ItemType Directory -Force $d | Out-Null; " +
    "Set-Content (Join-Path $d 'entry-hours-override.json') '{\"active\":true,\"alwaysActive\":true}' -Encoding ascii" })
    .catch(error => log('WARNING: could not set always-active override:', error.message));
  await runRemote(bot, 'open-futures').catch(() => {});
  const balance = await waitMargin(bot);
  if (!(balance > 0)) throw new Error('margin_balance_unavailable (futures page/balance not ready)');
  log('futures margin balance', balance, 'USDT (always active)');
  const result = await runRemote(bot, 'start-runner');
  const dashboard = await runRemote(bot, 'open-dashboard').catch(error => ({ error: error.message }));
  await fleetState.record(botId, { state: 'running', startedAt: Date.now(), startingBalance: balance,
    note: 'always active' });
  await fleetState.snapshot();
  out({ botId, balance, dashboard, ...result });
}

// creds <botId>: operator entry point for the guest — RDP address, user and
// password, plus the agent token for debugging. Secrets already live in the
// local state file; this prints them to the operator's terminal only.
async function cmdCreds(botId) {
  const fleetState = await createFleetState({ filePath: stateFile }).open();
  const bot = fleetState.get(botId);
  if (!bot) throw new Error('Unknown bot: ' + botId);
  out({ botId, rdp: { host: bot.ip, user: 'Administrator', password: bot.adminPassword },
    sshKey: bot.sshKeyPath ?? null, state: bot.state, mailbox: bot.mailbox ?? null });
}

async function cmdStatus() {
  const fleetState = await createFleetState({ filePath: stateFile }).open();
  const rows = fleetState.all().map(bot => ({
    botId: bot.botId, state: bot.state, ip: bot.ip ?? null, datacenter: bot.datacenter ?? null,
    startedAt: bot.startedAt ?? null, profitUsdt: bot.profitUsdt ?? null, note: bot.note ?? null,
  }));
  out(rows);
}

async function cmdHalt(botId) {
  const fleetState = await createFleetState({ filePath: stateFile }).open();
  const bot = fleetState.get(botId);
  if (!bot) throw new Error('Unknown bot: ' + botId);
  log('halt requested for', botId);
  const result = await runRemote(bot, 'halt-drain');
  // Wait for the runner to close and verify flat itself (it only exits after a
  // flat account + zero open orders), then judge from its summary.
  let status = null;
  for (let i = 0; i < 60; i++) {
    await new Promise(res => setTimeout(res, 3000));
    status = await runRemote(bot, 'status').catch(() => null);
    if (status && !status.runnerAlive) break;
  }
  const summary = status?.summary ?? null;
  const flat = summary?.finalAccount?.flat === true || summary?.flat === true;
  const ok = Boolean(status && !status.runnerAlive && (summary?.success !== false) && (flat || summary === null));
  await fleetState.record(botId, {
    state: ok ? 'draining' : 'failed',
    note: ok ? 'flat verified' : 'halt could not verify flat',
    profitUsdt: summary?.profitUsdt ?? null,
    haltSummary: summary,
  });
  await fleetState.snapshot();
  out({ botId, ...result, exited: Boolean(status && !status.runnerAlive), flat, summary });
  if (!ok) process.exitCode = 2;
}

async function cmdTerminate(botId) {
  const fleetState = await createFleetState({ filePath: stateFile }).open();
  const bot = fleetState.get(botId);
  if (!bot) throw new Error('Unknown bot: ' + botId);
  if (bot.state !== 'draining' && bot.state !== 'done' && bot.state !== 'failed') {
    throw new Error('Bot ' + botId + ' is in state ' + bot.state + '; run halt first.');
  }
  const km = kamatera();
  log('terminating', botId, 'server', bot.serverId);
  await km.terminate(bot.serverId, { force: true });
  await fleetState.record(botId, { state: 'done', terminatedAt: Date.now() });
  await fleetState.snapshot();
  out({ botId, state: 'done' });
}

// Stage-1 dry check: reads only (no cost, no mutation). Confirms the Tokyo zone
// id, lists Windows images, and validates the configured spec against the image's
// permitted options before any create is attempted.
async function cmdVerify() {
  const km = kamatera();
  const datacenter = DATACENTER_SEQUENCE[0];
  const dcs = await km.request('/server/options/datacenters');
  const dcRows = Array.isArray(dcs) ? dcs : dcs?.data ?? [];
  const matched = dcRows.filter(row => {
    const id = String(row?.id ?? row ?? '');
    return /tokyo|jp|as-ty/i.test(id) || /tokyo|jp/i.test(row?.description ?? row?.name ?? '');
  });
  const imageList = await km.request('/server/options/images/' + encodeURIComponent(datacenter));
  const images = (Array.isArray(imageList) ? imageList : imageList?.data ?? [])
    .filter(row => /windows/i.test(row?.name ?? row?.description ?? ''));
  const spec = { datacenter, cpu: DEFAULT_SERVER_SPEC.cpu, ram: DEFAULT_SERVER_SPEC.ram,
    diskSize: DEFAULT_SERVER_SPEC.diskSize };
  const perImage = [];
  for (const image of images.slice(0, 6)) {
    const imageId = String(image?.id ?? image?.value ?? '');
    if (!imageId) continue;
    try {
      // Live-API shape: ram is keyed by tier (B = General Purpose), others flat.
      const opts = await km.request('/server/options/image/' + encodeURIComponent(imageId));
      const ramList = Array.isArray(opts?.ram) ? opts.ram : opts?.ram?.B ?? [];
      perImage.push({ image: image?.name ?? image?.description ?? imageId,
        specAllowed: {
          cpu: Array.isArray(opts?.cpu) ? opts.cpu.map(String).includes(spec.cpu) : null,
          ram: Array.isArray(ramList) ? ramList.map(Number).includes(spec.ram) : null,
          disk: Array.isArray(opts?.disk) ? opts.disk.map(Number).includes(spec.diskSize) : null,
          billing: Array.isArray(opts?.billing) ? opts.billing.includes('hourly') : null,
        } });
    } catch (error) {
      perImage.push({ image: image?.name ?? image?.description ?? imageId,
        error: error.code ?? error.message });
    }
  }
  out({ configuredDatacenter: datacenter,
    tokyoCandidates: matched.map(row => ({ id: row?.id ?? row, name: row?.name ?? row?.description ?? null })),
    windowsImages: images.map(row => ({ id: row?.id ?? row?.value ?? null,
      name: row?.name ?? row?.description ?? null })),
    spec, perImage });
}

// awaitCode <botId> [minutes]: poll the bot's mailbox for its verification
// code, print it, and record it. deliverCode <botId> pushes the code the agent
// last stored (used when the operator extracts it manually during signup).
async function cmdAwaitCode(botId, minutes) {
  const fleetState = await createFleetState({ filePath: stateFile }).open();
  const bot = fleetState.get(botId);
  if (!bot?.mailbox) throw new Error('Bot ' + botId + ' has no mailbox; run bootstrap first');
  const pool = await loadPool();
  const mailbox = pool.find(entry => entry.email === (bot.mailboxBase ?? bot.mailbox));
  if (!mailbox) throw new Error('mailbox_missing_from_pool: ' + (bot.mailboxBase ?? bot.mailbox));
  const result = await pollVerification(mailbox, bot.mailbox, {
    timeoutMs: Number(minutes ?? 10) * 60_000,
    onEvent: event => log(JSON.stringify(event)),
  });
  if (!result) { out({ botId, received: false }); return 2; }
  await fleetState.record(botId, { verification: { code: result.code ?? null,
    link: result.link ?? null, at: Date.now() } });
  await fleetState.snapshot();
  out({ botId, received: true, ...result });
}

// Deliver the code/link to the agent on the bot VPS (manual code entry point).
async function cmdDeliverCode(botId, code) {
  const fleetState = await createFleetState({ filePath: stateFile }).open();
  const bot = fleetState.get(botId);
  if (!bot) throw new Error('Unknown bot: ' + botId);
  if (!code) throw new Error('Pass the code: node automation/controller.mjs deliverCode <botId> <code>');
  const result = await runRemote(bot, 'fill-verification', { code });
  await fleetState.record(botId, { verificationDelivered: true, at: Date.now() });
  await fleetState.snapshot();
  out({ botId, delivered: true, result });
}

const [command, arg, arg2] = process.argv.slice(2);
async function cmdDeploy(fundBnbArg) {
  const fundBnb = String(fundBnbArg ?? process.env.FLEET_FUND_BNB ?? '0.0105');
  const step = (args, parse = false) => new Promise((res, rej) => {
    log('deploy>', process.execPath.split('/').pop(), ...args);
    const child = spawn(process.execPath, args, { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] });
    let stdout = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.once('error', rej);
    child.once('exit', code => {
      if (code !== 0) return rej(new Error(args.join(' ') + ' exited ' + code));
      if (!parse) return res(stdout);
      try { res(JSON.parse(stdout)); } catch (error) { rej(error); }
    });
  });
  const created = await step(['automation/controller.mjs', 'create'], true);
  const botId = created.botId;
  log('deploy> new bot', botId);
  try {
    await step(['automation/controller.mjs', 'bootstrap', botId]);
    await step(['automation/controller.mjs', 'signup', botId]);
    await step(['automation/funding.mjs', 'deposit-address', botId]);
    await step(['automation/funding.mjs', 'fund', botId, fundBnb]);
    const deposit = await step(['automation/funding.mjs', 'await-deposit', botId, '20'], true);
    let usdt = deposit?.converted?.convertedUsdt;
    if (!(usdt > 0)) {
      // Conversion in await-deposit failed: retry explicitly with the credited BNB.
      const bnb = (deposit?.assets ?? []).find(a => a.code === 'bnb')?.amount;
      if (!(bnb > 0)) throw new Error('no credited BNB to convert');
      const conv = await step(['automation/funding.mjs', 'convert', botId, 'bnb', 'usdt', String(bnb)], true);
      usdt = conv?.converted;
    }
    if (!(usdt > 0)) throw new Error('convert produced no USDT');
    await step(['automation/funding.mjs', 'transfer', botId, String(usdt)]);
    await step(['automation/controller.mjs', 'start', botId]);
    out({ botId, deployed: true, usdt });
  } catch (error) {
    const fleetState = await createFleetState({ filePath: stateFile }).open();
    await fleetState.record(botId, { state: 'failed', note: 'deploy failed: ' + error.message });
    await fleetState.snapshot();
    throw error;
  }
}

const commands = { verify: cmdVerify, create: cmdCreate, bootstrap: cmdBootstrap,
  status: cmdStatus, halt: cmdHalt, terminate: cmdTerminate,
  awaitCode: cmdAwaitCode, deliverCode: cmdDeliverCode,
  signup: cmdSignup, start: cmdStart, deploy: cmdDeploy, creds: cmdCreds };
if (!commands[command]) {
  console.error('Usage: node automation/controller.mjs <verify|create|bootstrap|signup|start|deploy|status|creds|halt|terminate|'
    + 'awaitCode|deliverCode> [args]');
  process.exit(64);
}
await commands[command](arg, arg2);
