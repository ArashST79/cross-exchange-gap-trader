const numeric = value => Number.isFinite(value) ? value : null;
const wall = at => numeric(at?.wallMs) ?? numeric(at);

export function journalModel(files) {
  const sessions = [], signals = [], attempts = [];
  for (const [id, file] of files) {
    const session = { id, venue: 'Bitunix', referenceVenue: 'Binance', symbols: [], tradingSymbols: [],
      lastAt: null, heartbeat: null, ended: false };
    const bySignal = new Map();
    const trackedOrders = new Map();
    let active = null;
    for (const row of file.rows) {
      const at = wall(row.at);
      if (at !== null) session.lastAt = at;
      switch (row.event) {
        case 'startup':
          Object.assign(session, { start: at, mode: row.mode, venue: row.venue ?? session.venue,
            referenceVenue: row.referenceVenue ?? session.referenceVenue, symbols: row.symbols ?? [],
            tradingSymbols: row.tradingSymbols ?? row.symbols ?? [], sizing: row.sizing,
            sides: row.sides ?? (row.side ? [row.side] : []),
            movers: row.movers, nextRotationAt: row.nextRotationAt, nextFastRotationAt: row.nextFastRotationAt,
            moveBps: row.moveThresholdBps, minGapBps: row.minGapBps });
          break;
        case 'universe_rotated':
          Object.assign(session, { symbols: row.symbols, tradingSymbols: row.tradingSymbols,
            movers: row.movers, nextRotationAt: row.nextRotationAt, nextFastRotationAt: row.nextFastRotationAt });
          break;
        case 'scheduled_slot':
          if (row.slot && (!session.schedule || row.slot.start >= session.schedule.start)) session.schedule = row.slot;
          break;
        case 'universe_refresh_failed':
          if (row.nextRotationAt) session.nextRotationAt = row.nextRotationAt;
          if (row.nextFastRotationAt) session.nextFastRotationAt = row.nextFastRotationAt;
          break;
        case 'heartbeat':
          session.heartbeat = { at, booksPerMin: row.bookUpdates * 4, state: row.tradingState,
            ordersSubmitted: row.ordersSubmitted, tradesClosed: row.tradesClosed };
          break;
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
          break;
        case 'signal':
          if (!row.signal?.id) break;
          signals.push({ session: id, venue: session.venue, at: wall(row.signal.at) ?? at,
            symbol: row.signal.symbol, side: row.signal.side, moveBps: numeric(row.signal.moveBps),
            gapBps: numeric(row.quote?.directionalGapBps), spreadBps: numeric(row.quote?.spreadBps),
            reasons: row.eligible ? [] : [row.disposition ?? 'quote_gate'], intent: row.eligible === true });
          bySignal.set(row.signal.id, { ...signals.at(-1), reference: row.quote?.binance?.lastTrade });
          break;
        case 'paper_order':
        case 'order_intent': {
          if (row.phase && row.phase !== 'open') break;
          const signal = bySignal.get(row.signalId);
          const attempt = { ...signal, session: id, venue: session.venue, at, symbol: row.symbol ?? signal?.symbol,
            side: row.side ?? signal?.side, status: row.event === 'paper_order' ? 'simulated order' : 'intent',
            requested: numeric(row.limit ?? row.price), orderId: row.clientOrderId,
            basket: row.basket, binanceDecisionPrice: numeric(signal?.reference) };
          trackedOrders.set(row.signalId + '/' + (row.basket ?? ''), attempt);
          attempts.push(attempt);
          break;
        }
        case 'order_dispatch':
        case 'order_ack':
        case 'order_reconciled':
        case 'order_fill':
        case 'flat_verified':
        case 'paper_entry':
        case 'paper_exit':
        case 'paper_cancel': {
          const attempt = trackedOrders.get(row.signalId + '/' + (row.basket ?? ''));
          if (!attempt) break;
          if (row.event === 'order_dispatch' && row.phase === 'open') {
            attempt.gapBps = numeric(row.quote?.directionalGapBps);
            attempt.touch = numeric(row.quote?.lbank?.executablePrice);
            attempt.binanceDecisionPrice = numeric(row.quote?.binance?.lastTrade);
            attempt.preSendMs = numeric(row.timing?.signalToSubmitMs);
          } else if (row.event === 'order_ack' && row.phase === 'open') {
            attempt.orderId = row.orderId ?? attempt.orderId;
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
              attempt.status = row.event === 'paper_entry' ? 'simulated fill' : 'filled';
              const sign = attempt.side === 'sell' ? -1 : 1;
              if (attempt.binanceDecisionPrice > 0) {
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
            attempt.closeReason = row.exitReason;
            attempt.flatConfirmed = true;
          }
          break;
        }
        case 'ioc_outcome':
        case 'limit_entry_outcome': {
          const quote = row.sentQuote;
          active = { session: id, venue: session.venue, at: wall(row.sentAt) ?? at, symbol: row.symbol, side: row.side ?? 'buy',
            status: row.unresolved ? 'unknown' : row.filledAmount > 0 ? 'filled' : 'unfilled',
            gapBps: numeric(quote?.gapBps), spreadBps: numeric(quote?.spreadBps),
            requested: numeric(quote?.price), touch: numeric(quote?.touch), quantity: numeric(quote?.quantity),
            binanceDecisionPrice: numeric(quote?.reference), preSendMs: numeric(row.signalToSendMs),
            httpMs: numeric(row.ackMs), fillObservedMs: numeric(row.fillObservedMs), orderId: row.orderId,
            signalToAckMs: row.orderId && Number.isFinite(row.signalToSendMs) && Number.isFinite(row.ackMs)
              ? row.signalToSendMs + row.ackMs : null,
            gapAtExecutionBps: numeric(row.executionGapBps) };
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
          }
          break;
        case 'position_confirmed': {
          if (active?.symbol !== row.symbol) break;
          active.positionId = row.positionId;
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
          if (active?.symbol !== row.symbol) break;
          active.closeReason = row.exitReason;
          active.exitDecisionPrice = numeric(row.estimatedExitPrice);
          active.economics = { exitSpreadCostBps: numeric(row.estimatedExitSpreadBps) };
          break;
        case 'close_ack':
          if (!active || active.positionId !== row.positionId) break;
          active.closeHttpMs = numeric(row.ackMs);
          active.closeReason = row.exitReason;
          break;
        case 'close_verified': {
          if (!active || active.positionId !== row.positionId) break;
          active.status = 'closed';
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
  return { sessions: sessions.reverse(), signals: signals.reverse().slice(0, 3000),
    attempts: attempts.reverse().slice(0, 3000) };
}
