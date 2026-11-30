// Bounded, observational diagnostics. These methods perform no I/O and never
// return an eligibility or order decision. Durable journals remain authoritative.
import { createHash } from 'node:crypto';
import { classifyVenueResponse, sanitizeVenueMessage } from './venue-restrictions.mjs';

const finite = value => typeof value === 'number' && Number.isFinite(value);
const positive = value => finite(value) && value > 0;
const time = value => finite(value) && value >= 0 ? value
  : finite(value?.wallMs) && value.wallMs >= 0 ? value.wallMs : null;
const id = value => typeof value === 'string' && value.length > 0 && value.length <= 256
  ? createHash('sha256').update(value).digest('hex') : null;
const symbol = value => typeof value === 'string' && /^[A-Z0-9_]{1,32}$/.test(value) ? value : null;
const phase = value => value === 'open' ? 'open' : typeof value === 'string' && value.startsWith('close') ? 'close' : null;
const side = value => value === 'buy' || value === 'sell' ? value : null;
const round = value => finite(value) ? Number(value.toPrecision(14)) : null;
const code = value => finite(value) && Math.abs(value) < 1e12 ? String(value)
  : typeof value === 'string' && /^[A-Za-z0-9_]{1,24}$/.test(value) ? value : 'unknown';
const paths = new Set(['/cfd/cff/v1/SendOrderInsert', '/cfd/action/v1.0/SendOrderAction',
  '/cfd/query/v1.0/Position', '/cfd/query/v1.0/Order', '/cfd/query/v1.0/Trade',
  '/cfd/instrment/v1/tradeRuleDetail', '/cfd/position/v1/setMultiLeverage']);
const path = value => typeof value === 'string' && paths.has(value.split(/[?#]/)[0])
  ? value.split(/[?#]/)[0] : '/other';
const numericSettings = new Set(['jumpThresholdBps', 'moveThresholdBps', 'jumpWindowMs', 'jumpConfirmations',
  'minGapBps', 'minExecutableGapBps', 'entryReferenceShare', 'globalCooldownMs', 'pairCooldownMs',
  'minAttemptGapMs', 'cooldownJitter', 'marginMinFraction', 'marginMaxFraction', 'marginCapUsdt',
  'leverage', 'maxHoldMinMs', 'maxHoldMaxMs', 'lateExitMinHoldMs', 'lateExitMaxHoldMs',
  'ordersPerMajor', 'majorLeverage', 'queryMinGapMs', 'allRequestMinGapMs', 'slippageBps', 'feeRate']);
const stringSettings = new Set(['gapEntryOrderKind', 'exitGapMode', 'signalMode', 'entryPricing']);
const booleanSettings = new Set(['requireDepth', 'cachedOnlyPreflight', 'cycleRetries', 'marketStopExit']);

function cleanSchedule(value) {
  if (value === null) return null;
  if (value?.version !== 1 || typeof value.timeZone !== 'string' || value.timeZone.length > 64 ||
      !Array.isArray(value.ranges) || value.ranges.length > 64) return undefined;
  try { new Intl.DateTimeFormat('en', { timeZone: value.timeZone }); } catch { return undefined; }
  const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
  if (value.ranges.some(row => !clock.test(row?.start) || !clock.test(row?.end) ||
      !['active', 'semi-active', 'inactive'].includes(row?.mode))) return undefined;
  return { version: 1, timeZone: value.timeZone,
    ranges: value.ranges.map(({ start, end, mode }) => ({ start, end, mode })) };
}

function cleanSettings(values = {}) {
  const clean = {};
  for (const [key, value] of Object.entries(values ?? {})) {
    if (numericSettings.has(key) && finite(value)) clean[key] = value;
    else if (stringSettings.has(key) && typeof value === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(value)) clean[key] = value;
    else if (booleanSettings.has(key) && typeof value === 'boolean') clean[key] = value;
    else if (key === 'dailySchedule') {
      const schedule = cleanSchedule(value);
      if (schedule !== undefined) clean[key] = schedule;
    }
  }
  return clean;
}

function limit(value, fallback, maximum) {
  return Number.isInteger(value) && value > 0 ? Math.min(value, maximum) : fallback;
}

export class OperationalDiagnostics {
  constructor({ accountKey, version, codeHash, settings = {}, now = Date.now, limits = {} } = {}) {
    this.accountKey = typeof accountKey === 'string' && /^[0-9a-f]{64}$/.test(accountKey) ? accountKey : null;
    this.version = typeof version === 'string' && /^[A-Za-z0-9_.+-]{1,64}$/.test(version) ? version : null;
    this.codeHash = typeof codeHash === 'string' && /^[0-9a-f]{64}$/.test(codeHash) ? codeHash : null;
    this.now = now;
    this.startedAt = time(now());
    this.limits = { signals: limit(limits.signals, 256, 1024), orders: limit(limits.orders, 1024, 4096),
      fills: limit(limits.fills, 4096, 16384), counterKeys: limit(limits.counterKeys, 64, 128),
      notices: limit(limits.notices, 16, 64), depth: limit(limits.depth, 32, 128) };
    this.settings = {};
    this.updateSettings(settings);
    this.counts = { venueResponses: 0, journalRows: 0, uniqueFillRecords: 0, duplicateFillRecords: 0,
      fillRecordsWithoutId: 0, cancellationsRequested: 0, cancellationsAccepted: 0,
      orderRejections: 0, uncertainSubmissions: 0, restrictionResponses: 0,
      observedGapSignalsWhileRandomPositionOpen: 0 };
    this.byStatus = new Map(); this.byCode = new Map(); this.byCategory = new Map(); this.byPath = new Map();
    this.journalEvents = new Map(); this.requestSeconds = new Map(); this.peakRequests = 0;
    this.signals = new Map(); this.orders = new Map(); this.fillIds = new Map();
    this.notices = []; this.depth = [];
    this.evicted = { signals: 0, orders: 0, fills: 0 };
  }

  updateSettings(partial) {
    this.settings = Object.fromEntries(Object.entries({ ...this.settings, ...cleanSettings(partial) })
      .sort(([a], [b]) => a.localeCompare(b)));
    this.settingsHash = createHash('sha256').update(JSON.stringify(this.settings)).digest('hex');
  }

  _increment(map, key) {
    if (!map.has(key) && map.size >= this.limits.counterKeys) key = 'other';
    map.set(key, (map.get(key) ?? 0) + 1);
  }

  _requestCount(now) {
    const second = Math.floor(now / 1000);
    for (const key of this.requestSeconds.keys()) if (key < second - 59 || key > second) this.requestSeconds.delete(key);
    return [...this.requestSeconds.values()].reduce((sum, value) => sum + value, 0);
  }

  _notice(row, classification, at) {
    this.notices.push({ at, category: classification.category, reason: classification.reason,
      status: classification.status, code: code(classification.code), path: path(row.path),
      message: sanitizeVenueMessage(classification.message) });
    if (this.notices.length > this.limits.notices) this.notices.shift();
  }

  observeVenue(event) {
    if (!event || typeof event !== 'object') return;
    const now = time(this.now()) ?? 0;
    const started = time(event.startedAt) ?? time(event.at) ?? now;
    const second = Math.floor(Math.min(started, now) / 1000);
    if (second >= Math.floor(now / 1000) - 59) this.requestSeconds.set(second, (this.requestSeconds.get(second) ?? 0) + 1);
    this.peakRequests = Math.max(this.peakRequests, this._requestCount(now));
    const classification = classifyVenueResponse(event);
    this.counts.venueResponses++;
    this._increment(this.byStatus, Number.isInteger(classification.status) && classification.status >= 100 && classification.status <= 599
      ? String(classification.status) : 'unknown');
    this._increment(this.byCode, code(classification.code));
    this._increment(this.byCategory, classification.category);
    this._increment(this.byPath, path(event.path));
    if (classification.blocksEntries) {
      this.counts.restrictionResponses++;
      this._notice(event, classification, time(event.at) ?? now);
    }
  }

  _signal(key, at) {
    if (!key) return null;
    if (!this.signals.has(key)) {
      this.signals.set(key, { signalKey: key, kind: 'unknown', symbol: null, side: null,
        firstObservedAt: at, closedAt: null, unfilled: false, hasOrder: false,
        entryQuantity: 0, exitQuantity: 0, entryBase: 0, exitBase: 0,
        entryNotional: 0, exitNotional: 0, feesUsdt: 0, feesComplete: true, errors: new Set() });
      if (this.signals.size > this.limits.signals) {
        const candidates = [...this.signals.entries()];
        const victim = candidates.find(([k, s]) => k !== key && !s.hasOrder)
          ?? candidates.find(([k, s]) => k !== key && s.closedAt !== null)
          ?? candidates.find(([k]) => k !== key);
        this.signals.delete(victim[0]); this.evicted.signals++;
      }
    }
    return this.signals.get(key);
  }

  _trim(map, maximum, type) {
    while (map.size > maximum) {
      const first = map.keys().next().value;
      const value = map.get(first);
      this.signals.get(value.signalKey)?.errors.add(type + '_history_evicted');
      map.delete(first); this.evicted[type]++;
    }
  }

  observeJournal(row) {
    if (!row || typeof row !== 'object' || typeof row.event !== 'string') return;
    this.counts.journalRows++;
    this._increment(this.journalEvents, /^[a-z_]{1,64}$/.test(row.event) ? row.event : 'unknown');
    const at = time(row.at) ?? time(row.observed) ?? time(this.now());
    const clientKey = id(row.clientOrderId);
    let order = clientKey ? this.orders.get(clientKey) : null;
    const signalKey = id(row.signalId ?? row.signal?.id) ?? order?.signalKey;
    const relevant = row.event === 'signal' || row.event === 'random_entry_planned' || signalKey;
    const signal = relevant ? this._signal(signalKey, at) : null;
    if (signal) {
      if (row.random === true || row.signal?.random === true || row.event === 'random_entry_planned') signal.kind = 'random_major';
      else if (signal.kind !== 'random_major' && (row.random === false || row.event === 'signal')) signal.kind = 'gap';
      signal.symbol ??= symbol(row.symbol ?? row.signal?.symbol);
      if (phase(row.phase) !== 'close') signal.side ??= side(row.side ?? row.signal?.side);
      if (row.event === 'order_intent') signal.hasOrder = true;
    }
    if (row.event === 'signal' && signal?.kind === 'gap' && [...this.signals.values()].some(s =>
      s.kind === 'random_major' && s.closedAt === null && s.entryBase > s.exitBase)) {
      this.counts.observedGapSignalsWhileRandomPositionOpen++;
    }
    if (row.event === 'order_intent' && clientKey && signal) {
      order = { signalKey, phase: phase(row.phase), side: side(row.side), symbol: symbol(row.symbol),
        multiplier: positive(row.contractMultiplier) ? row.contractMultiplier : null, fillKind: null, rejected: false };
      this.orders.set(clientKey, order); this._trim(this.orders, this.limits.orders, 'orders');
    }
    if (row.event === 'order_cancel_request') this.counts.cancellationsRequested++;
    if (row.event === 'order_cancel_ack' && row.accepted === true) this.counts.cancellationsAccepted++;
    if (row.event === 'order_send_returned' && row.ok === false) {
      if (row.code != null && String(row.code) !== '200' || Number(row.httpStatus) >= 400) {
        if (!order?.rejected) this.counts.orderRejections++;
        if (order) order.rejected = true;
      } else this.counts.uncertainSubmissions++;
    }
    if (row.event === 'order_ack' && row.status === 'rejected' && !order?.rejected) {
      this.counts.orderRejections++; if (order) order.rejected = true;
    }
    if (row.event === 'order_fill') this._fill(row, signal, order, clientKey);
    if (signal && (row.event === 'flat_verified' || row.event === 'flat_verified_recovery' && row.hadExposure === true ||
        row.event === 'close_verified_flat' && row.flat === true && row.openOrderCount === 0)) signal.closedAt ??= at;
    if (signal && row.event === 'flat_after_unfilled_entry') { signal.unfilled = true; signal.closedAt ??= at; }
    if (signal && row.event === 'entry_quantity_adopted') signal.errors.add('unreconciled_entry_quantity');
    if (row.event === 'depth_below_size') {
      this.depth.push({ at, signalKey: signalKey ?? null, symbol: symbol(row.symbol), phase: phase(row.phase),
        requiredBase: finite(row.requiredBase) ? row.requiredBase : null,
        availableBase: finite(row.availableBase) ? row.availableBase : null });
      if (this.depth.length > this.limits.depth) this.depth.shift();
    }
    if (row.event === 'venue_entry_restriction') this._notice(row.details ?? {}, {
      category: ['authentication', 'access', 'permission', 'account_restriction', 'storage'].includes(row.category) ? row.category : 'unknown',
      reason: typeof row.reason === 'string' && /^venue_[a-z_]{1,64}$/.test(row.reason) ? row.reason : null,
      status: finite(row.details?.status) ? row.details.status : null, code: code(row.details?.code),
      message: row.details?.message,
    }, time(row.since) ?? at);
  }

  _fill(row, signal, order, clientKey) {
    const fillKey = id(row.fillId);
    if (!fillKey) {
      this.counts.fillRecordsWithoutId++; signal?.errors.add('fill_identity_unavailable'); return;
    }
    const key = (id(row.orderId) ?? clientKey ?? signal?.signalKey ?? 'unknown') + ':' + fillKey;
    const signature = createHash('sha256').update(JSON.stringify([symbol(row.symbol), side(row.side), phase(row.phase),
      finite(row.price) ? row.price : null, finite(row.quantity) ? row.quantity : null,
      finite(row.fee) ? row.fee : null, row.feeAsset === 'USDT' ? 'USDT' : null, row.aggregateFill === true])).digest('hex');
    if (this.fillIds.has(key)) {
      this.counts.duplicateFillRecords++;
      if (this.fillIds.get(key).signature !== signature) signal?.errors.add('conflicting_duplicate_fill');
      return;
    }
    this.fillIds.set(key, { signalKey: signal?.signalKey, signature });
    this._trim(this.fillIds, this.limits.fills, 'fills');
    this.counts.uniqueFillRecords++;
    if (!signal) return;
    const fillPhase = phase(row.phase) ?? order?.phase;
    const multiplier = positive(row.contractMultiplier) ? row.contractMultiplier : order?.multiplier;
    const fillSide = side(row.side) ?? order?.side;
    const fillSymbol = symbol(row.symbol) ?? order?.symbol;
    if (!positive(row.price) || !positive(row.quantity) || !positive(multiplier) || !fillPhase || !fillSide) {
      signal.errors.add('fill_price_quantity_multiplier_or_side_unavailable'); return;
    }
    signal.symbol ??= fillSymbol;
    if (fillPhase === 'open') signal.side ??= fillSide;
    if (!signal.symbol || !signal.symbol.endsWith('USDT') || signal.symbol !== fillSymbol ||
        !signal.side || (fillPhase === 'open' ? fillSide !== signal.side : fillSide === signal.side)) {
      signal.errors.add('fill_symbol_or_direction_mismatch'); return;
    }
    const kind = row.aggregateFill === true ? 'aggregate' : 'individual';
    if (order) {
      if (order.fillKind && order.fillKind !== kind) signal.errors.add('mixed_aggregate_and_individual_fills');
      order.fillKind ??= kind;
    }
    const base = row.quantity * multiplier;
    const notional = base * row.price;
    if (!finite(base) || !finite(notional)) { signal.errors.add('invalid_fill_arithmetic'); return; }
    if (fillPhase === 'open') { signal.entryQuantity += row.quantity; signal.entryBase += base; signal.entryNotional += notional; }
    else { signal.exitQuantity += row.quantity; signal.exitBase += base; signal.exitNotional += notional; }
    if (finite(row.fee) && row.fee >= 0 && (row.fee === 0 || row.feeAsset === 'USDT')) signal.feesUsdt += row.fee;
    else signal.feesComplete = false;
  }

  _performance(signal) {
    const errors = [...signal.errors];
    const matched = signal.entryBase > 0 && signal.exitBase > 0 &&
      Math.abs(signal.entryBase - signal.exitBase) <= Math.max(signal.entryBase, signal.exitBase) * 1e-10;
    const confirmedUnfilled = signal.unfilled && signal.entryBase === 0 && signal.exitBase === 0 && errors.length === 0;
    if (!matched && signal.closedAt !== null && !confirmedUnfilled) errors.push('entry_exit_quantity_incomplete');
    const grossKnown = signal.closedAt !== null && matched && errors.length === 0;
    const gross = grossKnown ? (signal.side === 'buy' ? 1 : -1) * (signal.exitNotional - signal.entryNotional) : null;
    if (grossKnown && !signal.feesComplete) errors.push('fees_incomplete_or_other_currency');
    return { signalKey: signal.signalKey, kind: signal.kind, symbol: signal.symbol, side: signal.side,
      firstObservedAt: signal.firstObservedAt, closedAt: signal.closedAt,
      status: confirmedUnfilled ? 'unfilled'
        : signal.closedAt === null ? 'awaiting_close' : errors.length ? 'incomplete' : 'closed_before_funding',
      entryQuantity: round(signal.entryQuantity), exitQuantity: round(signal.exitQuantity),
      entryBase: round(signal.entryBase), exitBase: round(signal.exitBase),
      grossPnlUsdt: round(gross), observedFeesUsdt: round(signal.feesUsdt), feesComplete: signal.feesComplete,
      netBeforeFundingUsdt: grossKnown && signal.feesComplete ? round(gross - signal.feesUsdt) : null,
      fundingStatus: 'unavailable', netPnlUsdt: null, incompleteReasons: errors };
  }

  snapshot() {
    const at = time(this.now()) ?? 0;
    const recentSignals = [...this.signals.values()].map(signal => this._performance(signal));
    const performanceByStrategy = {};
    for (const kind of ['gap', 'random_major', 'unknown']) {
      const rows = recentSignals.filter(row => row.kind === kind);
      const complete = rows.filter(row => row.status === 'closed_before_funding');
      performanceByStrategy[kind] = { retainedSignals: rows.length, completeBeforeFunding: complete.length,
        incompleteClosed: rows.filter(row => row.status === 'incomplete').length,
        knownNetBeforeFundingUsdt: round(complete.reduce((sum, row) => sum + row.netBeforeFundingUsdt, 0)),
        fundingStatus: 'unavailable', netPnlUsdt: null };
    }
    return { schema: 1, accountKey: this.accountKey, version: this.version, codeHash: this.codeHash,
      startedAt: this.startedAt, at, settings: JSON.parse(JSON.stringify(this.settings)), settingsHash: this.settingsHash,
      counts: { ...this.counts }, requests: { windowResolutionMs: 1000, windowBuckets: 60,
        recentRequestStarts: this._requestCount(at), peakRecentRequestStarts: this.peakRequests,
        byStatus: Object.fromEntries(this.byStatus), byCode: Object.fromEntries(this.byCode),
        byCategory: Object.fromEntries(this.byCategory), byPath: Object.fromEntries(this.byPath) },
      journalEvents: Object.fromEntries(this.journalEvents), recentRestrictions: this.notices.map(row => ({ ...row })),
      recentDepthShortfalls: this.depth.map(row => ({ ...row })),
      performance: { scope: 'retained_signals_only', byStrategy: performanceByStrategy, recentSignals },
      retention: { limits: { ...this.limits }, signals: this.signals.size, orders: this.orders.size,
        fillIds: this.fillIds.size, evicted: { ...this.evicted } } };
  }
}
