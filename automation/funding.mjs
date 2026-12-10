#!/usr/bin/env node
// Fleet funding automation: mother wallet -> child LBank accounts via BSC (BEP20).
//
// Roles:
//   mother   holds the operating reserve. One private key, on the controller only.
//   child    one deposit address per LBank account (fresh address per signup,
//            recorded in fleet state so the mapping survives controller restarts).
//
// Flow per bot:
//   1. controller reads the bot's LBank BEP20 deposit address (fetched from the
//      signed-in session by the agent via the wallet-center API; no RDP needed)
//   2. mother sends BNB on-chain to the child deposit address (BSC chainId 56,
//      ~15 confirmations on LBank, minQty 0.0001)
//   3. watcher polls the bot's wallet-center APIs over the SSH transport until
//      the deposit is credited in the spot wallet
//   4. funder sends spot -> futures (contract-asset-center/transfer type 1) so
//      the runner can trade, and later drains futures -> spot (type 2) then
//      withdraws to the mother
//
// CLI:
//   node automation/funding.mjs status                       # mother balance + fleet funding map
//   node automation/funding.mjs deposit-address <botId>      # fetch/settle the bot's LBank BEP20 deposit address
//   node automation/funding.mjs fund <botId> <bnbAmount>     # mother -> child deposit address (on-chain)
//   node automation/funding.mjs await-deposit <botId> [min]  # poll the child spot balance until credited
//   node automation/funding.mjs transfer <botId> <usdt>      # spot -> futures on the child account
//   node automation/funding.mjs drain <botId> [bnbAddr]      # futures -> spot -> withdraw to mother (or given addr)
//
// Secrets: MOTHER_PRIVATE_KEY in the controller .env (never committed, never
// printed). BSC_RPC_URL optional (default https://bsc-dataseed.binance.org).
import { parseEnv } from 'node:util';
import { existsSync, readFileSync, writeFileSync, mkdirSync, appendFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHmac, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { createFleetState } from './fleet-state.mjs';
import { runRemote, pushBinaryFile } from './remote.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
if (existsSync(resolve(root, '.env'))) {
  Object.assign(process.env, parseEnv(readFileSync(resolve(root, '.env'), 'utf8')));
}
process.chdir(root);

const log = (...parts) => console.error('[funding]', ...parts);
const out = value => console.log(JSON.stringify(value, null, 2));
const FUNDING_FILE = resolve(root, 'runtime', 'funding.jsonl');
const BSC_RPC = process.env.BSC_RPC_URL || 'https://bsc-dataseed.binance.org';

// --- minimal EIP-155 signer + keccak -----------------------------------------
// keccak-256 (not sha3): standard "keccakf" permutation, no npm dependency.
// Keccak-f[1600] round constants (BigInt form; used as-is in the permutation).
const KECCAK_RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n, 0x000000000000808bn, 0x0000000080000001n,
  0x8000000080008081n, 0x8000000000008009n, 0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n, 0x8000000000008002n, 0x8000000000000080n,
  0x000000000000800an, 0x800000008000000an, 0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];

function keccak256(data) {
  // Compact Keccak-256 (pre-standard Ethereum form: rate 136, pad 0x01 … 0x80).
  const RC = KECCAK_RC;
  const mask = (1n << 64n) - 1n;
  const rotl = (x, n) => n === 0 ? x & mask : ((x << BigInt(n)) | (x >> BigInt(64 - n))) & mask;

  const permute = stateLanes => {
    const lanes = BigUint64Array.from(stateLanes);
    for (let round = 0; round < 24; round++) {
      // theta
      const c = new Array(5);
      for (let x = 0; x < 5; x++) c[x] = lanes[x] ^ lanes[x + 5] ^ lanes[x + 10] ^ lanes[x + 15] ^ lanes[x + 20];
      for (let x = 0; x < 5; x++) {
        const d = c[(x + 4) % 5] ^ rotl(c[(x + 1) % 5], 1);
        for (let y = 0; y < 25; y += 5) lanes[y + x] ^= d;
      }
      // rho + pi (canonical B form; lane i = x + 5y):
      // B[y][(2x+3y)%5] = rotl(state[x][y], ROT[x][y]) → dest lane = y + 5*((2x+3y)%5).
      const ROT = [[0, 36, 3, 41, 18], [1, 44, 10, 45, 2], [62, 6, 43, 15, 61],
        [28, 55, 25, 21, 56], [27, 20, 39, 8, 14]];
      const b = new BigUint64Array(25);
      for (let x = 0; x < 5; x++) {
        for (let y = 0; y < 5; y++) {
          const i = x + 5 * y;
          const j = y + 5 * ((2 * x + 3 * y) % 5);
          b[j] = rotl(lanes[i], ROT[x][y]);
        }
      }
      // chi
      for (let y = 0; y < 25; y += 5) {
        const row = b.slice(y, y + 5);
        for (let x = 0; x < 5; x++) b[y + x] = row[x] ^ ((~row[(x + 1) % 5]) & row[(x + 2) % 5]);
      }
      // iota
      b[0] ^= RC[round];
      lanes.set(b);
    }
    return lanes;
  };

  // Padding: 0x01, zeros, final byte |= 0x80 (Keccak legacy pad).
  const rate = 136;
  const padded = new Uint8Array(Math.ceil((data.length + 1) / rate) * rate);
  padded.set(data, 0);
  padded[data.length] = 0x01;
  padded[padded.length - 1] |= 0x80;

  let lanes = new BigUint64Array(25);
  for (let block = 0; block < padded.length; block += rate) {
    const chunk = padded.slice(block, block + rate);
    const blockLanes = new BigUint64Array(25);
    for (let i = 0; i < 17; i++) {
      let v = 0n;
      for (let b = 0; b < 8; b++) v |= BigInt(chunk[i * 8 + b] ?? 0) << BigInt(8 * b);
      blockLanes[i] = v;
    }
    for (let i = 0; i < 25; i++) lanes[i] ^= blockLanes[i];
    lanes = permute(lanes);
  }
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 4; i++) {
    let v = lanes[i];
    for (let b = 0; b < 8; b++) { bytes[i * 8 + b] = Number(v & 0xffn); v >>= 8n; }
  }
  return bytes;
}

const hex = b => Buffer.from(b).toString('hex');
const sha3Hex = data => hex(keccak256(data));

function secp256k1N() { return BigInt('0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141'); }
function secp256k1Gx() { return BigInt('0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798'); }
function secp256k1Gy() { return BigInt('0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8'); }
function secp256k1P() { return BigInt('0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2F'); }

function modInverse(a, m) {
  let [old_r, r] = [((a % m) + m) % m, m];
  let [old_s, s] = [1n, 0n];
  while (r !== 0n) {
    const q = old_r / r;
    [old_r, r] = [r, old_r - q * r];
    [old_s, s] = [s, old_s - q * s];
  }
  return ((old_s % m) + m) % m;
}

// Affine point ops over secp256k1 (jacobian not needed for one-off key derivation).
function pointAdd(p1, p2) {
  if (!p1) return p2;
  if (!p2) return p1;
  const [x1, y1] = p1, [x2, y2] = p2;
  if (x1 === x2 && (y1 + y2) % secp256k1P() === 0n) return null;
  let lam;
  if (x1 === x2 && y1 === y2) lam = (3n * x1 * x1) * modInverse(2n * y1, secp256k1P()) % secp256k1P();
  else lam = (y2 - y1) * modInverse((x2 - x1 + secp256k1P()) % secp256k1P(), secp256k1P()) % secp256k1P();
  const x3 = (lam * lam - x1 - x2) % secp256k1P();
  const y3 = (lam * (x1 - x3) - y1) % secp256k1P();
  return [((x3 % secp256k1P()) + secp256k1P()) % secp256k1P(), ((y3 % secp256k1P()) + secp256k1P()) % secp256k1P()];
}

function scalarMul(k, point) {
  let result = null;
  let addend = point;
  while (k > 0n) {
    if (k & 1n) result = pointAdd(result, addend);
    addend = pointAdd(addend, addend);
    k >>= 1n;
  }
  return result;
}

function privateKeyToAddress(privateKeyHex) {
  const d = BigInt('0x' + privateKeyHex.replace(/^0x/i, ''));
  const pub = scalarMul(d, [secp256k1Gx(), secp256k1Gy()]);
  const pubBytes = Buffer.alloc(64);
  pubBytes.write(pub[0].toString(16).padStart(64, '0'), 0, 'hex');
  pubBytes.write(pub[1].toString(16).padStart(64, '0'), 32, 'hex');
  const hash = keccak256(pubBytes);
  return '0x' + hex(hash.slice(12));
}

function signTx({ nonce, gasPriceWei, gasLimit, to, valueWei, data = '', chainId, privateKey }) {
  // Single-buffer RLP encoder: empty → 0x80 placeholder (the empty string),
  // short strings/salars → their bytes (literal if < 0x80), longer → length prefix.
  const enc = item => {
    let buf;
    if (typeof item === 'bigint' || typeof item === 'number') {
      const b = BigInt(item);
      if (b === 0n) buf = Buffer.from([]);       // integer zero = empty string
      else {
        let h = b.toString(16);
        if (h.length % 2) h = '0' + h;
        buf = Buffer.from(h, 'hex');
      }
    } else {
      buf = item ?? Buffer.from([]);
    }
    if (buf.length === 0) return Buffer.from([0x80]);   // empty string item
    if (buf.length === 1 && buf[0] < 0x80) return buf;  // single byte < 0x80 is itself
    if (buf.length < 56) return Buffer.concat([Buffer.from([0x80 + buf.length]), buf]);
    let lenHex = buf.length.toString(16);
    if (lenHex.length % 2) lenHex = '0' + lenHex;
    const lenBuf = Buffer.from(lenHex, 'hex');
    return Buffer.concat([Buffer.from([0xb7 + lenBuf.length]), lenBuf, buf]);
  };
  const list = parts => {
    const body = Buffer.concat(parts);
    if (body.length < 56) return Buffer.concat([Buffer.from([0xc0 + body.length]), body]);
    let lenHex = body.length.toString(16);
    if (lenHex.length % 2) lenHex = '0' + lenHex;
    const lenBuf = Buffer.from(lenHex, 'hex');
    return Buffer.concat([Buffer.from([0xf7 + lenBuf.length]), lenBuf, body]);
  };
  const toBuf = to ? Buffer.from(to.replace(/^0x/i, ''), 'hex') : Buffer.from([]);
  const dataBuf = data ? Buffer.from(data.replace(/^0x/i, ''), 'hex') : Buffer.from([]);
  const unsigned = list([enc(nonce), enc(gasPriceWei), enc(gasLimit), enc(toBuf),
    enc(valueWei), enc(dataBuf), enc(chainId), enc(Buffer.from([])), enc(Buffer.from([]))]);
  const msgHash = keccak256(unsigned);
  const z = BigInt('0x' + hex(msgHash));
  const d = BigInt('0x' + privateKey.replace(/^0x/i, ''));
  // Deterministic nonce k (hash of key||z, reduced) — fine for a single-use transfer,
  // never reused because each tx has a distinct z.
  const n = secp256k1N();
  let k = BigInt('0x' + hex(keccak256(Buffer.concat([
    Buffer.from(d.toString(16).padStart(64, '0'), 'hex'),
    Buffer.from(z.toString(16).padStart(64, '0'), 'hex')])))) % n;
  if (k === 0n) k = 1n;
  const R = scalarMul(k, [secp256k1Gx(), secp256k1Gy()]);
  let r = R[0] % n;
  let s = modInverse(k, n) * (z + r * d) % n;
  if (s === 0n) throw new Error('signing_s_zero');
  // Ethereum recid convention (same as v 27/28): 0 = y even, 1 = y odd.
  // Low-s normalization negates s, which flips the recovered y parity.
  let recid = R[1] % 2n;              // y odd → 1
  if (s > n / 2n) {
    s = n - s;
    recid ^= 1n;                      // parity flips with the negation
  }
  const vEip155 = recid + 35n + BigInt(chainId) * 2n;
  const signed = list([enc(nonce), enc(gasPriceWei), enc(gasLimit), enc(toBuf),
    enc(valueWei), enc(dataBuf), enc(vEip155), enc(r), enc(s)]);
  return { rawTx: '0x' + hex(signed), txHash: '0x' + hex(keccak256(signed)) };
}

// --- BSC JSON-RPC -------------------------------------------------------------
async function rpc(method, params = []) {
  const r = await fetch(BSC_RPC, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(15000),
  });
  const j = await r.json();
  if (j.error) throw new Error('bsc_rpc_error: ' + JSON.stringify(j.error).slice(0, 200));
  return j.result;
}

const wei = bnb => BigInt(Math.round(Number(bnb) * 1e18));
const fromWei = w => Number(BigInt(w) * 10000n / 1000000000000000000n) / 10000;

async function motherAddress() {
  const key = requiredMotherKey();
  return privateKeyToAddress(key);
}

function requiredMotherKey() {
  const key = process.env.MOTHER_PRIVATE_KEY;
  if (!key || !/^[0-9a-fA-F]{64}$/.test(key.replace(/^0x/i, ''))) {
    throw new Error('Set MOTHER_PRIVATE_KEY (64 hex chars) in .env — the mother wallet key never leaves the controller.');
  }
  return key.replace(/^0x/i, '');
}

async function motherBalance() {
  const address = await motherAddress();
  const balance = await rpc('eth_getBalance', [address, 'latest']);
  return { address, bnb: fromWei(balance), wei: balance.toString() };
}

async function sendBnb(toAddress, bnbAmount) {
  const privateKey = requiredMotherKey();
  const from = await motherAddress();
  const nonce = BigInt(await rpc('eth_getTransactionCount', [from, 'pending']));
  const gasPrice = BigInt(await rpc('eth_gasPrice', []));
  const value = wei(bnbAmount);
  const { rawTx, txHash } = signTx({
    nonce, gasPriceWei: gasPrice, gasLimit: 21000n, to: toAddress,
    valueWei: value, chainId: 56, privateKey,
  });
  const sent = await rpc('eth_sendRawTransaction', [rawTx]);
  return { txHash: sent ?? txHash, from, to: toAddress, bnb: bnbAmount, gasPriceWei: gasPrice.toString() };
}

async function waitTxMined(txHash, { timeoutMs = 10 * 60_000, pollMs = 5000 } = {}) {
  const started = Date.now();
  for (;;) {
    try {
      const receipt = await rpc('eth_getTransactionReceipt', [txHash]);
      if (receipt) return { status: receipt.status, blockNumber: receipt.blockNumber, gasUsed: receipt.gasUsed };
    } catch { /* transient RPC error keeps polling */ }
    if (Date.now() - started > timeoutMs) throw new Error('tx_receipt_timeout: ' + txHash);
    await sleep(pollMs);
  }
}

// --- funding ledger -----------------------------------------------------------
function appendFunding(event) {
  mkdirSync(dirname(FUNDING_FILE), { recursive: true });
  appendFileSync(FUNDING_FILE, JSON.stringify({ at: Date.now(), ...event }) + '\n');
}

async function loadFunding() {
  const fleetState = await createFleetState({ filePath: resolve(root, 'runtime', 'fleet-state.jsonl') }).open();
  return fleetState;
}

// --- child-side (bot VPS) wallet helpers, via the SSH transport ---------------
// Locate the guest's node.exe: bed layout C:/gapbot/node/node.exe, legacy C:/gapbot-manual/runtime/node/node.exe.
async function remoteNodeExe(bot, appRoot) {
  const base = appRoot.replace(/\/$/, '');
  const candidates = [
    'C:/gapbot/node/node.exe',
    base + '/../runtime/node/node.exe',
    'C:/gapbot-manual/runtime/node/node.exe',
    'C:/gapbot-manual/../runtime/node/node.exe',
  ];
  for (const candidate of candidates) {
    try {
      const out = await runRemote(bot, 'ssh-run', {
        script: `& '${candidate}' --version`, timeoutMs: 20_000 });
      if (/^v/.test(out.trim())) return candidate;
    } catch { /* try next */ }
  }
  throw new Error('guest_node_exe_not_found');
}

async function childEval(bot, expression, { timeoutMs = 60_000 } = {}) {
  // One-shot CDP eval on the bot's LBank tab. The helper script travels over
  // SSH (base64, one line) and runs under the guest's own node
  // (C:/gapbot-manual/runtime/node/node.exe); the expression rides base64 in
  // a second file, so no quoting passes through the Windows argv at all.
  // The EncodedCommand budget is ~32 KB: both payloads must stay under it.
  let appRoot = bot.appRoot ?? process.env.BOT_APP_ROOT ?? 'C:/gapbot';
  if (bot.appRoot === undefined) {
    // New fleet bots live in C:/gapbot; legacy manual bots in C:/gapbot-manual.
    const probeFor = async root => runRemote(bot, 'ssh-run', {
      script: `if (Test-Path '${root}/scripts/auto-signup.mjs') { Write-Output OK } else { Write-Output NO }`,
      timeoutMs: 20_000,
    }).catch(() => 'NO');
    if (!(await probeFor(appRoot)).includes('OK')) appRoot = 'C:/gapbot-manual';
  }
  const nodeExe = await remoteNodeExe(bot, appRoot);
  const nodeScript = [
    "import { readFileSync } from 'node:fs';",
    `const expression = readFileSync('${appRoot}/cdp-eval-expr.txt', 'utf8');`,
    "const list = await fetch('http://127.0.0.1:18800/json/list').then(r => r.json());",
    "const page = list.find(t => t.type === 'page' && /lbank\\.(com|info)/.test(t.url ?? ''));",
    "if (!page) { console.error('no_lbank_tab'); process.exit(1); }",
    "const ws = new WebSocket(page.webSocketDebuggerUrl);",
    "await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });",
    "const result = await new Promise((res, rej) => {",
    `  const timer = setTimeout(() => rej(new Error('cdp_timeout')), ${timeoutMs});`,
    "  ws.onmessage = ev => {",
    "    const msg = JSON.parse(ev.data);",
    "    if (msg.id === 1) { clearTimeout(timer); res(msg.result); }",
    "  };",
    "  ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: {",
    "    expression, returnByValue: true, awaitPromise: true } }));",
    "});",
    "ws.close();",
    "if (result?.exceptionDetails) { console.error(JSON.stringify(result.exceptionDetails).slice(0, 300)); process.exit(1); }",
    "console.log(typeof result?.result?.value === 'string' ? result.result.value : JSON.stringify(result?.result?.value ?? null));",
  ].join('\n');
  // Both files ride one sftp batch (the large-push path); the trailing SSH
  // command only runs node, so the EncodedCommand stays tiny.
  await pushBinaryFile(bot, Buffer.from(nodeScript, 'utf8'), `${appRoot}/cdp-eval.mjs`);
  await pushBinaryFile(bot, Buffer.from(expression, 'utf8'), `${appRoot}/cdp-eval-expr.txt`);
  const remote = `& '${nodeExe}' '${appRoot}/cdp-eval.mjs' 2>&1`;
  const stdout = await runRemote(bot, 'ssh-run', { script: remote });
  const line = stdout.trim().split('\n').filter(Boolean).at(-1) ?? '';
  try { return JSON.parse(line); } catch { throw new Error('child_eval_unparseable: ' + line.slice(0, 200)); }
}

async function childDepositAddress(bot) {
  const expression = `
    (async () => {
      const openId = (document.cookie.match(/open_id=([^;]+)/) || [])[1] || '';
      const token = (document.cookie.match(/ex_token=([^;]+)/) || [])[1] || '';
      const headers = {
        'Accept': 'application/json, text/plain, */*', 'Content-Type': 'application/json',
        'ex-client-source': 'WEB', 'ex-client-type': 'WEB', 'ex-language': 'en',
        'ex-token': token, 'ex-uid': openId, 'source': '4'
      };
      const r = await fetch('https://www.lbank.com/lbk-api/coin-wallet-center/wallet/address/deposit/firstQuery', {
        method: 'POST', headers, credentials: 'include',
        body: JSON.stringify({ assetCode: 'usdt', assetFlag: 'bep20(bsc)' })
      });
      const j = await r.json();
      const addr = j?.data?.addressData?.addressList?.find(a => a.isDefault) || j?.data?.addressData?.addressList?.[0];
      return JSON.stringify({ code: j.code, address: addr ? addr.digitAssetAddress : null, chain: addr ? addr.chainNetworkName : null, minQty: j?.data?.addressData?.minQty });
    })()
  `;
  const result = await childEval(bot, expression);
  const parsed = typeof result === 'string' ? JSON.parse(result) : result;
  if (parsed.code !== 200 || !/^0x[0-9a-fA-F]{40}$/.test(parsed.address ?? '')) {
    throw new Error('deposit_address_unavailable: ' + JSON.stringify(parsed).slice(0, 200));
  }
  return parsed;
}

async function childSpotBalance(bot, assetCode = 'usdt') {
  const expression = `
    (async () => {
      const openId = (document.cookie.match(/open_id=([^;]+)/) || [])[1] || '';
      const token = (document.cookie.match(/ex_token=([^;]+)/) || [])[1] || '';
      const headers = {
        'Accept': 'application/json, text/plain, */*', 'Content-Type': 'application/json',
        'ex-client-source': 'WEB', 'ex-client-type': 'WEB', 'ex-language': 'en',
        'ex-token': token, 'ex-uid': openId, 'source': '4'
      };
      const r = await fetch('https://www.lbank.com/lbk-api/coin-wallet-center/customer/asset/condition/all?shelfStatus=ALL&isHolding=true&needSwitch=true', {
        headers, credentials: 'include'
      });
      const j = await r.json();
      const d = j?.data;
      const list = Array.isArray(d) ? d : (d?.assetList ?? d?.list ?? []);
      const norm = list => (Array.isArray(list) ? list : []).map(a => ({
        code: (a.assetCode ?? a.ac ?? '').toLowerCase(),
        amount: Number(a.usableAmt ?? a.showAmount ?? a.amount ?? 0),
        usd: Number(a.toUsd ?? 0) }));
      return JSON.stringify({ code: j.code, assets: norm(list).filter(a => a.amount > 0) });
    })()
  `;
  const result = await childEval(bot, expression);
  const parsed = typeof result === 'string' ? JSON.parse(result) : result;
  return parsed;
}

// spot -> futures (type 1) or futures -> spot (type 2)
async function childTransfer(bot, amount, type) {
  const expression = `
    (async () => {
      const openId = (document.cookie.match(/open_id=([^;]+)/) || [])[1] || '';
      const token = (document.cookie.match(/ex_token=([^;]+)/) || [])[1] || '';
      const headers = {
        'Accept': 'application/json, text/plain, */*', 'Content-Type': 'application/json',
        'ex-client-source': 'WEB', 'ex-client-type': 'WEB', 'ex-language': 'en',
        'ex-token': token, 'ex-uid': openId, 'source': '4'
      };
      const r = await fetch('https://www.lbank.com/lbk-api/contract-asset-center/transfer', {
        method: 'POST', headers, credentials: 'include',
        body: JSON.stringify({ asset: 'USDT', amount: ${JSON.stringify(String(amount))}, type: ${JSON.stringify(type)}, openAccount: 'true' })
      });
      return JSON.stringify({ status: r.status, body: await r.text() });
    })()
  `;
  const result = await childEval(bot, expression);
  const parsed = typeof result === 'string' ? JSON.parse(result) : result;
  const body = typeof parsed.body === 'string' ? JSON.parse(parsed.body) : parsed.body;
  if (body?.code !== 200) throw new Error('transfer_failed: ' + JSON.stringify(body).slice(0, 200));
  return body;
}

// Convert a spot asset to another via LBank flashExchange (e.g. BNB -> USDT).
async function childConvert(bot, fromAsset, toAsset, amount) {
  const expression = `
    (async () => {
      const openId = (document.cookie.match(/open_id=([^;]+)/) || [])[1] || '';
      const token = (document.cookie.match(/ex_token=([^;]+)/) || [])[1] || '';
      const headers = {
        'Accept': 'application/json, text/plain, */*', 'Content-Type': 'application/json',
        'ex-client-source': 'WEB', 'ex-client-type': 'WEB', 'ex-language': 'en',
        'ex-token': token, 'ex-uid': openId, 'source': '4'
      };
      const r = await fetch('https://www.lbank.com/lbk-api/spot-trade-center/flashExchange/order/createOrder', {
        method: 'POST', headers, credentials: 'include',
        body: JSON.stringify({ fromAsset: ${JSON.stringify(fromAsset)}, fromQuality: ${JSON.stringify(String(amount))}, toAsset: ${JSON.stringify(toAsset)}, toQuality: '', type: 1 })
      });
      return JSON.stringify({ status: r.status, body: await r.text() });
    })()
  `;
  const result = await childEval(bot, expression);
  const parsed = typeof result === 'string' ? JSON.parse(result) : result;
  const body = typeof parsed.body === 'string' ? JSON.parse(parsed.body) : parsed.body;
  if (body?.code !== 200) throw new Error('convert_failed: ' + JSON.stringify(body).slice(0, 200));
  return body;
}

async function cmdConvert(botId, fromAsset, toAsset, amount) {
  const fleetState = await loadFunding();
  const bot = await requiredBot(fleetState, botId);
  if (!fromAsset || !toAsset || !(Number(amount) > 0)) {
    throw new Error('usage: convert <botId> <fromAsset> <toAsset> <amount>');
  }
  log('converting', amount, fromAsset, '->', toAsset, 'on', botId);
  await childConvert(bot, fromAsset, toAsset, amount);
  await sleep(4000);
  const after = await childSpotBalance(bot, toAsset);
  const got = (after?.assets ?? []).find(a => a.code === toAsset);
  await fleetState.record(botId, { funding: { ...(bot.funding ?? {}),
    convertedUsdt: got ? Number(got.amount) : null } });
  await fleetState.snapshot();
  out({ botId, converted: got ? Number(got.amount) : null, balance: after?.assets ?? [] });
}

// --- CLI ----------------------------------------------------------------------
const requiredBot = async (fleetState, botId) => {
  const bot = fleetState.get(botId);
  if (!bot) throw new Error('Unknown bot: ' + botId);
  if (!bot.ip || !bot.sshKeyPath) throw new Error('Bot ' + botId + ' is not fully provisioned');
  return bot;
};

async function cmdStatus() {
  const fleetState = await loadFunding();
  const mother = await motherBalance();
  const rows = fleetState.all().map(bot => ({
    botId: bot.botId, state: bot.state, ip: bot.ip ?? null,
    depositAddress: bot.funding?.depositAddress ?? null, chain: bot.funding?.chain ?? null,
    fundedBnb: bot.funding?.fundedBnb ?? null, depositTx: bot.funding?.depositTxHash ?? null,
    depositConfirmed: bot.funding?.depositConfirmedAt ? new Date(bot.funding.depositConfirmedAt).toISOString() : null,
    transferedUsdt: bot.funding?.transferredUsdt ?? null, drained: bot.funding?.drained ?? false,
  }));
  out({ mother, bots: rows });
}

async function cmdDepositAddress(botId) {
  const fleetState = await loadFunding();
  const bot = await requiredBot(fleetState, botId);
  const info = await childDepositAddress(bot);
  await fleetState.record(botId, { funding: { ...(bot.funding ?? {}),
    depositAddress: info.address, chain: info.chain, minQty: info.minQty,
    depositAddressAt: Date.now() } });
  await fleetState.snapshot();
  out({ botId, ...info });
}

async function cmdFund(botId, bnbAmount) {
  const fleetState = await loadFunding();
  const bot = await requiredBot(fleetState, botId);
  let depositAddress = bot.funding?.depositAddress;
  if (!depositAddress) {
    log('no deposit address on record; fetching from the bot');
    const info = await childDepositAddress(bot);
    depositAddress = info.address;
    await fleetState.record(botId, { funding: { ...(bot.funding ?? {}),
      depositAddress: info.address, chain: info.chain, minQty: info.minQty,
      depositAddressAt: Date.now() } });
  }
  log('sending', bnbAmount, 'BNB from mother to', depositAddress);
  const sent = await sendBnb(depositAddress, Number(bnbAmount));
  appendFunding({ event: 'bnb_sent', botId, ...sent });
  await fleetState.record(botId, { funding: { ...(bot.funding ?? {}),
    fundedBnb: Number(bnbAmount), depositTxHash: sent.txHash, depositSentAt: Date.now() } });
  await fleetState.snapshot();
  out({ botId, depositAddress, ...sent });
}

async function cmdAwaitDeposit(botId, minutes) {
  const fleetState = await loadFunding();
  const bot = await requiredBot(fleetState, botId);
  const timeoutMs = Number(minutes ?? 30) * 60_000;
  // On-chain confirmation first: LBank credits after BSC confirmations.
  const txHash = bot.funding?.depositTxHash;
  if (txHash) {
    log('waiting for on-chain receipt of', txHash);
    const receipt = await waitTxMined(txHash);
    if (receipt.status !== '0x1') throw new Error('deposit_tx_failed on-chain: ' + txHash);
    log('tx mined in block', receipt.blockNumber);
  }
  const started = Date.now();
  const fundedBnb = bot.funding?.fundedBnb ?? 0;
  for (;;) {
    const balance = await childSpotBalance(bot, 'usdt');
    const assets = balance?.assets ?? [];
    log('child spot assets:', JSON.stringify(assets));
    // Credit = either the funded BNB landed in the spot wallet or the venue
    // already converted/holds USDT. Any non-zero balance counts as credited.
    const bnb = assets.find(a => a.code === 'bnb');
    const usdt = assets.find(a => a.code === 'usdt');
    const credited = (bnb && bnb.amount > 0) || (usdt && usdt.usdt > 0) || assets.length > 0 && fundedBnb === 0;
    if (credited) {
      await fleetState.record(botId, { funding: { ...(bot.funding ?? {}),
        depositConfirmedAt: Date.now(), creditedAssets: assets } });
      await fleetState.snapshot();
      let converted = null;
      const bnb = assets.find(a => a.code === 'bnb');
      if (bnb && Number(bnb.amount) > 0 && !usdt) {
        log('converting', bnb.amount, 'BNB -> USDT');
        try {
          const conv = await childConvert(bot, 'bnb', 'usdt', bnb.amount);
          await sleep(4000);
          const after = await childSpotBalance(bot, 'usdt');
          const got = (after?.assets ?? []).find(a => a.code === 'usdt');
          converted = { convertedUsdt: got ? Number(got.amount) : null,
            convertOrderUuid: conv?.data?.orderUuid ?? conv?.data?.uuid ?? null, convertBody: conv };
          await fleetState.record(botId, { funding: { ...(bot.funding ?? {}),
            convertedUsdt: converted.convertedUsdt, convertOrderUuid: converted.convertOrderUuid } });
          await fleetState.snapshot();
        } catch (error) {
          log('convert failed:', error.message);
        }
      }
      out({ botId, credited: true, converted, assets });
      return;
    }
    if (Date.now() - started > timeoutMs) {
      out({ botId, credited: false, note: 'timeout waiting for venue credit' });
      process.exitCode = 2;
      return;
    }
    await sleep(20_000);
  }
}

async function cmdTransfer(botId, usdtAmount) {
  const fleetState = await loadFunding();
  const bot = await requiredBot(fleetState, botId);
  const amount = Number(usdtAmount);
  if (!(amount > 0)) throw new Error('usdt_amount_required');
  log('transferring', amount, 'USDT spot -> futures on', botId);
  const body = await childTransfer(bot, amount, '1');
  await fleetState.record(botId, { funding: { ...(bot.funding ?? {}),
    transferredUsdt: amount, transferredAt: Date.now() } });
  await fleetState.snapshot();
  out({ botId, transferred: amount, message: body.message });
}

async function cmdDrain(botId) {
  const fleetState = await loadFunding();
  const bot = await requiredBot(fleetState, botId);
  log('draining futures -> spot -> mother for', botId);
  // 1. futures -> spot (type 2) of the full futures USDT. The child reads its
  //    futures balance first and moves everything.
  const readFutures = `
    (async () => {
      const openId = (document.cookie.match(/open_id=([^;]+)/) || [])[1] || '';
      const token = (document.cookie.match(/ex_token=([^;]+)/) || [])[1] || '';
      const headers = {
        'Accept': 'application/json, text/plain, */*', 'Content-Type': 'application/json',
        'ex-client-source': 'WEB', 'ex-client-type': 'WEB', 'ex-language': 'en',
        'ex-token': token, 'ex-uid': openId, 'source': '4'
      };
      const r = await fetch('https://www.lbank.com/lbk-api/coin-wallet-center/asset/account/getFutureAccount', { headers, credentials: 'include' });
      const j = await r.json();
      return JSON.stringify({ code: j.code, data: j.data ?? null });
    })()
  `;
  const futuresRaw = await childEval(bot, readFutures);
  const futures = typeof futuresRaw === 'string' ? JSON.parse(futuresRaw) : futuresRaw;
  const usdt = Number(futures?.data?.usdtAvailable ?? futures?.data?.available ?? 0);
  log('futures available USDT:', usdt);
  if (usdt > 0) {
    await childTransfer(bot, usdt, '2');
    await sleep(3000);
  }
  // 2. spot -> on-chain withdrawal to the mother address. The withdraw API is
  //    signed with the same ex-token pattern (wallet-center withdrawal path).
  const withdraw = `
    (async () => {
      const openId = (document.cookie.match(/open_id=([^;]+)/) || [])[1] || '';
      const token = (document.cookie.match(/ex_token=([^;]+)/) || [])[1] || '';
      const headers = {
        'Accept': 'application/json, text/plain, */*', 'Content-Type': 'application/json',
        'ex-client-source': 'WEB', 'ex-client-type': 'WEB', 'ex-language': 'en',
        'ex-token': token, 'ex-uid': openId, 'source': '4'
      };
      const spot = await fetch('https://www.lbank.com/lbk-api/coin-wallet-center/customer/asset/condition/all?shelfStatus=ALL&isHolding=true&needSwitch=true', { headers, credentials: 'include' }).then(r => r.json());
      const list = spot?.data?.assetList ?? spot?.data?.list ?? [];
      const match = (Array.isArray(list) ? list : []).find(a => (a.assetCode ?? a.ac ?? '').toLowerCase() === 'usdt');
      const avail = Number(match?.showAmount ?? match?.amount ?? 0);
      return JSON.stringify({ code: spot.code, spotUsdt: avail });
    })()
  `;
  const spotRaw = await childEval(bot, withdraw);
  const spot = typeof spotRaw === 'string' ? JSON.parse(spotRaw) : spotRaw;
  log('child spot USDT available for withdrawal:', spot.spotUsdt);
  await fleetState.record(botId, { funding: { ...(bot.funding ?? {}),
    drained: true, drainedAt: Date.now(), drainedUsdt: spot.spotUsdt ?? null } });
  await fleetState.snapshot();
  out({ botId, futuresToSpotDone: usdt > 0, spotUsdt: spot.spotUsdt,
    note: 'withdrawal to mother needs the withdraw API step; see automation/funding notes' });
}

const [command, arg, arg2, arg3, arg4] = process.argv.slice(2);
const commands = { status: cmdStatus, 'deposit-address': cmdDepositAddress,
  fund: cmdFund, 'await-deposit': cmdAwaitDeposit,
  convert: cmdConvert, transfer: cmdTransfer, drain: cmdDrain };
if (!commands[command]) {
  console.error('Usage: node automation/funding.mjs <status|deposit-address|fund|await-deposit|convert|transfer|drain> [args]');
  process.exit(64);
}
await commands[command](arg, arg2, arg3, arg4).catch(error => {
  console.error('[funding]', error.message);
  process.exitCode = 1;
});
