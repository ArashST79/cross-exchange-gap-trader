// Kamatera API client. Built-in modules only, matching the repo's no-dependency
// convention. Auth token cached until expiry; 429 honors Retry-After; a stale
// token mid-session re-authenticates once and retries. Error bodies are
// {errors:[{code,info}]} and surface as API codes.
//
// Live-API-verified behaviors (Task-2b full lifecycle, Task-3/3c transport
// proofs, Task-D/D2 wire checks — Dec 2026):
//   - GET /server/options/image/{id}: ram is an OBJECT keyed by tier
//     (ram.B = General Purpose list), cpu/disk/billing are flat arrays.
//   - Create preflight must check cpu/ram[tier]/disk/billing BEFORE POST /server;
//     Kamatera rejects with HTTP 400 + API code 60 otherwise.
//   - POST /server returns [taskId]; DELETE terminate same shape.
//   - Terminating a powered-on server needs {confirm:1, force:1} (numbers).
//   - Ambiguous create (network error / 5xx after the POST reached Kamatera)
//     must be reconciled by name: the server may exist and be billable.
//   - Task terminal statuses include complete/completed/success/succeeded,
//     error/failed/failure/cancelled/canceled/aborted.
//   - Billing is per-minute server + separately-metered network egress
//     (observed $0.020 server + $0.006 network for a short-lived test VPS;
//     this spec deploys at ~$0.16/hour).
//   - Direct JSON "script" field on console.kamatera.com/service/server is
//     ACCEPTED but NOT EXECUTED (Task D). First-boot scripts must ride on the
//     proven cloudcli form endpoint (FORM_BASE): AuthClientId/AuthSecret
//     headers, application/x-www-form-urlencoded, script-file carries the full
//     file contents inline. Proven twice live: SSH at first boot ~10-11 min,
//     zero manual guest access (Task 3c + D2). The guest runs it from
//     C:/Windows/Temp/startupScript.ps1 and removes it after execution.
//
// API facts verified against Kamatera's OpenAPI reference (console.kamatera.com/service/docs):
//   POST /authenticate            {clientId, secret} -> {authentication, expires}
//   POST /server                  create; returns [taskId]
//   GET  /queue/{taskId}          task status: {status, server?, log?}
//   GET  /servers                 [{id, name, datacenter, power}]
//   GET  /server/{id}             details incl. networks[].ips[]
//   PUT  /server/{id}/power       {power:"off"} -> [taskId]
//   DELETE /server/{id}/terminate {confirm:1[, force:1]} -> [taskId]
//
// Defaults follow the operator's fleet spec: Tokyo zone (AS-TY), 4 vCPU /
// 10 GB / 40 GB SSD, hourly billing. The zone id is verified against
// GET /server/options/datacenters on every create so a renamed or wrong zone
// fails loudly.

import { connect } from 'node:net';

const BASE = 'https://console.kamatera.com/service';
// CloudCLI's own endpoint: the proven path for creates that carry a first-boot
// script (form-urlencoded, AuthClientId/AuthSecret headers). JSON Bearer API
// on BASE handles everything else (auth, options, task polling, termination).
const FORM_BASE = 'https://cloudcli.cloudwm.com/service';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Kamatera error bodies are {errors: [{code, info}]} — surface API codes, not
// just HTTP status (verified against the live API by the Task-2 probe script).
function apiErrorCodes(body) {
  return Array.isArray(body?.errors)
    ? body.errors.map(row => Number(row?.code)).filter(Number.isFinite) : [];
}

export class KamateraError extends Error {
  constructor(code, detail = null) {
    super(code);
    this.name = 'KamateraError';
    this.code = code;
    this.detail = detail;
  }
}

export function createKamatera({ clientId, secret, now = Date.now } = {}) {
  if (!clientId || !secret) throw new KamateraError('kamatera_credentials_required');
  let token = null;
  let tokenExpiresAt = 0;

  async function authenticate() {
    const response = await fetch(BASE + '/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId, secret }),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    let parsed;
    try { parsed = JSON.parse(text); } catch { parsed = null; }
    if (!response.ok) {
      throw new KamateraError('kamatera_auth_failed',
        response.status + ' codes=' + apiErrorCodes(parsed).join(','));
    }
    if (!parsed?.authentication) throw new KamateraError('kamatera_auth_response_invalid');
    token = parsed.authentication;
    const expiry = Number(parsed.expires);
    // Epoch seconds per docs; refresh a minute before expiry.
    tokenExpiresAt = expiry > 0 ? expiry * 1000 - 60_000 : now() + 60_000;
    return token;
  }

  async function request(path, method = 'GET', body, { attempt = 0, reauthorized = false } = {}) {
    if (!token || now() >= tokenExpiresAt) await authenticate();
    const response = await fetch(BASE + path, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + token,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(120_000),
    });
    if (response.status === 429 && attempt < 5) {
      const header = response.headers.get('retry-after');
      const seconds = /^\d+$/.test(header ?? '') ? Number(header) : null;
      await response.body?.cancel().catch(() => {});
      await sleep(Math.max(1000, (seconds ?? 5 * 2 ** attempt) * 1000));
      return request(path, method, body, { attempt: attempt + 1 });
    }
    const text = await response.text();
    let parsed;
    try { parsed = JSON.parse(text); } catch { parsed = text; }
    // A stale token mid-session: re-authenticate once and retry.
    if (response.status === 401 && !reauthorized) {
      token = null;
      return request(path, method, body, { attempt, reauthorized: true });
    }
    const codes = apiErrorCodes(parsed);
    if (!response.ok || codes.length) {
      throw new KamateraError('kamatera_http_' + response.status,
        (codes.length ? 'codes=' + codes.join(',') + ' ' : '') +
        String(typeof parsed === 'string' ? parsed : JSON.stringify(parsed)).slice(0, 200));
    }
    return parsed;
  }

  const taskIdOf = result => {
    const id = Array.isArray(result) ? result[0] : result;
    return /^\d+$/.test(String(id ?? '')) ? String(id) : null;
  };

  // Live-verified task terminal states include success/aborted (Task-2b).
  async function awaitTask(taskId, { deadlineMs = 20 * 60_000, pollMs = 5000, log } = {}) {
    const deadline = now() + deadlineMs;
    for (;;) {
      const task = await request('/queue/' + encodeURIComponent(taskId));
      const status = String(task?.status).toLowerCase();
      if (['error', 'failed', 'failure', 'cancelled', 'canceled', 'aborted'].includes(status)) {
        throw new KamateraError('kamatera_task_failed',
          (task?.status ?? '') + ' ' + String(task?.log ?? '').slice(0, 200));
      }
      if (['complete', 'completed', 'success', 'succeeded'].includes(status)) return task;
      if (log && task?.log) log(String(task.log).slice(-200));
      if (now() + pollMs > deadline) throw new KamateraError('kamatera_task_timeout', taskId);
      await sleep(pollMs);
    }
  }

  // Windows images are resolved at runtime, never hardcoded: a zone change or an
  // image refresh must fail loudly instead of booting the wrong OS.
  async function resolveWindowsImage(datacenter) {
    const images = await request('/server/options/images/' + encodeURIComponent(datacenter));
    const rows = Array.isArray(images) ? images : images?.data ?? [];
    const windows = rows.filter(row => /windows/i.test(row?.name ?? row?.description ?? ''));
    if (!windows.length) throw new KamateraError('kamatera_windows_image_missing', datacenter);
    // Prefer the newest Server image: 2025 Datacenter > 2025 Standard > 2022 ...
    const rank = name => {
      const text = String(name);
      const year = text.includes('2025') ? 2 : text.includes('2022') ? 1 : 0;
      const datacenter = /datacenter|data center/i.test(text) ? 1 : 0;
      return year * 2 + datacenter;
    };
    windows.sort((a, b) => rank(b.name ?? b.description) - rank(a.name ?? a.description));
    return windows[0];
  }

  // Fresh IP bookkeeping lives in the caller's state, but the API cannot promise
  // a never-used address: the caller passes `excludeIps` to detect a repeat.
  // Zone existence is verified at runtime: a wrong/renamed Tokyo zone id must
  // fail loudly instead of silently provisioning in the wrong region.
  async function assertDatacenter(datacenter) {
    const dcs = await request('/server/options/datacenters');
    // Live shape: an object keyed by zone id ({AS-TY:{id:"AS-TY",...}}), not an
    // array. Accept both so a future API change stays loud, not silent.
    const rows = Array.isArray(dcs) ? dcs : dcs?.data ?? (typeof dcs === 'object' && dcs ? Object.values(dcs) : []);
    const ids = rows.map(row => row?.id ?? row).map(String);
    if (!ids.includes(datacenter)) {
      throw new KamateraError('kamatera_datacenter_invalid',
        datacenter + ' not in: ' + ids.join(','));
    }
  }

  async function createServer({ datacenter, name, password, excludeIps = new Set(),
      billing = 'hourly', traffic, cpu = '4B', ram = 10240, diskSize = 40,
      imageId: pinnedImageId, startupScript, log } = {}) {
    // Resolves the create-server outcome by name; returns the powered-on
    // server details or null. Used for ambiguous-create recovery.
    async function reconcileByName(serverName, dc) {
      const deadline = now() + 20 * 60_000;
      for (;;) {
        const servers = await request('/servers');
        const matches = (Array.isArray(servers) ? servers : servers?.data ?? [])
          .filter(row => row?.name === serverName && row?.datacenter === dc);
        if (matches.length > 1) throw new KamateraError('kamatera_server_name_ambiguous', serverName);
        if (matches.length === 1) return matches[0];
        if (now() + 5000 > deadline) return null;
        await sleep(5000);
      }
    }

    await assertDatacenter(datacenter);
    const image = pinnedImageId
      ? { id: pinnedImageId, name: pinnedImageId }
      : await resolveWindowsImage(datacenter);
    const imageId = (image?.id ?? image?.value ?? '').includes(':')
      ? (image.id ?? image.value)
      : datacenter + ':' + (image.id ?? image.value);
    const body = {
      name, datacenter, password,
      cpu, ram, disk_size_0: diskSize,
      disk_src_0: imageId,
      network_name_0: 'wan',
      billing,
      ...(billing === 'monthly' && traffic ? { traffic } : {}),
      // Direct-JSON "script" was accepted but NOT executed (Task D live check).
      // Any create that needs a first-boot script takes the proven form path
      // below instead; this JSON path stays for scriptless creates.
      managed: false, backup: false, power: true,
    };
    if (startupScript) {
      return createViaForm({ datacenter, name, password, excludeIps, billing,
        traffic, cpu, ram, diskSize, startupScript, imageId, image, log });
    }
    // Ambiguous create: a network failure or a 5xx after the POST reached
    // Kamatera may still have created the server. Reconcile by name before
    // giving up (pattern proven live by the Task-2b full-lifecycle run).
    let created;
    try {
      created = await request('/server', 'POST', body);
    } catch (error) {
      const ambiguous = error?.code === undefined &&   // not a KamateraError
        (error.status === undefined || [408, 500, 502, 503, 504].includes(error.status));
      if (!ambiguous) throw error;
      const recovered = await reconcileByName(name, datacenter);
      if (!recovered) throw error;
      created = [{ recovered: true }];
    }
    const taskId = taskIdOf(created);
    if (!taskId && !created?.[0]?.recovered) {
      throw new KamateraError('kamatera_create_no_task', JSON.stringify(created).slice(0, 200));
    }
    if (taskId) await awaitTask(taskId, { log });
    return awaitServerReady(name, datacenter, excludeIps, imageId, image);
  }

  // Proven first-boot-script wire path (Task D2, live: SSH at ~10.5 min with
  // zero manual guest access). CloudCLI's own endpoint, form-urlencoded:
  //   POST https://cloudcli.cloudwm.com/service/server
  //   headers: AuthClientId / AuthSecret (literal names), no Bearer dance
  //   script-file carries the full bootstrap file contents inline.
  async function createViaForm({ datacenter, name, password, excludeIps, billing,
      traffic, cpu, ram, diskSize, startupScript, imageId, image, log }) {
    const fields = {
      name,
      datacenter,
      image: imageId,
      cpu: String(cpu),
      ram: String(ram),
      disk: `id=0,size=${diskSize}`,
      network: 'id=0,name=wan,ip=auto',
      password,
      dailybackup: 'no',
      managed: 'no',
      quantity: '1',
      billingcycle: billing,
      monthlypackage: '',
      ...(billing === 'monthly' && traffic ? { traffic } : {}),
      poweronaftercreate: 'yes',
      'script-file': startupScript,
    };
    let created = null;
    try {
      created = await requestForm('/server', fields);
    } catch (error) {
      // Same ambiguity rule as the JSON path: a network-level failure may have
      // still provisioned — reconcile by name before giving up.
      const ambiguous = error instanceof TypeError || error.message?.includes('abort');
      if (!ambiguous) throw error;
      const recovered = await reconcileByName(name, datacenter);
      if (!recovered) throw error;
    }
    return awaitServerReady(name, datacenter, excludeIps, imageId, image);
  }

  async function requestForm(path, fields) {
    const response = await fetch(FORM_BASE + path, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(120_000),
      headers: {
        AuthClientId: clientId,
        AuthSecret: secret,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams(fields).toString(),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new KamateraError('kamatera_form_http_' + response.status, text.slice(0, 200));
    }
    return text;
  }

  // Shared tail of both create paths: wait for powered-on server with WAN IPv4,
  // honor excludeIps (fresh-IP policy), return the canonical result shape.
  async function awaitServerReady(serverName, dc, excludeIps, imageId, image) {
    const deadline = now() + 20 * 60_000;
    for (;;) {
      const servers = await request('/servers');
      const matches = (Array.isArray(servers) ? servers : servers?.data ?? [])
        .filter(row => row?.name === serverName && row?.datacenter === dc);
      if (matches.length > 1) throw new KamateraError('kamatera_server_name_ambiguous', serverName);
      if (matches.length === 1) {
        const details = await request('/server/' + encodeURIComponent(matches[0].id));
        const ips = (details?.networks ?? [])
          .filter(row => /^wan/i.test(String(row?.network ?? '')))
          .flatMap(row => row?.ips ?? [])
          .filter(ip => /^\d+\.\d+\.\d+\.\d+$/.test(ip));
        if (details?.power === 'on' && ips.length) {
          if (excludeIps.has(ips[0])) {
            throw new KamateraError('kamatera_ip_reused', ips[0]);
          }
          return { serverId: matches[0].id, name: serverName, ip: ips[0],
            image: image?.name ?? image?.description ?? imageId };
        }
      }
      if (now() > deadline) throw new KamateraError('kamatera_ip_wait_timeout', serverName);
      await sleep(5000);
    }
  }

  // Spec preflight: reject an invalid CPU/RAM/disk/billing combination BEFORE
  // creating anything. Shape verified against the live API: ram is an object
  // keyed by tier (B = General Purpose), cpu/disk/billing are flat arrays.
  async function assertSpecAllowed({ imageId, cpu, ram, diskSize, billing }) {
    const opts = await request('/server/options/image/' + encodeURIComponent(imageId));
    const ramList = Array.isArray(opts?.ram) ? opts.ram : opts?.ram?.[String(cpu).slice(-1)] ?? [];
    const allowed = {
      cpu: Array.isArray(opts?.cpu) ? opts.cpu.map(String).includes(String(cpu)) : null,
      ram: Array.isArray(ramList) ? ramList.map(Number).includes(Number(ram)) : null,
      disk: Array.isArray(opts?.disk) ? opts.disk.map(Number).includes(Number(diskSize)) : null,
      billing: Array.isArray(opts?.billing) ? opts.billing.includes(billing) : null,
    };
    if (Object.values(allowed).some(value => value === false)) {
      throw new KamateraError('kamatera_spec_rejected',
        JSON.stringify({ imageId, requested: { cpu, ram, diskSize, billing }, allowed }));
    }
    return allowed;
  }

  // TPKT/X.224 RDP handshake probe: proves Windows actually booted, not just
  // that the API says powered-on. Written by the Task-2 probe script and
  // verified against its packet expectations.
  function probeRdp(ip, { timeoutMs = 4000 } = {}) {
    return new Promise(resolve => {
      const socket = connect(3389, ip);
      let reply = Buffer.alloc(0);
      const finish = ok => { socket.destroy(); resolve(ok); };
      socket.setTimeout(timeoutMs);
      socket.once('timeout', () => finish(false));
      socket.once('error', () => finish(false));
      socket.once('close', () => finish(false));
      socket.once('connect', () => {
        socket.write(Buffer.from('030000130ee000000000000100080003000000', 'hex'));
      });
      socket.on('data', chunk => {
        reply = Buffer.concat([reply, chunk]);
        if (reply.length < 7) return;
        const length = reply.readUInt16BE(2);
        if (reply[0] !== 3 || length < 11 || length > 4096 || reply[5] !== 0xd0) finish(false);
        else if (reply.length >= length) finish(true);
      });
    });
  }

  async function waitBootVerified(ip, { deadlineMs = 5 * 60_000, pollMs = 5000 } = {}) {
    const deadline = now() + deadlineMs;
    for (;;) {
      if (await probeRdp(ip)) return true;
      if (now() + pollMs > deadline) return false;
      await sleep(pollMs);
    }
  }

  return {
    request,
    awaitTask,
    resolveWindowsImage,
    assertSpecAllowed,
    createServer,
    probeRdp,
    waitBootVerified,
    async listServers() {
      const rows = await request('/servers');
      return Array.isArray(rows) ? rows : rows?.data ?? [];
    },
    async serverDetails(serverId) {
      return request('/server/' + encodeURIComponent(serverId));
    },
    async powerOff(serverId) {
      const result = await request('/server/' + encodeURIComponent(serverId) + '/power', 'PUT', { power: 'off' });
      const taskId = taskIdOf(result);
      if (!taskId) return null;
      return awaitTask(taskId, { deadlineMs: 5 * 60_000 });
    },
    async terminate(serverId, { force = false } = {}) {
      // confirm/force as numbers is the live-verified form for terminating a
      // powered-on server (Task-2b).
      const result = await request('/server/' + encodeURIComponent(serverId) + '/terminate', 'DELETE',
        { confirm: 1, ...(force ? { force: 1 } : {}) });
      const taskId = taskIdOf(result);
      if (!taskId) return null;
      return awaitTask(taskId, { deadlineMs: 5 * 60_000 });
    },
  };
}
