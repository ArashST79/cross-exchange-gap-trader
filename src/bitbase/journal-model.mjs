const labels = {
  entry_intent: 'Limit entry prepared',
  entry_ack: 'Bitbase acknowledged the order',
  entry_cancel_request: 'Cancel requested',
  entry_cancel_ack: 'Bitbase acknowledged cancellation',
  entry_cancel_unconfirmed: 'Cancellation unconfirmed',
  entry_terminal: 'Final entry status verified',
  exit_plan: 'Exit plan selected',
  close_intent: 'Market close requested',
  trade_terminal: 'Trade lifecycle completed',
  runner_halted: 'Live runner halted',
};

export function bitbaseJournal(events, { venue = 'Bitbase', entryLabel = 'Limit entry prepared' } = {}) {
  const venueLabels = Object.fromEntries(Object.entries(labels).map(([key,value]) => [key, value.replaceAll('Bitbase',venue)]));
  venueLabels.entry_intent=entryLabel;
  const orders = [];
  let current;
  for (const event of events) {
    if (event.event === 'entry_intent') {
      current = {
        key: event.seq, at: event.at, preset: event.preset, symbol: event.symbol, side: event.side, limitPrice: event.price,
        requested: event.quantity, gapBps: event.gapBps, marginBudget: event.marginBudget,
        estimatedMargin: event.estimatedMargin, leverage: event.leverage, status: 'Prepared', timeline: [],
        signalId: event.signalId, signalAt: event.signalAt, moveBps: event.moveBps, baseline: event.baseline,
        signalPrice: event.signalPrice, thresholdBps: event.thresholdBps, windowMs: event.windowMs,
        observedDurationMs: event.observedDurationMs, touch: event.touch, referencePrice: event.referencePrice,
        source: event.source === 'scheduled' ? 'scheduled' : event.source === 'micro' ? 'micro' : 'binance_jump',
        timeInForce: event.timeInForce,
        retainedGapBps: event.retainedGapBps, offsetBps: event.offsetBps,
      };
      orders.push(current);
    }
    if (!current || !venueLabels[event.event] || (event.orderId && current.orderId && event.orderId !== current.orderId)) continue;
    current.timeline.push({ at: event.at, label: venueLabels[event.event], reason: event.reason ?? event.state });
    if (event.event === 'entry_ack') {
      current.orderId = event.orderId;
      current.ackAt = event.ackAt ?? event.at;
      current.ackMs = event.latencyMs;
      current.dispatchAt = event.dispatchAt;
      current.referencePriceAtAck = event.referencePriceAtAck;
      current.referenceExchangeAtAck = event.referenceExchangeAtAck;
      current.wire = event.wire;
      current.status = 'Accepted';
    } else if (event.event === 'entry_cancel_request') {
      current.cancelAt = event.at;
      current.status = 'Cancel requested';
    } else if (event.event === 'entry_cancel_ack') {
      current.cancelAckAt = event.at;
      current.status = 'Confirming cancellation';
    } else if (event.event === 'entry_cancel_unconfirmed') {
      current.cancelError = event.reason;
    } else if (event.event === 'entry_terminal') {
      current.filled = event.filled;
      current.fillPrice = event.filled > 0 ? event.fillPrice : null;
      current.venueCreatedAt = event.createdAt;
      current.venueUpdatedAt = event.updatedAt;
      current.fillObservedAt = event.filled > 0 ? event.at : null;
      current.status = event.filled > 0
        ? (event.filled < current.requested ? 'Partially filled' : 'Filled') : 'Unfilled';
    } else if (event.event === 'exit_plan') {
      current.exitPolicy = event.policy;
      current.plannedHoldMs = event.plannedHoldMs;
    } else if (event.event === 'close_intent') {
      current.closeRequestedAt = event.at;
      current.closeReason = event.reason;
      current.status = 'Closing';
    } else if (event.event === 'runner_halted') {
      current.status = 'Unresolved';
      current.reason = event.reason;
    } else if (event.event === 'trade_terminal') {
      current.reason = event.reason;
      if (event.reason === 'manual_close' || current.filled > 0) {
        current.status = 'Closed';
        current.closeReason = event.reason;
        current.flatAt = event.at;
        current.filled ??= event.filled;
      } else if (event.reason === 'entry_unfilled') {
        current.status = 'Unfilled';
      } else if (event.reason?.startsWith('venue_')) {
        current.status = 'No venue order';
      } else {
        current.status = 'Skipped';
      }
      current = undefined;
    }
  }
  return orders.reverse().slice(0, 300);
}

const triggerMode = 'confirmed_binance_jump';
const pair = symbol => symbol.replace('_', '').toUpperCase();

export function executionSnapshot({ orders, candidates, symbols, tradingSymbols = symbols, paper, live, account, now = Date.now(), venue = 'Bitbase', session = 'bitbase' }) {
  const status = { Prepared: 'intent', Accepted: 'accepted', 'Cancel requested': 'cancel requested',
    'Confirming cancellation': 'cancel pending', Filled: 'filled', 'Partially filled': 'partially filled',
    Closing: 'closing', Closed: 'closed', Unfilled: 'unfilled', Skipped: 'skipped',
    Unresolved: 'unknown', 'No venue order': 'unfilled' };
  const attempts = orders.map(row => {
    const fillVerified = row.filled > 0 && row.fillPrice > 0;
    const reference = row.referencePriceAtAck;
    const captureBps = fillVerified && reference > 0
      ? (row.side === 'buy' ? reference / row.fillPrice - 1 : row.fillPrice / reference - 1) * 10_000 : null;
    const timeline = row.timeline.map(x => ({ at: x.at, label: x.label + (x.reason ? ' · ' + x.reason : '') }));
    if (Number.isFinite(row.signalAt)) timeline.unshift({ at: row.signalAt, label: 'Bot detected the Binance jump.' });
    if (Number.isFinite(row.dispatchAt)) timeline.push({ at: row.dispatchAt, label: 'Entry order dispatched.' });
    if (fillVerified && Number.isFinite(row.venueUpdatedAt)) timeline.push({ at: row.venueUpdatedAt,
      label: venue + ' final order update · ' + row.filled + ' contracts at average ' + row.fillPrice + '.' });
    return {
      session, venue, preset: row.preset, symbol: pair(row.symbol), side: row.side, at: row.at,
      signalId: row.signalId, entryClientOrderId: String(row.key), orderId: row.orderId,
      source: row.source, strategy: row.source === 'micro' ? 'micro' : row.source === 'scheduled' ? 'scheduled' : 'gap',
      orderKind: row.timeInForce?.toLowerCase() ?? 'gtc',
      triggerMode: ['scheduled','micro'].includes(row.source) ? null : triggerMode, triggerThresholdBps: row.thresholdBps,
      triggerWindowMs: row.windowMs, status: status[row.status] ?? 'unknown',
      reasons: row.reason ? [row.reason] : [], timeline,
      opened: row.filled > 0, fillPriceVerified: fillVerified, flatConfirmed: row.status === 'Closed',
      fillPrice: row.fillPrice, quantity: row.filled, requested: row.limitPrice, requestedQuantity: row.requested,
      gapBps: row.gapBps, moveBps: row.moveBps, baselinePrice: row.baseline, signalPrice: row.signalPrice,
      observedDurationMs: row.observedDurationMs,
      binanceDecisionPrice: row.referencePrice, touch: row.touch, captureBps,
      capturePct: captureBps != null && row.gapBps > 0 ? captureBps / row.gapBps * 100 : null,
      captureReference: { ackAt: row.ackAt, binancePrice: reference, binanceExchangeMs: row.referenceExchangeAtAck },
      ackAt: row.ackAt, httpMs: row.ackMs,
      preSendMs: Number.isFinite(row.dispatchAt) && Number.isFinite(row.signalAt) ? row.dispatchAt - row.signalAt : null,
      fillObservedMs: Number.isFinite(row.fillObservedAt) && Number.isFinite(row.dispatchAt)
        ? row.fillObservedAt - row.dispatchAt : null,
      cancelAudit: row.cancelAckAt ? 'Cancel acknowledged' : row.cancelError ? 'Cancel unconfirmed · ' + row.cancelError :
        row.cancelAt ? 'Cancel requested' : '—',
      entryWire: row.wire && { transportToFetchMs: row.wire.transportToRequestObservedMs,
        browserRequestToSendMs: row.wire.requestToHttpSendMs, sendToHeadersMs: row.wire.httpSendEndToFirstHeaderMs,
        headersToAckMs: row.wire.headersObservedToAckMs, requestToHeadersMs: row.wire.requestToHeadersMs },
      entryRevalidation: row.touch > 0 ? { gapBps: row.gapBps, retainedGapBps: row.retainedGapBps,
        offsetBps: row.offsetBps } : null,
      plannedHoldMs: row.plannedHoldMs, exitPolicy: row.exitPolicy, closeReason: row.closeReason,
      marginBudget: row.marginBudget, estimatedMargin: row.estimatedMargin, sizingLeverage: row.leverage,
    };
  });
  const signals = candidates.map(row => ({ session, symbol: pair(row.symbol), at: row.at, side: row.side,
    source: 'binance_jump', triggerMode, triggerThresholdBps: row.thresholdBps, triggerWindowMs: row.windowMs,
    moveBps: row.moveBps, gapBps: row.gapBps, intent: Boolean(row.size),
    reasons: row.size ? [] : ['sizing_unavailable'] }));
  const heartbeatAt = Math.min(paper.lastTradeAt ?? 0, paper.lastBitbaseBookAt ?? 0);
  return {
    sessions: [{ id: session, venue, referenceVenue: 'Binance',
      mode: live.status === 'live' || live.status === 'halted' ? 'live' : 'paper',
      symbols, tradingSymbols, signalMode: triggerMode,
      signalConfirmations: paper.requiredObservations, signalThresholdBps: paper.thresholdBps,
      fatal: live.status === 'halted' ? live.lastReason : null,
      heartbeat: { at: heartbeatAt, state: live.busy ? 'managing' : 'waiting' }, lastAt: heartbeatAt,
      marginBalance: Number.isFinite(account?.availableMargin) ? { usdt: account.availableMargin, at: account.observedAt } : null,
    }], attempts, signals, updatedAt: now,
  };
}
