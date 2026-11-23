const stamp = value => Number.isFinite(value?.wallMs) ? value.wallMs : value;

export function timelineEvent(attempt, row) {
  const venue = attempt.venue;
  const quote = row.quote ?? row.sentQuote;
  const signal = row.signal;
  const at = stamp(row.at);
  const add = (time, label, precision) => {
    if (!Number.isFinite(time)) return;
    (attempt.timeline ??= []).push({ at: time, label, precision });
  };
  const amount = (quantity, price) =>
    [Number.isFinite(quantity) && 'quantity ' + quantity, Number.isFinite(price) && 'price ' + price]
      .filter(Boolean).join(' · ');
  const elapsed = ms => Number.isFinite(ms) ? ' (' + Math.round(ms) + ' ms after dispatch)' : '';
  const phase = row.phase?.startsWith('close') ? 'Exit' : 'Entry';
  switch (row.event) {
    case 'signal': {
      const trade = quote?.binance;
      const book = quote?.lbank;
      const side = signal?.side === 'sell' ? 'bid' : 'ask';
      if (Number.isFinite(book?.executablePrice)) {
        add(book.exchangeMs, venue + ' published the ' + book.executablePrice + ' ' + side + ' used for the signal.');
      }
      if (Number.isFinite(trade?.lastTrade)) {
        add(trade.exchangeMs, 'Binance trade at ' + trade.lastTrade + '.');
      }
      const gap = Number.isFinite(quote?.directionalGapBps) ? ' Gap ' + quote.directionalGapBps.toFixed(2) + ' bps.' : '';
      const rule = signal?.triggerMode === 'confirmed_binance_jump'
        ? ' Binance move ' + Math.abs(signal.moveBps).toFixed(2) + ' bps held for ' +
          signal.confirmationCount + ' trades across ' + signal.confirmationSpanMs + ' ms.'
        : signal?.triggerMode==='lbank_cycle' ? ' Trigger ≥80 bps from previous LBank update to decision; measured '+signal.windowMs.toFixed(1)+' ms, move '+Math.abs(signal.moveBps).toFixed(2)+' bps.' : signal?.windowMs != null
        ? ' Trigger ' + signal.thresholdBps + ' bps / ' + signal.windowMs + ' ms. Actual move ' +
          Math.abs(signal.moveBps).toFixed(2) + ' bps.' : '';
      add(stamp(signal?.at) ?? at, 'Bot detected the ' + (signal?.side ?? 'entry') + ' signal.' +
        rule + (signal?.source === 'binance_jump' ? '' : gap));
      break;
    }
    case 'entry_candidate':
      add(at, 'Bot recorded an entry candidate' +
        (Number.isFinite(row.gapBps) ? ' with a ' + row.gapBps.toFixed(2) + ' bps gap.' : '.'));
      break;
    case 'random_entry_planned':
      add(at, 'Scheduled ' + (row.side ?? 'entry') + ' selected · ' +
        (row.orderKind?.toUpperCase() ?? 'order type unavailable') +
        (Number.isFinite(row.marginUsdt) ? ' · ' + row.marginUsdt + ' USDT margin' : '') + '.');
      break;
    case 'entry_cancel_ack_pending':
      add(at,'Cancel request accepted; next eligible cycle may be attempted while final reconciliation runs.');
      break;
    case 'order_dispatch':
      add(stamp(row.dispatch) ?? at, phase + ' order dispatched.' + (row.cycleTiming ? ' Cycle wait '+Math.round(row.cycleTiming.waitMs)+' ms; sent '+Math.round(row.cycleTiming.predictedUpdateAt-stamp(row.dispatch))+' ms before predicted public update (estimate).' : ''));
      break;
    case 'order_send_attempt':
      add(at, 'Order submission recorded · ' + (row.side ?? 'side unknown') + ' · ' + amount(row.quantity, row.price) + '.');
      break;
    case 'order_ack': {
      const accepted = row.status === 'accepted';
      add(stamp(row.ackAt) ?? at, accepted
        ? venue + ' acknowledged the ' + phase.toLowerCase() + ' order' + elapsed(row.timing?.submitToAckMs) + '.'
        : phase + ' order response · ' + (row.status ?? 'unknown') + '.');
      break;
    }
    case 'order_send_returned':
      if (!row.ok && row.code != null && Number(row.code) !== 200) add(at, venue + ' rejected the request with code ' + row.code + '.');
      break;
    case 'ioc_outcome': {
      const sent = stamp(row.sentAt);
      add(sent, 'Entry order dispatched · ' + (row.side ?? 'side unknown') + ' · ' + amount(quote?.quantity, quote?.price) + '.');
      add(row.browserFetchStartedAtMs, 'Chrome started the request.');
      if (Number.isFinite(sent) && Number.isFinite(row.ackMs)) {
        add(sent + row.ackMs, venue + (row.orderId ? ' acknowledged the order' : ' returned an order response') + elapsed(row.ackMs) + '.', 'estimated');
      }
      break;
    }
    case 'order_cancel_request':
      add(at, 'Bot sent a cancellation request.');
      break;
    case 'order_cancel_ack':
      add(at, row.accepted === true ? venue + ' acknowledged the cancellation.' : 'Cancellation response received.');
      break;
    case 'order_fill': {
      const report = phase + ' fill · ' + amount(row.quantity, row.price) + '.';
      if (Number.isFinite(row.executionHostMs)) add(row.executionHostMs, report, 'estimated');
      else if (Number.isFinite(row.exchangeExecutionMs)) {
        add(row.exchangeExecutionMs, venue + ' trade history reported a ' + phase.toLowerCase() + ' fill · ' +
          amount(row.quantity, row.price) + '.', 'venue second');
      }
      add(stamp(row.observed) ?? at, 'Bot confirmed the ' + phase.toLowerCase() + ' fill.');
      break;
    }
    case 'position_confirmed':
      add(at, 'Open position confirmed · ' + amount(row.quantity, row.entryPrice) + '.');
      break;
    case 'exit_plan':
      add(stamp(row.entryFillAt) ?? at, 'Bot began managing the open position.');
      break;
    case 'exit_decision':
      add(at, 'Exit triggered · ' + (row.exitReason ?? row.reason ?? 'reason unavailable').replaceAll('_', ' ') + '.');
      break;
    case 'exit_dispatch':
      add(at, 'Exit dispatched · ' + amount(row.quantity, row.price) + '.');
      break;
    case 'close_ack':
      add(at, venue + ' close request returned.');
      break;
    case 'flat_verified':
    case 'flat_verified_recovery':
      if (row.event === 'flat_verified' || row.hadExposure === true) {
        add(at, row.exitReason === 'manual_close' ? 'Position manually closed and account confirmed flat.'
          : 'Position closed and account confirmed flat.');
      }
      break;
    case 'close_verified':
      add(at, 'Position closed and account confirmed flat' +
        (Number.isFinite(row.closePrice) ? ' at ' + row.closePrice : '') + '.');
      break;
    case 'order_unfilled_confirmed':
      add(at, 'The order went unfilled. The bot verified the account was flat.');
      break;
    case 'order_abandoned':
      add(at, 'The order was skipped before submission.');
      break;
  }
}
