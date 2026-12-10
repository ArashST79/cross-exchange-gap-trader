// Remote transport into a bot VPS: SSH (Ed25519, key-only) with PowerShell over
// EncodedCommand. Transport shape from the Task-3 probe (GPT, computer use):
//   - SSH worked only after guest-side OpenSSH setup; see BOOTSTRAP below.
//   - File push streams base64 over SSH stdin (avoids Windows argv limits).
//   - ready() polls `whoami` every 5 s for up to 20 min from first WAN IP.
//
// bot: {ip, adminPassword, serverId, botId, sshKeyPath, knownHostsPath}

import { execFile, spawn } from 'node:child_process';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { randomBytes } from 'node:crypto';
import { botAgentSource } from './agent-bundle.mjs';

const exec = promisify(execFile);

// Windows OpenSSH emits a `#< CLIXML` header line on stderr for PowerShell
// commands (PowerShell's CLIXML serialization stream). It is noise, not an
// error — strip it so execFile's nonzero-exit stderr reporting stays clean.
function stripClixml(text = '') {
  return text.replace(/^#< CLIXML\r?\n/, '');
}

// Guest-side bootstrap: installs OpenSSH Server, installs the controller's
// Ed25519 public key for Administrator, locks auth to key-only, sets sshd
// automatic, opens TCP 22. Returned as a single `powershell.exe
// -EncodedCommand <base64>` invocation — Task-3b proved the raw-multiline form
// breaks (here-string quoting was mangled in startupScript.ps1), while
// base64-EncodedCommand carries the script unmodified through any writer.
// Injected via `cloudcli server create --script-file bootstrap.ps1` (the
// Kamatera startup-script mechanism, confirmed to execute on first boot).
export function bootstrap(key, { remoteAddress, password } = {}) {
  const pub = key.trim().split(/\s+/).slice(0, 2).join(' ');
  if (!/^ssh-ed25519 [A-Za-z0-9+/]+=*$/.test(pub)) throw Error('Expected an Ed25519 public key');
  if (password && /'/.test(password)) throw Error("Password may not contain a single quote");
  // When a controller IP is configured, TCP 22 is scoped to it. Open-to-any is
  // only for development before a permanent controller exists.
  const ruleArgs = remoteAddress ? `-RemoteAddress '${remoteAddress}'` : '';
  const script = String.raw`$ErrorActionPreference = 'Stop'
if (!(Get-Service sshd -ErrorAction SilentlyContinue)) {
  Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0 | Out-Null
}
$dir = Join-Path $env:ProgramData 'ssh'
New-Item -ItemType Directory -Force $dir | Out-Null
$logDir = Join-Path $dir 'logs'
New-Item -ItemType Directory -Force $logDir | Out-Null
# Host-key and service dirs need explicit admin+SYSTEM control; without the
# (OI)(CI) inheritance flags sshd refuses its host keys on some images
# (fresh-boot-proof repair fix, Task 3c).
foreach ($folder in @($dir, $logDir)) {
  icacls $folder /inheritance:r /grant:r '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-18:(OI)(CI)F' | Out-Null
  if ($LASTEXITCODE) { throw "Cannot secure $folder" }
}
$keyFile = Join-Path $dir 'administrators_authorized_keys'
Set-Content -LiteralPath $keyFile -Value '${pub}' -Encoding ascii
icacls $keyFile /inheritance:r /grant:r '*S-1-5-32-544:F' '*S-1-5-18:F' | Out-Null
if ($LASTEXITCODE) { throw 'Unable to secure administrators_authorized_keys' }
$config = Join-Path $dir 'sshd_config'
@'
PubkeyAuthentication yes
PasswordAuthentication no
AllowUsers administrator
AuthorizedKeysFile __PROGRAMDATA__/ssh/administrators_authorized_keys
Subsystem sftp C:/Windows/System32/OpenSSH/sftp-server.exe
'@ | Set-Content -LiteralPath $config -Encoding ascii
Set-Service -Name sshd -StartupType Automatic
Restart-Service -Name sshd -ErrorAction Stop
# Auto-logon so the interactive desktop exists headlessly after a reboot; the
# Chrome AtLogOn task (setup-bed.ps1) then starts the CDP browser with no RDP.
if (${password ? "$true" : "$false"}) {
  $w = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'
  Set-ItemProperty $w AutoAdminLogon '1'
  Set-ItemProperty $w DefaultUserName 'Administrator'
  Set-ItemProperty $w DefaultDomainName $env:COMPUTERNAME
  Set-ItemProperty $w DefaultPassword '${password ?? ''}'
}
if (!(Get-NetFirewallRule -Name Controller-SSH -ErrorAction SilentlyContinue)) {
  New-NetFirewallRule -Name Controller-SSH -DisplayName 'Controller SSH' -Direction Inbound -Protocol TCP -LocalPort 22 -Profile Any -Action Allow ${ruleArgs} | Out-Null
}
# Subsystem sftp was added so scp works for large pushes (a >20 KB stdin
# base64 push hangs this guest's PowerShell; scp is the large-file path).`;
  // The script travels as one base64 EncodedCommand line: no quoting survives
  // to the guest parser, so the writer (cloudcli startupScript.ps1) cannot
  // mangle it the way the raw form was mangled in the Task-3b diagnosis.
  return 'powershell.exe -NoProfile -NonInteractive -EncodedCommand ' +
    Buffer.from(script, 'utf16le').toString('base64');
}

// One bot's SSH session: run(script) -> stdout, ready(ms) -> first success,
// push(text, remotePath) -> base64 over stdin written by guest PowerShell.
export function sshSession({ host, keyPath, knownHostsPath }) {
  const args = ['-F', '/dev/null', '-T', '-i', resolve(keyPath),
    '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes',
    '-o', 'ConnectTimeout=5', '-o', 'ConnectionAttempts=1',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'UserKnownHostsFile=' + resolve(knownHostsPath),
    'Administrator@' + host];
  async function run(script, { timeoutMs = 20_000 } = {}) {
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    // stderr carries PowerShell CLIXML progress records that can reach megabytes
    // (Invoke-WebRequest download progress); drain it to a string with a generous
    // cap instead of letting execFile's combined limit kill the call.
    const { stdout, stderr } = await exec('ssh', [...args,
      'powershell.exe -NoProfile -NonInteractive -EncodedCommand ' + encoded],
    { timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 32 * 1024 * 1024 });
    return stripClixml(stdout);
  }
  async function ready({ ms = 20 * 60_000, pollMs = 5000, onFail } = {}) {
    const end = Date.now() + ms;
    for (;;) {
      try { return (await run('whoami')).trim(); }
      catch (error) {
        if (/REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(error.stderr ?? '') ||
            error.code === 'ENOENT') throw error;
        if (Date.now() >= end) throw error;
        if (onFail) onFail(error);
        await sleep(pollMs);
      }
    }
  }
  async function push(text, remotePath) {
    // The guest must Trim(): stdin ends with a newline (ssh writes the stream
    // as-is; a trailing LF makes FromBase64String throw "illegal character").
    // Proven live: without Trim a 120-byte test file arrives as a 0-byte file
    // plus a FormatException; with it the roundtrip is byte-identical.
    const script = String.raw`$ErrorActionPreference='Stop'; ` +
      `$d=Split-Path -Parent '${remotePath}'; New-Item -ItemType Directory -Force $d | Out-Null; ` +
      `[IO.File]::WriteAllBytes('${remotePath}',[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()))`;
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const child = exec('ssh', [...args,
      'powershell.exe -NoProfile -NonInteractive -EncodedCommand ' + encoded],
    { timeout: 10 * 60_000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 });
    child.child.stdin.on('error', () => {});
    child.child.stdin.end(Buffer.from(text, 'utf8').toString('base64'));
    await child;
  }
  return { run, ready, push };
}

// --- controller-facing ops -------------------------------------------------

// Push payload size limit: the SSH exec channel carries one base64 line over
// stdin. tar.gz of src/ is ~0.3 MB, so 60 MB raw is a generous ceiling.
const MAX_PUSH_BYTES = 60 * 1024 * 1024;

// Ed25519 keypair for one bot. The private key stays on the controller; the
// public key goes into the guest's administrators_authorized_keys at bootstrap.
export async function createBotKeyPair(directory) {
  const { spawnSync } = await import('node:child_process');
  await mkdir(directory, { recursive: true });
  const keyPath = resolve(directory, 'bot-ed25519');
  const result = spawnSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-q', '-f', keyPath],
    { encoding: 'utf8' });
  if (result.status !== 0) throw new Error('ssh_keygen_failed: ' + result.stderr);
  return { keyPath, publicKeyPath: keyPath + '.pub' };
}

export { botAgentSource };

// Bot-side agent push: agent source + per-bot env, then start it.
export async function bootstrapBot(bot, { agentSource, envText }) {
  const session = sshSession({ host: bot.ip, keyPath: bot.sshKeyPath,
    knownHostsPath: bot.knownHostsPath });
  await session.ready();
  await session.push(agentSource, 'C:/gapbot/agent.mjs');
  await session.push(envText, 'C:/gapbot/.env');
  return session;
}

// runRemote / pushFile: the stable interface the controller calls. The transport
// is SSH (Ed25519 key-only). At create time the controller injects the guest
// bootstrap (bootstrap(pub) output) via the Kamatera startup script so first
// boot ends with sshd reachable — the Task-3b CloudCLI path, proven to execute.
//
// Agent endpoints are authenticated with FLEET_AGENT_TOKEN from the guest's
// C:/gapbot/.env (the agent reads it at startup; SSH sessions read it from the
// file — it is not in the SYSTEM environment).
export async function waitReady(bot, opts = {}) {
  const session = sshSession({ host: bot.ip, keyPath: bot.sshKeyPath,
    knownHostsPath: bot.knownHostsPath });
  return session.ready(opts);
}

export async function runRemote(bot, action, payload = {}) {
  const session = sshSession({ host: bot.ip, keyPath: bot.sshKeyPath,
    knownHostsPath: bot.knownHostsPath });
  const tokenExpr = `$tok = ([IO.File]::ReadAllText('C:/gapbot/.env') | Select-String -Pattern 'FLEET_AGENT_TOKEN=(.+)' ).Matches[0].Groups[1].Value;`;
  switch (action) {
    case 'bootstrap': {
      // bootstrap(pub) already returns a full `powershell.exe
      // -EncodedCommand <base64>` invocation (Task-3b form). The state record
      // stores publicKeyPath, not the key text — read it when needed.
      let publicKey = bot.publicKey ?? null;
      if (!publicKey && bot.publicKeyPath) {
        publicKey = (await readFile(bot.publicKeyPath, 'utf8')).trim();
      }
      const encoded = bootstrap(publicKey ?? '', {
        remoteAddress: process.env.FLEET_CONTROLLER_IP ?? null,
        password: bot.adminPassword ?? null,
      }).replace(
        /^powershell\.exe -NoProfile -NonInteractive -EncodedCommand /, '');
      const { stdout } = await exec('ssh', [...sessionArgs(bot),
        'powershell.exe -NoProfile -NonInteractive -EncodedCommand ' + encoded],
      { timeout: 120_000, killSignal: 'SIGKILL' });
      return stripClixml(stdout);
    }
    case 'setup-bed': {
      // Installs Node + Chrome, registers the agent + Chrome scheduled tasks.
      // The script is pushed via sftp and executed as a file: its base64
      // exceeds the Windows OpenSSH command-line limit for EncodedCommand
      // ("The command line is too long" live-proven at ~15 KB base64).
      const scriptPath = new URL('./guest/setup-bed.ps1', import.meta.url);
      await pushBinaryFile(bot, scriptPath, 'C:/gapbot/setup-bed.ps1');
      const out = await session.run(
        `& 'C:/gapbot/setup-bed.ps1'`, { timeoutMs: 25 * 60_000 });
      return out;
    }
    case 'agent-start': {
      const out = await session.run('Start-ScheduledTask -TaskName GapbotAgent; Start-Sleep 2; (Get-ScheduledTask -TaskName GapbotAgent).State');
      return out;
    }
    case 'reboot': {
      // Fire and forget: the SSH connection is cut by the reboot.
      try { await session.run('shutdown.exe /r /t 0 /f', { timeoutMs: 15_000 }); } catch { /* connection drops */ }
      return { rebooting: true };
    }
    case 'cdp-ready': {
      const out = await session.run(
        `try { Invoke-RestMethod -Uri http://127.0.0.1:18800/json/version -TimeoutSec 3 | Out-Null; 'ok' } catch { 'no' }`);
      return { ok: out.trim() === 'ok' };
    }
    case 'ssh-hotfix-sftp': {
      // Adds the sftp subsystem line to the running guest's sshd_config and
      // restarts sshd. In-flight fix for bots bootstrapped before the
      // Subsystem line was added to bootstrap(); scp needs it for large pushes.
      const out = await session.run(
        `$cfg = 'C:/ProgramData/ssh/sshd_config'; ` +
        `$c = [IO.File]::ReadAllText($cfg); ` +
        `if ($c -notmatch 'Subsystem\\s+sftp') { ` +
        `[IO.File]::AppendAllText($cfg, "Subsystem sftp C:/Windows/System32/OpenSSH/sftp-server.exe\`r\`n"); ` +
        `Restart-Service -Name sshd -ErrorAction Stop; Write-Output 'sftp_added' } ` +
        `else { Write-Output 'sftp_present' }`);
      return out;
    }
    case 'open-dashboard': {
      const out = await session.run(tokenExpr +
        ` Invoke-RestMethod -Uri http://127.0.0.1:18950/open-dashboard -Method Post` +
        ` -Headers @{Authorization='Bearer ' + $tok} | ConvertTo-Json`);
      return JSON.parse(out);
    }
    case 'open-futures': {
      const out = await session.run(tokenExpr +
        ` Invoke-RestMethod -Uri http://127.0.0.1:18950/open-futures -Method Post` +
        ` -Headers @{Authorization='Bearer ' + $tok} | ConvertTo-Json`);
      return JSON.parse(out);
    }
    case 'margin-balance': {
      const out = await session.run(tokenExpr +
        ` Invoke-RestMethod -Uri http://127.0.0.1:18950/margin-balance` +
        ` -Headers @{Authorization='Bearer ' + $tok} | ConvertTo-Json`);
      return JSON.parse(out);
    }
    case 'signup-start': {
      const out = await session.run(tokenExpr +
        ` Invoke-RestMethod -Uri http://127.0.0.1:18950/signup -Method Post` +
        ` -ContentType 'application/json' -Body (@{email='${payload.email ?? ''}'} | ConvertTo-Json)` +
        ` -Headers @{Authorization='Bearer ' + $tok} | ConvertTo-Json`);
      return JSON.parse(out);
    }
    case 'signup-state': {
      const out = await session.run(tokenExpr +
        ` Invoke-RestMethod -Uri http://127.0.0.1:18950/signup-state` +
        ` -Headers @{Authorization='Bearer ' + $tok} | ConvertTo-Json -Depth 6`);
      return JSON.parse(out);
    }
    case 'start-runner': {
      const out = await session.run(tokenExpr +
        ` Invoke-RestMethod -Uri http://127.0.0.1:18950/start-runner -Method Post` +
        ` -ContentType 'application/json' -Body '{}'` +
        ` -Headers @{Authorization='Bearer ' + $tok} | ConvertTo-Json`);
      return JSON.parse(out);
    }
    case 'halt-drain': {
      const out = await session.run(tokenExpr +
        ` Invoke-RestMethod -Uri http://127.0.0.1:18950/halt-drain -Method Post` +
        ` -Headers @{Authorization='Bearer ' + $tok} | ConvertTo-Json`);
      return JSON.parse(out);
    }
    case 'status': {
      const out = await session.run(tokenExpr +
        ` Invoke-RestMethod -Uri http://127.0.0.1:18950/status` +
        ` -Headers @{Authorization='Bearer ' + $tok} | ConvertTo-Json -Depth 5`);
      return JSON.parse(out);
    }
    case 'login-state': {
      const out = await session.run(tokenExpr +
        ` Invoke-RestMethod -Uri http://127.0.0.1:18950/login-state` +
        ` -Headers @{Authorization='Bearer ' + $tok} | ConvertTo-Json`);
      return JSON.parse(out);
    }
    case 'ssh-run': {
      // Generic PowerShell passthrough for the funding automation: runs a
      // script string on the guest and returns stdout (same channel as the
      // other agent actions; no token or agent dependency).
      const out = await session.run(payload.script ?? '', { timeoutMs: payload.timeoutMs ?? 60_000 });
      return out;
    }
    case 'fill-verification': {
      // Delivers the extracted verification code/link to the agent, which
      // persists it for the signup flow (last-verification.json).
      const out = await session.run(
        `$code = '${payload.code ?? ''}'; $link = '${payload.link ?? ''}';` + tokenExpr +
        `Invoke-RestMethod -Uri http://127.0.0.1:18950/fill-verification -Method Post` +
        ` -ContentType 'application/json' -Body (@{code=$code;link=$link} | ConvertTo-Json)` +
        ` -Headers @{Authorization='Bearer ' + $tok} | ConvertTo-Json`);
      return JSON.parse(out);
    }
    default: throw new Error('unknown_remote_action: ' + action);
  }
}

function sessionArgs(bot) {
  return ['-F', '/dev/null', '-T', '-i', resolve(bot.sshKeyPath),
    '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes',
    '-o', 'ConnectTimeout=5', '-o', 'ConnectionAttempts=1',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'UserKnownHostsFile=' + resolve(bot.knownHostsPath),
    'Administrator@' + bot.ip];
}

export async function pushFile(bot, content, remotePath) {
  const session = sshSession({ host: bot.ip, keyPath: bot.sshKeyPath,
    knownHostsPath: bot.knownHostsPath });
  const text = content.text ?? await readFile(content.localPath, 'utf8');
  if (Buffer.byteLength(text, 'utf8') > MAX_PUSH_BYTES) {
    throw new Error('push_payload_too_large: ' + remotePath);
  }
  // Small text files (agent, .env) ride the proven stdin path; anything large
  // goes via scp through a temp file (the >20 KB stdin hang).
  if (Buffer.byteLength(text, 'utf8') <= 20_000) {
    await session.push(text, remotePath);
    return { path: remotePath, bytes: Buffer.byteLength(text, 'utf8'), via: 'stdin' };
  }
  const { mkdtemp, writeFile: writeTmp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(resolve(tmpdir(), 'push-'));
  const temp = resolve(dir, 'payload.bin');
  await writeTmp(temp, Buffer.from(text, 'utf8'));
  try {
    return await pushBinaryFile(bot, temp, remotePath);
  } finally {
    await import('node:fs/promises').then(fs => fs.rm(dir, { recursive: true, force: true }));
  }
}

// Pushes ride sftp in batch mode: the exec-stdin base64 path hangs this guest
// above ~100 KB (live-proven: 8 KB / 40 KB / 104856 B arrive, 102396 B and
// 383628 B never do — flaky at any size via Node's execFile stdin), while sftp
// moved the exact 287719-byte bundle that timed out, SHA-256-verified
// (f8ff5cff…040). The guest's sshd_config needs the sftp subsystem: new bots
// get it from bootstrap(); running ones via runRemote 'ssh-hotfix-sftp'.
// sftp paths must use the /C:/... form (OpenSSH sftp-server on Windows maps
// drives under a virtual root).
export async function pushBinaryFile(bot, localPathOrBuffer, remotePath) {
  const bytes = Buffer.isBuffer(localPathOrBuffer)
    ? localPathOrBuffer
    : await readFile(localPathOrBuffer);
  let localPath = localPathOrBuffer;
  if (Buffer.isBuffer(bytes)) {
    // sftp needs a real file: stage buffers in a temp file next to the runtime dir.
    const { mkdtemp, writeFile: writeTmp } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const dir = await mkdtemp(resolve(tmpdir(), 'push-buf-'));
    localPath = resolve(dir, 'payload.bin');
    await writeTmp(localPath, bytes);
  }
  const sftpPath = /^\/[A-Za-z]:\//.test(remotePath) ? remotePath : '/' + remotePath;
  try {
    await new Promise((resolveP, rejectP) => {
      const child = spawn('sftp', ['-F', '/dev/null',
        '-i', resolve(bot.sshKeyPath),
        '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes',
        '-o', 'ConnectTimeout=5', '-o', 'StrictHostKeyChecking=accept-new',
        '-o', 'UserKnownHostsFile=' + resolve(bot.knownHostsPath),
        '-b', '-', 'Administrator@' + bot.ip],
      { stdio: ['pipe', 'ignore', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.stdin.end(`put "${localPath}" "${sftpPath}"\n`);
      child.once('error', rejectP);
      child.once('exit', code => code === 0
        ? resolveP()
        : rejectP(new Error('sftp_put_failed: ' + stderr.slice(0, 300))));
    });
  } finally {
    if (Buffer.isBuffer(localPathOrBuffer)) {
      await import('node:fs/promises').then(fs => fs.rm(resolve(localPath, '..'), { recursive: true, force: true }));
    }
  }
  return { path: remotePath, bytes: bytes.length, via: 'sftp' };
}
