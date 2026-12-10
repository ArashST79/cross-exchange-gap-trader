// Mail module for the fleet: a pool of hand-created Gmail mailboxes, one per
// bot account, polled over IMAP from the controller (see automation/README.md).
//
//   automation/mailboxes.json          [{ email, imapPassword }, ...]   (chmod 600)
//   runtime/mail-alloc.jsonl      idempotent botId <-> mailbox bindings
//   runtime/mail-consumed.jsonl   extracted Message-IDs (never emit twice)
//
// Verification extraction runs configurable regexes over the decoded message
// (quoted-printable and base64 parts are decoded). A standalone 6-digit code
// is the default; a verification URL is captured as the link form.
//
// CLI:
//   node automation/mail.mjs allocate <botId>
//   node automation/mail.mjs await <botId> [timeoutMinutes]
//   node automation/mail.mjs selftest [mailboxIndex]

import { readFile, appendFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ImapClient } from './mail-imap.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const POOL_FILE = resolve(root, 'fleet', 'mailboxes.json');
const RUNTIME = resolve(root, 'runtime');
const CONSUMED_FILE = resolve(RUNTIME, 'mail-consumed.jsonl');
const ALLOC_FILE = resolve(RUNTIME, 'mail-alloc.jsonl');
const IMAP_HOST = 'imap.gmail.com';
const IMAP_PORT = 993;

export const MAIL_VERIFICATION_TIMEOUT_MS = 10 * 60_000;
export const MAIL_POLL_MS = 5000;

// Gmail ignores dots in the local part, so one base address yields 2^(n-1)
// distinct aliases that all deliver to the same inbox. Non-Gmail domains treat
// dots as significant, so they are left untouched. The dotless address is
// yielded first (it is the real account, useful for recovery), then every
// dot-insertion variant between characters (never leading/trailing a dot).
const GMAIL_DOMAINS = new Set(['gmail.com', 'googlemail.com']);
export function* addressVariants(entry) {
  const email = String(entry.email).toLowerCase();
  const [local, domain] = email.split('@');
  if (!local || !domain || !GMAIL_DOMAINS.has(domain)) { yield email; return; }
  const base = local.replace(/\./g, '');
  yield base + '@' + domain;
  const n = base.length;
  const total = 2 ** (n - 1);
  for (let mask = 1; mask < total; mask++) {
    let s = base[0];
    for (let i = 1; i < n; i++) s += (mask & (1 << (i - 1)) ? '.' : '') + base[i];
    yield s + '@' + domain;
  }
}

// Default extraction patterns, in priority order. Every pattern runs against
// the decoded body (and subject where present). A match yields either a code
// or a link; both are returned when found.
export const DEFAULT_PATTERNS = Object.freeze([
  { name: 'html_letter_spacing', regex: /letter-spacing[^>]*>\s*(\d{4,8})\s*</i, group: 1 },
  { name: 'html_tag_code', regex: />\s*(\d{4,8})\s*</, group: 1 },
  { name: 'explicit_code', regex: /(?:verification|confirm(?:ation)?|code)\D{0,24}?(\d{4,8})\b/i, group: 1 },
  { name: 'standalone_code', regex: /(?:^|[\s>])(\d{6})(?:$|[\s<.])/im, group: 1 },
  { name: 'verification_link', regex: /https?:\/\/[^\s"'<>]*(?:verify|confirm|activat)[^\s"'<>]*/i, group: 0 },
]);

export async function loadPool() {
  const raw = JSON.parse(await readFile(POOL_FILE, 'utf8'));
  if (!Array.isArray(raw) || raw.some(entry => !entry?.email || !entry?.imapPassword)) {
    throw new Error('mailboxes_json_invalid: entries need {email, imapPassword}');
  }
  return raw;
}

export async function loadConsumed() {
  try {
    const text = await readFile(CONSUMED_FILE, 'utf8');
    return new Set(text.split('\n').filter(Boolean).map(JSON.parse).map(row => row.messageId));
  } catch (error) {
    if (error?.code === 'ENOENT') return new Set();
    throw error;
  }
}

// botId -> { email (the specific alias), base (the inbox account) }. Old rows
// predate aliases and carry no base; fall back to the address itself.
export async function loadAllocations() {
  try {
    const text = await readFile(ALLOC_FILE, 'utf8');
    return new Map(text.split('\n').filter(Boolean).map(JSON.parse)
      .map(row => [row.botId, { email: row.email, base: row.base ?? row.email }]));
  } catch (error) {
    if (error?.code === 'ENOENT') return new Map();
    throw error;
  }
}

// The bindings file records the allocation decision durably so a controller
// restart never re-allocates a mailbox that already owns a bot.
export async function appendAllocation(botId, email, base) {
  await appendFile(ALLOC_FILE, JSON.stringify({
    seq: cryptoSeq(), at: Date.now(), botId, email, base,
  }) + '\n');
}
let seqCounter = 0;
const cryptoSeq = () => `${Date.now()}-${++seqCounter}`;

export async function appendConsumed(messageId, address, extracted) {
  await appendFile(CONSUMED_FILE, JSON.stringify({
    at: Date.now(), messageId, address, ...extracted,
  }) + '\n');
}

export async function allocateMailbox(botId) {
  const pool = await loadPool();
  const bindings = await loadAllocations();
  const taken = new Set([...bindings.values()].map(row => row.email));
  // Walk each base account's alias space and hand out the first unused address.
  for (const entry of pool) {
    for (const variant of addressVariants(entry)) {
      if (taken.has(variant)) continue;
      await appendAllocation(botId, variant, entry.email);
      return { email: variant, base: entry.email, imapPassword: entry.imapPassword };
    }
  }
  throw new Error('mail_pool_exhausted');
}

// Read one header by name, ignoring folded continuations and the DKIM h= list
// (which contains bare `subject:`/`message-id:` tokens mid-line).
function headerValue(headers, name) {
  const pattern = new RegExp('^' + name + ':[ \\t]*(.*)$', 'i');
  let value = null;
  for (const line of String(headers ?? '').split(/\r?\n/)) {
    if (/^[ \t]/.test(line)) { if (value != null) value += ' ' + line.trim(); continue; }
    if (value != null) break;
    const m = pattern.exec(line);
    if (m) value = m[1];
  }
  return value;
}

// Quoted-printable and base64 MIME parts are decoded so regexes run on text.
function decodeMessage(raw) {
  const headerEnd = raw.indexOf('\r\n\r\n');
  const split = headerEnd >= 0 ? headerEnd : raw.indexOf('\n\n');
  const headers = raw.slice(0, split >= 0 ? split : undefined);
  const body = split >= 0 ? raw.slice(split + (raw[split] === '\r' ? 4 : 2)) : '';
  const cte = /content-transfer-encoding:\s*([^\r\n]+)/i.exec(headers ?? '')?.[1]?.trim();
  let decoded = body;
  // Some senders emit quoted-printable without the CTE header; sniff it.
  const looksQp = /quoted-printable/i.test(cte ?? '') ||
    (!/base64/i.test(cte ?? '') && /=\r?\n|=[0-9A-F]{2}/.test(body));
  if (/base64/i.test(cte ?? '')) {
    decoded = body.replace(/\s+/g, '');
    try { decoded = Buffer.from(decoded, 'base64').toString('utf8'); } catch { /* keep raw */ }
  } else if (looksQp) {
    decoded = decoded.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/gi,
      (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  }
  const subject = headerValue(headers, 'subject') ?? '';
  return { headers, body: decoded, subject };
}

// Connect, select INBOX, poll SEARCH for messages to `address`, extract.
export async function pollVerification(mailbox, address, { timeoutMs = MAIL_VERIFICATION_TIMEOUT_MS,
  pollMs = MAIL_POLL_MS, onEvent } = {}) {
  const consumed = await loadConsumed();
  const startedAt = Date.now();
  for (;;) {
    if (Date.now() - startedAt > timeoutMs) return null;
    const client = new ImapClient();
    try {
      await client.connect({ user: mailbox.email, password: mailbox.imapPassword });
      await client.selectInbox();
      // One account is signed up at a time, so scan newest-first and stop at
      // the first verification. Non-matching mails are consumed so they never
      // block or get re-read; the real code is almost always the newest.
      let seqs;
      try {
        seqs = await client.search(`X-GM-RAW "from:support.lbank.com newer_than:1h"`);
      } catch {
        seqs = await client.search(`UNSEEN TO "${address}"`);
      }
      seqs.sort((a, b) => b - a);            // newest first
      for (const seq of seqs) {
        const raw = await client.fetchRaw(seq);
        const { body, subject, headers } = decodeMessage(raw);
        const rawId = headerValue(headers, 'message-id') ?? '';
        const messageId = /<[^>]+>/.exec(rawId)?.[0] ?? rawId.trim() ?? '';
        const id = messageId || `${seq}-${randomUUID()}`;
        if (consumed.has(id)) continue;
        // Ignore mail that predates this poll (e.g. an earlier attempt's code).
        const msgTime = Date.parse(headerValue(headers, 'date') ?? '');
        if (Number.isFinite(msgTime) && msgTime < startedAt - 5000) continue;
        for (const { name, regex, group } of DEFAULT_PATTERNS) {
          const m = regex.exec(body + '\n' + subject);
          if (m) {
            const matched = m[group];
            const extracted = { code: /^\d+$/.test(matched ?? '') ? matched : null,
              link: /^https?:/i.test(matched ?? '') ? matched : null,
              subject, pattern: name };
            await client.markSeen(seq);
            await appendConsumed(id, address, extracted);
            if (onEvent) onEvent({ event: 'mail_code_extracted', botAddress: address, ...extracted });
            try { await client.logout(); } catch { await client.destroy(); }
            return { ...extracted, messageId: id, email: address };
          }
        }
        await client.markSeen(seq);          // non-matching: consume and keep looking
        await appendConsumed(id, address, { noMatch: true });
      }
      await client.logout();
    } catch (error) {
      if (onEvent) onEvent({ event: 'mail_poll_error', error: String(error?.message ?? error).slice(0, 120) });
      await client.destroy();
    }
    await new Promise(r => setTimeout(r, pollMs));
  }
}

// --- CLI --------------------------------------------------------------------
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, arg, arg2] = process.argv.slice(2);
  const out = value => console.log(JSON.stringify(value, null, 2));
  const fail = error => { console.error(error?.message ?? error); process.exitCode = 1; };
  try {
    if (command === 'allocate' && arg) {
      out(await allocateMailbox(arg));
    } else if (command === 'await' && arg) {
      const bindings = await loadAllocations();
      const allocation = bindings.get(arg);
      if (!allocation) throw new Error('bot_not_allocated: run allocate first');
      const pool = await loadPool();
      const mailbox = pool.find(entry => entry.email === allocation.base);
      if (!mailbox) throw new Error('mailbox_missing_from_pool: ' + allocation.base);
      const result = await pollVerification(mailbox, allocation.email, {
        timeoutMs: Number(arg2 ?? 10) * 60_000,
        onEvent: event => console.error(JSON.stringify(event)),
      });
      if (result) out(result);
      else { console.error('verification_not_received'); process.exitCode = 2; }
    } else if (command === 'variants' && arg) {
      const pool = await loadPool();
      const mailbox = pool[Number(arg)] ?? pool.find(entry => entry.email === arg);
      if (!mailbox) throw new Error('mailbox_not_found');
      let count = 0;
      const sample = [];
      for (const variant of addressVariants(mailbox)) {
        if (sample.length < 5) sample.push(variant);
        count++;
      }
      out({ base: mailbox.email, count, sample });
    } else if (command === 'selftest') {
      const pool = await loadPool();
      const mailbox = pool[Number(arg ?? 0)] ?? pool[0];
      if (!mailbox) throw new Error('mailboxes_json_empty');
      const client = await new ImapClient()
        .connect({ user: mailbox.email, password: mailbox.imapPassword });
      const select = await client.selectInbox();
      console.error(JSON.stringify({
        selftest: 'ok', mailbox: mailbox.email, exists: select.exists,
        note: 'IMAP session live. Send a test mail to this address, then run: '
          + 'node automation/mail.mjs await <botId>',
      }));
      await client.logout();
    } else {
      console.error('Usage: node automation/mail.mjs <allocate|await|variants|selftest> [args]');
      process.exitCode = 64;
    }
  } catch (error) { fail(error); }
}
