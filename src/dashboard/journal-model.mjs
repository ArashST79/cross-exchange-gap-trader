import { timelineEvent } from './order-timeline.mjs';
import { sanitizeVenueMessage } from '../live/venue-restrictions.mjs';

const numeric = value => Number.isFinite(value) ? value : null;
const wall = at => numeric(at?.wallMs) ?? numeric(at);

export function journalEntryGate(row) {
  if (typeof row.entryGate?.blocked === 'boolean') return row.entryGate;
  switch (row.event) {
    case 'halted':
    case 'exposure_unknown':
    case 'management_required':
      return { blocked: true, reason: row.reason ?? row.event };
    case 'flat_verified':
    case 'flat_verified_recovery':
    case 'flat_after_unfilled_entry':
    case 'flat_check_cleared':
      return { blocked: false };
  }
  return null;
}

function applyEntryPermission(session, permission, observedAt) {
  if (!permission || typeof permission.blocked !== 'boolean') return;
  const updatedAt = numeric(permission.updatedAt) ?? numeric(permission.clearedAt) ?? observedAt;
  if (updatedAt === null || updatedAt < (session.entryPermission?.updatedAt ?? -Infinity)) return;
  session.entryPermission = {
    blocked: permission.blocked,
    reason: permission.blocked && typeof permission.reason === 'string' && /^[a-z_]{1,80}$/.test(permission.reason)
      ? permission.reason : permission.blocked ? 'venue_account_restricted' : null,
    message: permission.blocked ? sanitizeVenueMessage(permission.details?.message) : null,
    updatedAt,
  };
}

export function journalModel(files, limit = 3000) {
  const sessions = [], signals = [], attempts = [];
  for (const [id, file] of files) {
    if (!file.rows.some(row => typeof row?.event === 'string')) continue;
    const lbankMulti = /(?:^|\/)live-multi-orders-/.test(id);
    const session = { id, venue: lbankMulti ? 'LBank' : 'Bitunix',
      mode: lbankMulti ? 'live' : undefined, referenceVenue: 'Binance', symbols: [], tradingSymbols: [],
      lastAt: null, heartbeat: null, ended: false };
    if (file.accountKeys?.size === 1) [session.accountKey] = file.accountKeys;
    else if (file.accountKeys?.size > 1) session.mixedAccounts = true;
    const bySignal = new Map();
    const trackedOrders = new Map();
    const byClientOrder = new Map();
    const signalRows = new Map();
    const retrySignals = new Map();
    const latestCandidate = new Map();
    let active = null;
    for (const row of file.rows) {
      if (typeof row.accountKey === 'string' && /^[a-f0-9]{64}$/.test(row.accountKey)) {
        if (session.accountKey && session.accountKey !== row.accountKey) session.mixedAccounts = true;
        if (!session.mixedAccounts) session.accountKey = row.accountKey;
      }
      const at = wall(row.at);
      if (lbankMulti) {
        const gate = journalEntryGate(row);
        if (gate) session.entryGate = { ...gate, at };
      }
      const linked = byClientOrder.get(row.clientOrderId)
        ?? (row.signalId != null ? trackedOrders.get(row.signalId + '/' + (row.basket ?? '')) : undefined);
      if (linked) {
        timelineEvent(linked, row);
        if (row.event === 'order_fill' && lbankMulti && numeric(row.price) !== null) {
          const executionMs = numeric(row.exchangeExecutionMs);
          (linked.venueFills ??= []).push({
            phase: row.phase?.startsWith('close') ? 'exit' : 'entry',
            price: row.price,
            quantity: numeric(row.quantity),
            executionMs,
            precision: executionMs === null ? null : executionMs % 1000 === 0 ? 'second' : 'millisecond',
          });
        }
        if(row.event==='entry_attempt_selected')trackedOrders.set(row.signalId+'/'+(row.basket??''),linked);
        if(row.event==='entry_cancel_ack_pending'){linked.status='cancel ACK · checking';linked.cancelAckPending=true;}
        if(row.event==='order_reconciled')linked.cancelAckPending=false;
        if(row.event==='entry_retry_stopped')linked.retryStopReason=row.reason;
        if(row.event==='entry_cycle_observation')linked.cycleObservation=row;
        if(row.cycleTiming&&row.phase==='open')linked.cycleTiming=row.cycleTiming;
        if(row.event==='order_dispatch'&&row.phase==='open'&&row.entryRevalidation){linked.entryRevalidation=row.entryRevalidation;linked.requested=numeric(row.submittedPrice);linked.requestedQuantity=numeric(row.submittedQuantity);}
        if (row.phase?.startsWith('close') && row.clientOrderId) byClientOrder.set(row.clientOrderId, linked);
        if (row.event === 'exit_plan') {
          linked.opened = true;
          linked.exitPolicy = row.timerOnly === true ? 'Timed 10–30 seconds'
            : row.gapMode === 'late' ? (row.maxHoldMs === 60_000 ? 'Short hold · up to 1 minute' : 'Late reverse-gap exit')
            : row.random === true ? 'Major entry exit' : 'Standard exit policy';
          linked.plannedHoldMs = numeric(row.maxHoldMs);
        }
        if (row.event === 'exit_decision' || row.event === 'exit_dispatch') {
          linked.closeReason = row.exitReason ?? row.reason ?? linked.closeReason;
        }
        if (row.event === 'flat_verified_recovery' && row.hadExposure === true) {
          Object.assign(linked, { status: 'closed', opened: true, flatConfirmed: true,
            closeReason: row.exitReason ?? linked.closeReason ?? 'recovery_reason_unavailable' });
        }
      }
      if (at !== null && (session.lastAt === null || at > session.lastAt)) session.lastAt = at;
      switch (row.event) {
        case 'account_safety_started':
          applyEntryPermission(session, row.permission, at);
          break;
        case 'venue_entry_restriction':
          applyEntryPermission(session, { ...row, blocked: true }, at);
          break;
        case 'venue_entry_restriction_reviewed':
        case 'venue_entry_restriction_cleared':
          applyEntryPermission(session, { ...row.permission, blocked: false,
            updatedAt: numeric(row.clearedAt) ?? numeric(row.updatedAt) ?? at }, at);
          break;
        case 'feed_health':
          applyEntryPermission(session, row.venuePermission, at);
          if (at !== null) session.heartbeat = { ...session.heartbeat, at };
          break;
        case 'margin_balance_refreshed':
          if (lbankMulti && at !== null && numeric(row.balance) !== null && row.balance >= 0 &&
              at >= (session.marginBalance?.at ?? 0)) {
            session.marginBalance = { usdt: row.balance, at };
          }
          break;
        case 'startup':
          Object.assign(session, { start: at, mode: row.mode, venue: row.venue ?? session.venue,
            referenceVenue: row.referenceVenue ?? session.referenceVenue, symbols: row.symbols ?? [],
            tradingSymbols: row.tradingSymbols ?? row.symbols ?? [], sizing: row.sizing,
            sides: row.sides ?? (row.side ? [row.side] : []),
            movers: row.movers, nextRotationAt: row.nextRotationAt, nextFastRotationAt: row.nextFastRotationAt,
            moveBps: row.moveThresholdBps, minGapBps: row.minGapBps });
          break;
        case 'entry_signal_policy':
          session.signalMode=row.signalMode;session.signalThresholdBps=row.thresholdBps;session.signalLeadMs=row.leadMs;
          session.signalConfirmations = numeric(row.confirmations);
          break;
        case 'universe_rotated':
          Object.assign(session, { symbols: row.symbols, tradingSymbols: row.tradingSymbols,
            movers: row.movers, nextRotationAt: row.nextRotationAt, nextFastRotationAt: row.nextFastRotationAt });
          break;
        case 'scheduled_slot':
          if (row.slot && (!session.schedule || row.slot.start >= session.schedule.start)) session.schedule = row.slot;
          break;
        case 'leverage_change_result':
          if (lbankMulti && row.symbol) {
            session.symbols.push(row.symbol);
            if (row.accepted === true) session.tradingSymbols.push(row.symbol);
          }
          break;
        case 'universe_refresh_failed':
          if (row.nextRotationAt) session.nextRotationAt = row.nextRotationAt;
          if (row.nextFastRotationAt) session.nextFastRotationAt = row.nextFastRotationAt;
          break;
        case 'heartbeat':
          session.heartbeat = { at, booksPerMin: row.bookUpdates * 4, state: row.tradingState,
            ordersSubmitted: row.ordersSubmitted, tradesClosed: row.tradesClosed };
          break;
        case 'live_multi_summary':
        case 'summary':
          session.ended = true;
          if (row.unresolved) session.fatal = 'Exposure unresolved · runner halted';
          break;
        case 'signal_skipped':
        case 'entry_candidate':
          signals.push({ session: id, venue: session.venue, at, symbol: row.symbol, side: row.side,
            strategy: row.strategy ?? 'gap',
            moveBps: numeric(row.moveBps), gapBps: numeric(row.gapBps), spreadBps: numeric(row.spreadBps),
            reasons: row.reason ? [row.reason] : [], intent: row.event === 'entry_candidate' });
          if (row.signalId) bySignal.set(row.signalId, { ...signals.at(-1), reference: row.referencePrice });
          if (row.event === 'entry_candidate') latestCandidate.set(row.symbol, row);
          break;
        case 'signal':
          if (!row.signal?.id) break;
          signals.push({ session: id, venue: session.venue, at: wall(row.signal.at) ?? at,
            symbol: row.signal.symbol, side: row.signal.side, moveBps: numeric(row.signal.moveBps),
            triggerMode:row.signal.triggerMode,baselinePrice:numeric(row.signal.baseline),measurementStartAt:row.signal.measurementStartAt,measurementEndAt:row.signal.measurementEndAt,predictedUpdateAt:row.signal.predictedUpdateAt,
            confirmationCount: numeric(row.signal.confirmationCount), confirmationSpanMs: numeric(row.signal.confirmationSpanMs),
            triggerWindowMs: numeric(row.signal.windowMs), triggerThresholdBps: numeric(row.signal.thresholdBps),
            entryPolicy: row.entryPolicy,
            source: row.signal.source === 'binance_jump' ? 'binance_jump' : 'gap',
            signalPrice: numeric(row.signal.signalPrice),
            observedDurationMs: row.signal.triggerMode==='lbank_cycle' ? row.signal.measurementEndAt-row.signal.measurementStartAt : Number.isFinite(row.signal.exchangeMs) && Number.isFinite(row.signal.baselineExchangeMs)
              ? row.signal.exchangeMs - row.signal.baselineExchangeMs : null,
            gapBps: numeric(row.entryGapBps ?? row.quote?.directionalGapBps), spreadBps: numeric(row.quote?.spreadBps),
            reasons: row.disposition ? [row.disposition] : row.eligible ? [] : ['quote_gate'],
            intent: row.eligible === true && !row.disposition });
          bySignal.set(row.signal.id, { ...signals.at(-1), reference: row.quote?.binance?.lastTrade });
          signalRows.set(row.signal.id, row);
          break;
        case 'entry_retry_ready':
          if(row.retrySignal)retrySignals.set(row.signalId,{event:'signal',signal:row.retrySignal});
          break;
        case 'random_entry_planned':
          if (row.signalId) signalRows.set(row.signalId, row);
          break;
        case 'paper_order':
        case 'order_intent': {
          if (row.phase && row.phase !== 'open') break;
          const signal = bySignal.get(row.signalId);
          const source = row.attemptNumber>1 ? retrySignals.get(row.signalId)??signalRows.get(row.signalId) : signalRows.get(row.signalId);
          const scheduled = row.random === true || source?.event === 'random_entry_planned';
          const attempt = { ...signal, session: id, venue: session.venue, at, symbol: row.symbol ?? signal?.symbol,
            side: row.side ?? signal?.side, status: row.event === 'paper_order' ? 'simulated order' : 'intent',
            source: scheduled ? 'scheduled' : signal?.source ?? 'gap', orderKind: row.orderKind ?? source?.orderKind,
            signalId: row.signalId, attemptNumber:row.attemptNumber??1,maxAttempts:row.maxAttempts??1,priceWindowId:row.attemptNumber>1?row.signalId+'-try-'+row.attemptNumber:row.signalId, entryClientOrderId: row.clientOrderId,
            ...(source?.signal?.triggerMode==='lbank_cycle'?{triggerMode:'lbank_cycle',moveBps:source.signal.moveBps,baselinePrice:source.signal.baseline,signalPrice:source.signal.signalPrice,measurementStartAt:source.signal.measurementStartAt,measurementEndAt:source.signal.measurementEndAt,observedDurationMs:source.signal.windowMs,triggerWindowMs:source.signal.windowMs}:{}),
            requested: numeric(row.limit ?? row.price),
            basket: row.basket, binanceDecisionPrice: numeric(signal?.reference) };
          trackedOrders.set(row.signalId + '/' + (row.basket ?? ''), attempt);
          if (row.clientOrderId) byClientOrder.set(row.clientOrderId, attempt);
          if (source) timelineEvent(attempt, source);
          attempts.push(attempt);
          break;
        }
        case 'order_dispatch':
        case 'order_send_returned':
        case 'order_unfilled_confirmed':
        case 'order_abandoned':
        case 'order_ack':
        case 'order_reconciled':
        case 'order_fill':
        case 'flat_verified':
        case 'paper_entry':
        case 'paper_exit':
        case 'paper_cancel': {
          const attempt = byClientOrder.get(row.clientOrderId)
            ?? trackedOrders.get(row.signalId + '/' + (row.basket ?? ''));
          if (!attempt) break;
          if (['order_send_returned', 'order_unfilled_confirmed'].includes(row.event) &&
              row.clientOrderId !== attempt.entryClientOrderId) break;
          if (row.event === 'order_dispatch' && row.phase === 'open') {
            attempt.dispatchAt = wall(row.dispatch);
            attempt.gapBps = numeric(row.entryRevalidation?.gapBps ?? row.quote?.directionalGapBps);
            attempt.touch = numeric(row.quote?.lbank?.executablePrice);
            attempt.binanceDecisionPrice = numeric(row.quote?.binance?.lastTrade);
            attempt.preSendMs = numeric(row.timing?.signalToSubmitMs);
          } else if (row.event === 'order_send_returned') {
            if (row.ok === true && row.orderId) {
              attempt.status = 'accepted';
              attempt.orderId = row.orderId;
            } else if (row.code != null && Number(row.code) !== 200) {
              attempt.status = 'rejected';
              attempt.reasons = [...(attempt.reasons ?? []), session.venue + ' code ' + row.code];
            }
          } else if (row.event === 'order_unfilled_confirmed') {
            if (attempt.status !== 'rejected') attempt.status = 'unfilled';
            attempt.flatConfirmed = true;
          } else if (row.event === 'order_abandoned' && row.phase === 'open') {
            attempt.status = 'skipped';
            if (row.reason) attempt.reasons = [...(attempt.reasons ?? []), row.reason];
          } else if (row.event === 'order_ack' && row.phase === 'open') {
            attempt.orderId = row.orderId ?? attempt.orderId;
            if (session.venue === 'LBank' && row.status === 'accepted' && row.quote?.usable &&
                row.quote.binance?.lastTrade > 0 && Number.isFinite(wall(row.ackAt))) {
              attempt.captureReference = {
                ackAt: wall(row.ackAt),
                binancePrice: row.quote.binance.lastTrade,
                binanceExchangeMs: numeric(row.quote.binance.exchangeMs),
              };
            }
            attempt.entryWire = row.wire;
            attempt.httpMs = numeric(row.timing?.submitToAckMs);
            attempt.signalToAckMs = row.orderId && Number.isFinite(attempt.preSendMs) && Number.isFinite(attempt.httpMs)
              ? attempt.preSendMs + attempt.httpMs : null;
            if (attempt.status === 'intent') attempt.status = row.status;
          } else if (row.event === 'paper_entry' || (row.event === 'order_fill' && row.phase === 'open')) {
            const qty = (attempt.quantity ?? 0) + row.quantity;
            if (qty > 0) {
              attempt.fillPrice = ((attempt.fillPrice ?? 0) * (attempt.quantity ?? 0) + row.price * row.quantity) / qty;
              attempt.quantity = qty;
              attempt.fillPriceVerified = row.event === 'order_fill';
              attempt.opened = true;
              attempt.status = row.event === 'paper_entry' ? 'simulated fill' : 'filled';
              const sign = attempt.side === 'sell' ? -1 : 1;
              if (session.venue !== 'LBank' && attempt.binanceDecisionPrice > 0) {
                attempt.captureBps = sign * 10000 * (attempt.binanceDecisionPrice / attempt.fillPrice - 1);
                if (attempt.gapBps > 0) attempt.capturePct = 100 * attempt.captureBps / attempt.gapBps;
              }
              attempt.gapAtExecutionBps = row.event === 'order_fill' ? numeric(row.gapToFillBps) : null;
              if (row.event === 'paper_entry') attempt.fillObservedMs = numeric(row.signalToFillMs);
              if (Number.isFinite(row.fee)) {
                const costs = attempt.economics ??= {};
                costs.entryCommissionUsdt = (costs.entryCommissionUsdt ?? 0) + row.fee;
                if (row.event === 'paper_entry') costs.netUsdt = -costs.entryCommissionUsdt;
              }
            }
          } else if (row.event === 'paper_exit') {
            const costs = attempt.economics ??= {};
            if (Number.isFinite(row.net)) costs.netUsdt = (costs.netUsdt ?? 0) + row.net;
            if (row.flat) {
              attempt.status = 'simulated close';
              attempt.closePrice = numeric(row.price);
              attempt.closeReason = row.reason;
            }
          } else if (row.event === 'paper_cancel') attempt.status = 'simulated cancel';
          else if (row.event === 'flat_verified') {
            attempt.status = 'closed';
            attempt.opened = true;
            attempt.closeReason = row.exitReason ?? attempt.closeReason ?? 'reason_unavailable';
            attempt.flatConfirmed = true;
          }
          break;
        }
        case 'ioc_outcome':
        case 'limit_entry_outcome': {
          const quote = row.sentQuote;
          active = { session: id, venue: session.venue, at: wall(row.sentAt) ?? at, symbol: row.symbol, side: row.side ?? 'buy',
            source: 'gap',
            status: row.unresolved ? 'unknown' : row.filledAmount > 0 ? 'filled' : 'unfilled',
            gapBps: numeric(quote?.gapBps), spreadBps: numeric(quote?.spreadBps),
            requested: numeric(quote?.price), touch: numeric(quote?.touch), quantity: numeric(quote?.quantity),
            binanceDecisionPrice: numeric(quote?.reference), preSendMs: numeric(row.signalToSendMs),
            httpMs: numeric(row.ackMs), fillObservedMs: numeric(row.fillObservedMs), orderId: row.orderId,
            signalToAckMs: row.orderId && Number.isFinite(row.signalToSendMs) && Number.isFinite(row.ackMs)
              ? row.signalToSendMs + row.ackMs : null,
            gapAtExecutionBps: numeric(row.executionGapBps) };
          active.opened = row.filledAmount > 0;
          const candidate = latestCandidate.get(row.symbol);
          if (candidate) timelineEvent(active, candidate);
          latestCandidate.delete(row.symbol);
          timelineEvent(active, row);
          attempts.push(active);
          active.strategy = row.strategy ?? 'gap';
          active.entryKind = row.timeInForce;
          break;
        }
        case 'ioc_recovery':
        case 'limit_entry_recovery':
          if (active?.symbol === row.symbol && (!active.orderId || active.orderId === row.orderId) && !row.unresolved) {
            active.orderId = row.orderId;
            active.status = row.status === 'NOT_SENT' ? 'skipped' : row.filledAmount > 0 ? 'filled' : 'unfilled';
            if(row.filledAmount>0)active.opened=true;
          }
          break;
        case 'position_confirmed': {
          if (active?.symbol !== row.symbol) break;
          active.positionId = row.positionId;
          active.opened = true;
          timelineEvent(active, row);
          active.quantity = numeric(row.quantity);
          active.fillPrice = numeric(row.entryPrice);
          active.fillPriceVerified = active.fillPrice > 0;
          active.captureBps = numeric(row.entryGapAgainstDispatchReferenceBps);
          const dispatchPriceGap = active.binanceDecisionPrice - active.touch;
          active.capturePct = active.gapBps > 0 && active.captureBps !== null && active.fillPriceVerified &&
            active.binanceDecisionPrice > 0 && active.touch > 0 && dispatchPriceGap !== 0
            ? 100 * (active.binanceDecisionPrice - active.fillPrice) / dispatchPriceGap : null;
          active.slippageBps = active.fillPriceVerified && active.touch > 0
            ? (active.side === 'sell' ? -1 : 1) * (active.fillPrice / active.touch - 1) * 10000 : null;
          break;
        }
        case 'exit_decision':
          if (linked) break;
          if (active?.symbol !== row.symbol) break;
          timelineEvent(active, row);
          active.closeReason = row.exitReason;
          active.exitDecisionPrice = numeric(row.estimatedExitPrice);
          active.economics = { exitSpreadCostBps: numeric(row.estimatedExitSpreadBps) };
          break;
        case 'close_ack':
          if (!active || active.positionId !== row.positionId) break;
          active.closeHttpMs = numeric(row.ackMs);
          timelineEvent(active, row);
          active.closeReason = row.exitReason;
          break;
        case 'close_verified': {
          if (!active || active.positionId !== row.positionId) break;
          active.status = 'closed';
          timelineEvent(active, row);
          active.closeReason = row.exitReason;
          active.closePrice = numeric(row.closePrice);
          active.flatConfirmed = true;
          const entryValue = active.fillPrice * active.quantity;
          const costs = active.economics ??= {};
          costs.netUsdt = numeric(row.netUsdt);
          if (entryValue > 0) {
            const sign = active.side === 'sell' ? -1 : 1;
            if (active.closePrice > 0) active.tradeMoveBps = sign * (active.closePrice / active.fillPrice - 1) * 10000;
            if (row.roundTripFeesUsdt != null) costs.feeCostBps = row.roundTripFeesUsdt / entryValue * 10000;
            if (costs.netUsdt !== null) costs.netReturnBps = costs.netUsdt / entryValue * 10000;
            if (active.exitDecisionPrice > 0 && active.closePrice > 0) {
              costs.exitSlippageBps = sign * (active.exitDecisionPrice - active.closePrice) / active.fillPrice * 10000;
            }
          }
          break;
        }
        case 'exposure_unresolved':
          session.fatal = 'Exposure unresolved · runner halted';
          if (active) active.status = 'unknown';
          break;
        case 'live_attempt_end':
          if (active && (row.outcome === 'flat' || row.outcome === 'flat_unprotected')) {
            active.flatConfirmed = true;
            active.status = 'closed';
          }
          active = null;
          break;
      }
    }
    sessions.push(session);
  }
  for (const attempt of attempts) {
    if (attempt.venue !== 'LBank' || !attempt.fillPriceVerified || !(attempt.fillPrice > 0) ||
        !attempt.captureReference || !['buy', 'sell'].includes(attempt.side)) continue;
    const { binancePrice } = attempt.captureReference;
    const ratio = attempt.side === 'buy' ? binancePrice / attempt.fillPrice : attempt.fillPrice / binancePrice;
    attempt.captureBps = (ratio - 1) * 10_000;
    attempt.capturePct = attempt.gapBps > 0 ? 100 * attempt.captureBps / attempt.gapBps : null;
  }
  return { sessions: sessions.reverse(), signals: signals.reverse().slice(0, limit),
    attempts: attempts.reverse().slice(0, limit) };
}

// Tokyo's civil day starts at 15:00 UTC on the preceding date.
export function tokyoDayStart(now) {
  const day = 86_400_000, offset = 9 * 3_600_000;
  return Math.floor((now + offset) / day) * day - offset;
}

export function currentAccountDay(data, accountKey, now) {
  const dayStart = tokyoDayStart(now);
  const inDay = at => Number.isFinite(at) && at >= dayStart && at < dayStart + 86_400_000;
  const sessions = data.sessions.filter(session => accountKey && session.accountKey === accountKey &&
    !session.mixedAccounts && session.venue === 'LBank' && session.mode === 'live' && inDay(session.lastAt))
    .sort((a, b) => b.lastAt - a.lastAt);
  const ids = new Set(sessions.map(session => session.id));
  const signals = data.signals.filter(row => ids.has(row.session) && inDay(row.at)).sort((a, b) => b.at - a.at);
  const attempts = [];
  for (const row of data.attempts) {
    if (!ids.has(row.session)) continue;
    // A position opened yesterday can still have a fill or a close today.
    const times = [row.at, ...(row.timeline ?? []).map(event => event.at),
      ...(row.venueFills ?? []).map(fill => fill.executionMs)].filter(inDay);
    if (times.length) attempts.push({ ...row, activityAt: Math.max(...times) });
  }
  attempts.sort((a, b) => b.activityAt - a.activityAt);
  return { dayStart, accountKey, sessions, signals, attempts };
}
