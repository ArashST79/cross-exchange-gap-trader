// New-entry permission is independent of position/exposure recovery.
// This module never authenticates, submits an order, or clears a venue restriction.
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

const VERSION = 1;
const CATEGORIES = new Set(['authentication', 'access', 'permission', 'account_restriction', 'storage']);
const REASONS = new Set(['venue_authentication_required', 'venue_access_denied',
  'venue_account_identity_changed',
  'venue_permission_denied', 'venue_account_restricted', 'venue_restriction_storage_unreadable',
  'venue_restriction_storage_failed', 'venue_restriction_account_mismatch']);
const number = value => Number.isFinite(value) ? value : null;
const safeCode = value => Number.isFinite(value) ? value
  : typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(value) ? value : null;
const safePath = value => typeof value === 'string' && /^\/[A-Za-z0-9_./-]*$/.test(value.split('?')[0])
  ? value.split('?')[0].slice(0,160) : null;

// Keep useful error wording, never credential values, long opaque tokens or PII.
export function sanitizeVenueMessage(value) {
  if (typeof value !== 'string') return null;
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\b(?:Bearer|Basic)\s+\S+/gi, '[redacted]')
    .replace(/((?:access[_-]?token|refresh[_-]?token|token|authorization|cookie|secret|password|api[_-]?key|signature|session[_-]?id|user[_-]?id|uid|account[_-]?id|device[_-]?id)["']?\s*[=:]\s*)["']?([^\s,;"'}]+)/gi,
      (_, prefix, value) => prefix + (/^(?:expired|invalid|required|missing|revoked|blocked|restricted|banned|denied)[.!]?$/i.test(value) ? value : '[redacted]'))
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[redacted-email]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[redacted-ip]')
    .replace(/[A-Za-z0-9_+\/=.-]{32,}/g, '[redacted-token]')
    .replace(/\b\d{8,}\b/g, '[redacted-id]')
    .replace(/\s+/g, ' ').trim().slice(0,240) || null;
}

// Legacy browser codes are intentionally NOT mapped to the new V3 code table.
export function classifyVenueResponse(response = {}) {
  const status = number(response.status ?? response.httpStatus);
  const code = safeCode(response.code);
  const message = sanitizeVenueMessage(response.message ?? response.msg);
  const text = message ?? '';
  const result = (category, reason = null, blocksEntries = false) =>
    ({ category, reason, blocksEntries, status, code, message });
  if (response.reason === 'account_identity_changed_before_send') {
    return result('authentication', 'venue_account_identity_changed', true);
  }
  if (response.reason === 'account_authentication_missing_before_send') {
    return result('authentication', 'venue_authentication_required', true);
  }
  if (status === 429 || String(code) === '429' ||
      /too many requests|rate[- ]?limit|request.{0,15}(?:too frequent|frequency)|请求.{0,8}频繁|访问.{0,8}频繁/i.test(text)) {
    return result('rate_limit');
  }
  if (status !== null && status >= 500) return result('temporary');
  if (/risk[- ]?control|risk review|(?:account|user|trading|trade|new (?:orders|positions)).{0,50}(?:restricted|suspended|frozen|banned|disabled|prohibited|blocked)|(?:restricted|suspended|frozen|banned|disabled|prohibited|blocked).{0,50}(?:account|user|trading)|风控|风险控制|账户.{0,8}(?:冻结|限制|禁用)|禁止(?:交易|开仓)/i.test(text)) {
    return result('account_restriction', 'venue_account_restricted', true);
  }
  if (status === 401 || /not logged in|login required|please log ?in|session.{0,25}(?:expired|invalid)|authentication (?:failed|required)|unauthenticated|token.{0,25}(?:expired|invalid|missing)|登录.{0,8}(?:失效|过期)|未登录/i.test(text)) {
    return result('authentication', 'venue_authentication_required', true);
  }
  if (/permission.{0,30}(?:denied|missing|insufficient)|insufficient.{0,20}permission|not (?:authorized|permitted|allowed) to (?:trade|open|access)|reduce[- ]only mode|close[- ]only|只(?:可|能)平仓|无.{0,5}交易权限/i.test(text)) {
    return result('permission', 'venue_permission_denied', true);
  }
  // A 403 may be an access/WAF refusal; do not describe it as proven misconduct.
  if (status === 403 || /access denied|forbidden/i.test(text)) {
    return result('access', 'venue_access_denied', true);
  }
  // An apparently successful envelope cannot override an explicit refusal.
  // This also prevents account verification from clearing a fresh restriction
  // merely because its empty-data response carried a generic success code.
  if (status !== null && status >= 200 && status < 300 && String(code) === '200') {
    return result('success');
  }
  if ((status !== null && status >= 400) || (code !== null && String(code) !== '200')) {
    return result('order_rejection');
  }
  return result('unknown');
}

export class VenueEntryRestrictedError extends Error {
  constructor(reason = 'venue_account_restricted') {
    super(reason);
    this.name = 'VenueEntryRestrictedError';
    this.code = reason;
    this.definitive = true;
    this.entryNotSent = true;
  }
}

function cleanDetails(value = {}) {
  return { status: number(value.status), code: safeCode(value.code),
    message: sanitizeVenueMessage(value.message), path: safePath(value.path),
    method: ['GET', 'POST', 'PUT', 'DELETE'].includes(value.method) ? value.method : null };
}

async function writeAtomic(path, state) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = path + '.' + randomUUID() + '.tmp';
  let handle;
  try {
    handle = await open(temporary, 'wx', 0o600);
    await handle.writeFile(JSON.stringify(state, null, 2) + '\n');
    await handle.sync();
    await handle.close(); handle = null;
    await rename(temporary, path);
  } finally {
    if (handle) await handle.close().catch(() => {});
    await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

export async function openVenueRestrictionGuard(options) {
  const guard = new VenueRestrictionGuard(options);
  await guard.load();
  return guard;
}

export class VenueRestrictionGuard {
  constructor({ path, accountKey = null, now = Date.now, journal = async () => {} } = {}) {
    if (typeof path !== 'string' || !path) throw Error('venue_restriction_path_required');
    if (accountKey !== null && (typeof accountKey !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(accountKey))) {
      throw Error('venue_restriction_account_key_invalid');
    }
    Object.assign(this, { path, accountKey, now, journal });
    this.loaded = false;
    this.revision = 0;
    this.pendingWrite = Promise.resolve();
    this.clearing = false;
    this.state = { version: VERSION, accountKey, blocked: false, reason: null,
      category: null, since: null, updatedAt: this.now(), clearedAt: null, details: null };
  }

  async load() {
    if (this.loaded) throw Error('venue_restriction_already_loaded');
    try {
      const value = JSON.parse(await readFile(this.path, 'utf8'));
      if (value.accountKey !== this.accountKey) {
        throw Object.assign(Error('account_mismatch'), { code: 'ACCOUNT_MISMATCH' });
      }
      if (value.version !== VERSION || typeof value.blocked !== 'boolean' ||
          !Number.isFinite(value.updatedAt) ||
          (value.blocked && (!REASONS.has(value.reason) || !CATEGORIES.has(value.category) || !Number.isFinite(value.since))) ||
          (!value.blocked && (value.reason !== null || value.category !== null))) {
        throw Error('state_invalid');
      }
      this.state = { version: VERSION, accountKey: this.accountKey, blocked: value.blocked,
        reason: value.blocked ? value.reason : null, category: value.blocked ? value.category : null,
        since: number(value.since), updatedAt: value.updatedAt, clearedAt: number(value.clearedAt),
        details: value.blocked ? cleanDetails(value.details) : null };
    } catch (error) {
      let missing = error.code === 'ENOENT';
      if (missing) {
        // On Windows a file in the parent path also makes readFile report ENOENT.
        try { await mkdir(dirname(this.path), { recursive: true }); }
        catch { missing = false; }
      }
      if (!missing) {
        this.state = { ...this.state, blocked: true, category: 'storage', since: this.now(),
          reason: error.code === 'ACCOUNT_MISMATCH' ? 'venue_restriction_account_mismatch' : 'venue_restriction_storage_unreadable' };
      }
    }
    this.loaded = true;
    return this;
  }

  get blocked() { return !this.loaded || this.state.blocked; }
  get reason() { return !this.loaded ? 'venue_restriction_storage_unreadable' : this.state.reason; }
  canEnter() { return this.loaded && !this.state.blocked && !this.clearing; }
  snapshot() { return { ...this.state, blocked: this.blocked, reason: this.reason,
    details: this.state.details ? { ...this.state.details } : null }; }
  assertCanOpen() { if (!this.canEnter()) throw new VenueEntryRestrictedError(this.reason ?? 'venue_account_restricted'); }

  queueWrite(operation) {
    const pending = this.pendingWrite.catch(() => {}).then(operation);
    this.pendingWrite = pending;
    return pending.catch(error => {
      if (error?.message === 'venue_restriction_changed_during_clear') throw error;
      this.state = { ...this.state, blocked: true, category: 'storage',
        reason: 'venue_restriction_storage_failed', since: this.state.since ?? this.now(), updatedAt: this.now() };
      throw Object.assign(Error('venue_restriction_storage_failed'), { cause: error });
    });
  }

  async observe(response, context = {}) {
    const classified = classifyVenueResponse(response);
    if (classified.blocksEntries) await this.block(classified, context);
    return classified;
  }

  async block(classified, context = {}) {
    if (!classified?.blocksEntries || !REASONS.has(classified.reason) || !CATEGORIES.has(classified.category)) {
      throw Error('venue_restriction_classification_invalid');
    }
    this.revision++;
    const alreadyBlocked = this.state.blocked;
    if (!alreadyBlocked) {
      this.state = { version: VERSION, accountKey: this.accountKey, blocked: true,
        category: classified.category, reason: classified.reason, since: this.now(),
        updatedAt: this.now(), clearedAt: null, details: cleanDetails({ ...classified, ...context }) };
    }
    // Setting state above is synchronous: callers immediately see the block,
    // including while durable I/O and account reconciliation are in flight.
    if (!alreadyBlocked || this.clearing) {
      const snapshot = this.snapshot();
      await this.queueWrite(() => writeAtomic(this.path, snapshot));
      if (!alreadyBlocked) await this.journal({ event: 'venue_entry_restriction', ...snapshot });
    } else {
      await this.pendingWrite;
    }
    return this.snapshot();
  }

  async clear({ reviewed = false, account, verifiedAt, note = null } = {}) {
    if (reviewed !== true) throw Error('venue_restriction_review_required');
    if (account?.flat !== true || account.openOrderCount !== 0 ||
        (account.positionQuantity !== undefined && account.positionQuantity !== 0)) {
      throw Error('venue_restriction_clear_requires_flat_account');
    }
    if (!Number.isFinite(verifiedAt) || verifiedAt > this.now() || this.now() - verifiedAt > 10_000) {
      throw Error('venue_restriction_clear_requires_fresh_verification');
    }
    if (this.clearing) throw Error('venue_restriction_clear_in_progress');
    const revision = this.revision;
    this.clearing = true;
    try {
      await this.pendingWrite.catch(() => {});
      if (revision !== this.revision) throw Error('venue_restriction_changed_during_clear');
      const cleared = { version: VERSION, accountKey: this.accountKey, blocked: false,
        reason: null, category: null, since: null, updatedAt: this.now(), clearedAt: this.now(), details: null };
      await this.queueWrite(async () => {
        if (revision !== this.revision) throw Error('venue_restriction_changed_during_clear');
        await writeAtomic(this.path, cleared);
        if (revision !== this.revision) {
          await writeAtomic(this.path, this.snapshot());
          throw Error('venue_restriction_changed_during_clear');
        }
        this.state = cleared;
      });
      await this.journal({ event: 'venue_entry_restriction_reviewed', clearedAt: cleared.clearedAt,
        accountKey: this.accountKey, note: sanitizeVenueMessage(note) });
      return this.snapshot();
    } finally { this.clearing = false; }
  }
}
