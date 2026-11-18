const numeric = value => Number.isFinite(value) ? value : null;
const wall = at => numeric(at?.wallMs) ?? numeric(at);

export function bitunixModel(files) {
  const sessions = [], signals = [], attempts = [];
  for (const [id, file] of files) {
    const session = { id, symbols: [], tradingSymbols: [], lastAt: null, heartbeat: null, ended: false };
    let active = null;
    for (const row of file.rows) {
      const at = wall(row.at);
      if (at !== null) session.lastAt = at;
      switch (row.event) {
        case 'startup':
          Object.assign(session, { start: at, mode: row.mode, symbols: row.symbols ?? [],
            tradingSymbols: row.tradingSymbols ?? row.symbols ?? [], sizing: row.sizing,
            sides: row.sides ?? (row.side ? [row.side] : []),
            movers: row.movers, nextRotationAt: row.nextRotationAt, nextFastRotationAt: row.nextFastRotationAt,
            moveBps: row.moveThresholdBps, minGapBps: row.minGapBps });
          break;
        case 'universe_rotated':
          Object.assign(session, { symbols: row.symbols, tradingSymbols: row.tradingSymbols,
            movers: row.movers, nextRotationAt: row.nextRotationAt, nextFastRotationAt: row.nextFastRotationAt });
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
          signals.push({ session: id, at, symbol: row.symbol, side: row.side,
            moveBps: numeric(row.moveBps), gapBps: numeric(row.gapBps), spreadBps: numeric(row.spreadBps),
            reasons: row.reason ? [row.reason] : [], intent: row.event === 'entry_candidate' });
          break;
        case 'ioc_outcome': {
          const quote = row.sentQuote;
          active = { session: id, at: wall(row.sentAt) ?? at, symbol: row.symbol, side: row.side ?? 'buy',
            status: row.unresolved ? 'unknown' : row.filledAmount > 0 ? 'filled' : 'unfilled',
            gapBps: numeric(quote?.gapBps), spreadBps: numeric(quote?.spreadBps),
            requested: numeric(quote?.price), touch: numeric(quote?.touch), quantity: numeric(quote?.quantity),
            binanceDecisionPrice: numeric(quote?.reference), preSendMs: numeric(row.signalToSendMs),
            httpMs: numeric(row.ackMs), fillObservedMs: numeric(row.fillObservedMs), orderId: row.orderId,
            gapAtExecutionBps: numeric(row.executionGapBps) };
          attempts.push(active);
          break;
        }
        case 'ioc_recovery':
          if (active && active.orderId === row.orderId && !row.unresolved) active.status = row.filledAmount > 0 ? 'filled' : 'unfilled';
          break;
        case 'position_confirmed':
          if (active?.symbol !== row.symbol) break;
          active.positionId = row.positionId;
          active.quantity = numeric(row.quantity);
          active.fillPrice = numeric(row.entryPrice);
          active.fillPriceVerified = active.fillPrice > 0;
          active.captureBps = numeric(row.entryGapAgainstDispatchReferenceBps);
          active.capturePct = active.gapBps > 0 && active.captureBps !== null ? 100 * active.captureBps / active.gapBps : null;
          active.slippageBps = active.fillPriceVerified && active.touch > 0
            ? (active.side === 'sell' ? -1 : 1) * (active.fillPrice / active.touch - 1) * 10000 : null;
          break;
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
          if (active && row.outcome === 'flat') {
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
