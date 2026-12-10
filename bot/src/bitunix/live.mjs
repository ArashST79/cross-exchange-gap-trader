import { setTimeout as delay } from 'node:timers/promises';
import { clock, decideExit, entryMaxSpreadBps, EXIT_LATE_GAP_GATE_MS, EXIT_MIN_HOLD_MS,
  EXIT_LATE_GAP_SHARE, HOLD_SKEW } from '../strategy.mjs';
import { planEntry } from './market.mjs';
import { SCHEDULED_ENTRY } from '../scheduled-entry.mjs';

const positive = x => Number.isFinite(x) && x > 0;
const validId = value => (typeof value === 'string' || Number.isSafeInteger(value)) &&
  /^[1-9][0-9]*$/.test(String(value));
export const savedSizing = { leverage: 10, marginMinShare: 0.70, marginMaxShare: 1 };
export const BITUNIX_STOP_BPS = 150;
export const BITUNIX_GTC_CANCEL_MS = 1000;
export const BITUNIX_ACTION_JITTER_MS = 300;
const GTC = 1;
const feeRate = 0.0006;

export function drawActionDelayMs(centerMs, rng = Math.random) {
  return centerMs - BITUNIX_ACTION_JITTER_MS +
    Math.min(2 * BITUNIX_ACTION_JITTER_MS, Math.floor(rng() * (2 * BITUNIX_ACTION_JITTER_MS + 1)));
}

export function venueStopPrice(side, limit, priceDigits, stopBps = BITUNIX_STOP_BPS) {
  const threshold = stopBps / 10000;
  const long = side === 'buy';
  const factor = long ? (1 + feeRate - threshold) / (1 - feeRate) : (1 - feeRate + threshold) / (1 + feeRate);
  const scale = 10 ** priceDigits;
  const ticks = (long ? Math.ceil : Math.floor)(limit * factor * scale);
  const trigger = ticks / scale;
  return positive(trigger) && (long ? trigger < limit : trigger > limit) ? trigger : null;
}

export function drawOrderValue(balance, leverage = savedSizing.leverage, rng = Math.random) {
  const { marginMinShare, marginMaxShare } = savedSizing;
  const share = marginMinShare + rng() * (marginMaxShare - marginMinShare);
  return +(balance * share).toFixed(2) * leverage;
}

function dataOf(response) {
  if (!(response?.status >= 200 && response.status < 300) || response.body?.code !== 0) {
    throw Error('bitunix_account_request_failed');
  }
  return response.body.data;
}

export async function accountExposure(client) {
  const positions = dataOf(await client.positions());
  const orders = dataOf(await client.orders({ pageSize: 50 }));
  if (!Array.isArray(positions) || !Array.isArray(orders?.records)) {
    throw Error('bitunix_account_response_invalid');
  }
  return { positions, openOrders: orders.records.length, flat: !positions.length && !orders.records.length };
}

export async function readSizingBalance(client) {
  const data = dataOf(await client.assets());
  const balance = Number(data?.available);
  if (data?.coinSymbol !== 'USDT' || !positive(balance)) throw Error('bitunix_available_balance_unverified');
  return balance;
}

export async function readLeverage(client, symbol) {
  const data = dataOf(await client.call('/market/config', { method: 'GET', params: { symbol } }));
  if (data?.symbol !== symbol) throw Error('bitunix_leverage_symbol_mismatch');
  return [data.leverage, data.singleLeverage, data.longLeverage, data.shortLeverage].map(Number);
}

function positionDetails(row) {
  const id = row.positionId ?? row.id;
  const quantity = Number(row.amount ?? row.qty);
  const price = Number(row.openPrice ?? row.avgPrice);
  if (!validId(id) || !positive(quantity)) throw Error('bitunix_position_response_invalid');
  return { id: String(id), symbol: row.symbol, side: Number(row.side), quantity, price, tpSl: row.tpSl };
}

function matchesVenueStop(row, trigger) {
  return Number(row?.stopLossPrice) === trigger && Number(row?.stopLossType) === 2 &&
    [0, 2].includes(Number(row.slOrderType ?? 0)) && !positive(Number(row.slOrderPrice));
}

async function getClosedPosition(client, id, symbol, side) {
  const data = dataOf(await client.call('/position/history', { method: 'GET', params: { page: 1, pageSize: 20 } }));
  return data?.records?.find(item => validId(item.id) && String(item.id) === id &&
    item.symbol === symbol && Number(item.side) === side);
}

async function journalClose(client, position, exitReason, write, wait) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const row = await getClosedPosition(client, position.id, position.symbol, position.side);
      if (row && positive(Number(row.closePrice)) &&
          Math.abs(Number(row.closeAmount) - position.quantity) <= position.quantity * 1e-8) {
        const readNumber = value => value == null || value === '' || !Number.isFinite(Number(value)) ? null : Number(value);
        write({ event: 'close_verified', symbol: position.symbol, positionId: position.id, exitReason,
          closePrice: Number(row.closePrice), roundTripFeesUsdt: readNumber(row.positionFee),
          netUsdt: readNumber(row.profitReal), fundingUsdt: readNumber(row.fundingAmount) });
        return exitReason === 'venue_stop_unverified' ? 'flat_unprotected' : 'flat';
      }
    } catch {
      // The account is already flat. Delay only the history retry.
    }
    if (attempt < 2) await wait(350);
  }
  write({ event: 'close_verified', symbol: position.symbol, positionId: position.id, exitReason, closePrice: null });
  return exitReason === 'venue_stop_unverified' ? 'flat_unprotected' : 'flat';
}

function bookVwap(levels, quantity) {
  let remaining = quantity;
  let sum = 0;
  for (const [price, available] of levels ?? []) {
    const amount = Math.min(remaining, available);
    sum += price * amount;
    remaining -= amount;
    if (remaining <= quantity * 1e-12) return sum / quantity;
  }
  return null;
}

export function planLiveEntry({ signal, snapshot, rule, quantity, notionalUsdt, minGapBps }) {
  if (snapshot.spreadBps > entryMaxSpreadBps(signal.moveBps)) return { reason: 'spread_above_cap' };
  const sizePrice = signal.side === 'sell' ? snapshot.lbank?.executablePrice : undefined;
  const plan = planEntry({ signal, snapshot, rule, baseQuantity: quantity, notionalUsdt, sizePrice, minGapBps });
  if (!plan.reason && notionalUsdt !== undefined && plan.quantity * (sizePrice ?? plan.price) > notionalUsdt) {
    return { reason: 'notional_above_limit' };
  }
  if (!plan.reason && plan.visibleQuantity + plan.quantity * 1e-12 < plan.quantity) return { reason: 'insufficient_visible_depth' };
  return plan;
}

export function planScheduledEntry({ side, snapshot, rule, notionalUsdt, entryKind }) {
  if (!snapshot.lbankUsable || !positive(notionalUsdt)) return { reason: 'scheduled_quote_or_balance_unusable' };
  const buy = side === 'buy', touch = snapshot.lbank.executablePrice;
  const scale = 10 ** rule.priceDigits, qtyScale = 10 ** rule.qtyDigits;
  const offset = SCHEDULED_ENTRY.limitOffsetBps / 10000;
  const touchTicks = Math.round(touch * scale);
  if (!Number.isSafeInteger(touchTicks)) return { reason: 'scheduled_limit_price_invalid' };
  const offsetTicks = Math.floor(touchTicks * SCHEDULED_ENTRY.limitOffsetBps / 10000);
  const price = (touchTicks + (buy ? offsetTicks : -offsetTicks)) / scale;
  if (!positive(price) || (buy ? price < touch : price > touch)) return { reason: 'scheduled_limit_price_invalid' };
  const sizePrice = Math.max(snapshot.lbank.ask * (1 + offset), price);
  const quantity = Math.floor(Math.min(notionalUsdt / sizePrice, rule.maxQuantity) * qtyScale) / qtyScale;
  if (!positive(quantity) || quantity < rule.minQuantity) return { reason: 'scheduled_size_under_minimum' };
  const levels = snapshot.lbank.levels?.[buy ? 'asks' : 'bids'] ?? [];
  const available = levels.filter(([p]) => buy ? p <= price : p >= price).reduce((sum, [, q]) => sum + q, 0);
  if (entryKind === 'ioc' && available + quantity * 1e-12 < quantity) return { reason: 'scheduled_depth_insufficient' };
  return { touch, price, quantity, reference: null, visibleQuantity: available };
}

async function recoverEntry({ client, symbol, venueSide, sentAt, sentQuote, entryKind, acknowledgement, write, now, wait }) {
  let identifiedId;
  let cancelAttempts = 0;
  let nextCancelAt = -Infinity;
  let lastNotice = -Infinity;
  const matchesOrder = row => row.symbol === symbol && validId(row.orderId) &&
    Number(row.side) === venueSide && row.reductionOnly === false &&
    (entryKind === 'market' ? Number(row.type) === 2 :
      Number(row.effectType) === (entryKind === 'ioc' ? 3 : GTC) && Number(row.price) === sentQuote.price) &&
    Number(row.amount) === sentQuote.quantity &&
    Date.parse(row.ctime) >= Math.floor(sentAt.wallMs / 1000) * 1000;
  for (;;) {
    const ack = acknowledgement();
    if (ack?.notSent) return ack;
    const acknowledgedId = ack?.accepted && validId(ack.orderId) ? String(ack.orderId) : null;
    try {
      let pending;
      if (entryKind !== 'gtc' || !acknowledgedId || cancelAttempts) {
        pending = dataOf(await client.orders({ pageSize: 50 })).records;
        if (!Array.isArray(pending)) throw Error('bitunix_pending_response_invalid');
        if (entryKind === 'gtc' && !acknowledgedId && !identifiedId && pending.length === 1 &&
            matchesOrder(pending[0]) && matchesVenueStop(pending[0].tpSl ?? pending[0], sentQuote.venueStopPrice)) {
          identifiedId = String(pending[0].orderId);
          write({ event: 'gtc_pending_recovered', symbol, orderId: identifiedId });
        }
      }
      const knownId = acknowledgedId ?? identifiedId;
      const pendingConfirmed = pending?.some(row => row.symbol === symbol && String(row.orderId) === knownId);
      const sendAtDeadline = entryKind === 'gtc' && acknowledgedId && !cancelAttempts;
      if (knownId && now().monoMs >= nextCancelAt && (pendingConfirmed || sendAtDeadline)) {
        cancelAttempts++;
        const attempt = cancelAttempts;
        nextCancelAt = now().monoMs + 1500;
        try {
          const response = await client.cancel(knownId, symbol, { retryRateLimit: false, onDispatch() {
            write({ event: 'gtc_cancel_dispatch', symbol, orderId: knownId, attempt,
              cancelDelayMs: sentQuote.cancelDelayMs, dispatchToCancelMs: now().monoMs - sentAt.monoMs });
          } });
          write({ event: 'gtc_cancel_ack', symbol, orderId: knownId, attempt,
            http: response?.status, code: response?.body?.code });
        } catch (error) {
          write({ event: 'gtc_cancel_error', symbol, orderId: knownId, attempt, error: error.message });
        }
      }

      const history = dataOf(await client.call('/order/history', {
        method: 'GET', params: { page: 1, pageSize: 50, side: 0 },
      })).records;
      const candidates = history.filter(row => knownId
        ? row.symbol === symbol && validId(row.orderId) && String(row.orderId) === knownId : matchesOrder(row));
      const row = candidates.length === 1 ? candidates[0] : null;
      const status = String(row?.orderStatus ?? row?.status ?? '').toUpperCase();
      let executed = row?.dealAmount != null && String(row.dealAmount).trim() !== '' ? Number(row.dealAmount) : NaN;
      if (Number.isNaN(executed) && status === 'FILLED' && Number(row.amount) === sentQuote.quantity) {
        executed = sentQuote.quantity;
      }
      const quantityValid = Number.isFinite(executed) && executed >= 0 && executed <= sentQuote.quantity &&
        (status !== 'FILLED' || executed === sentQuote.quantity) &&
        (!status.startsWith('PART') || executed > 0);
      if (row && client.isTerminal(status) && quantityValid) {
        const exposure = await accountExposure(client);
        const orderId = String(row.orderId);
        if (executed === 0 && knownId && exposure.flat) {
          return { ...ack, orderId, status, settled: true, unresolved: false, noFill: true, filledAmount: 0 };
        }
        if (executed > 0 && exposure.flat && validId(row.positionId)) {
          const closed = await getClosedPosition(client, String(row.positionId), symbol, venueSide);
          if (closed && Number(closed.closeAmount) === executed) {
            return { ...ack, orderId, status, settled: true, unresolved: false, filledAmount: executed,
              position: positionDetails(closed), positionAlreadyClosed: true };
          }
        }
        if (executed > 0 && exposure.positions.length === 1 && !exposure.openOrders) {
          const position = positionDetails(exposure.positions[0]);
          const exactPosition = validId(row.positionId) && String(row.positionId) === position.id;
          if (position.symbol === symbol && position.side === venueSide &&
              (exactPosition ? position.quantity <= executed : knownId && !validId(row.positionId) && position.quantity === executed)) {
            return { ...ack, orderId, status, settled: true, unresolved: false, filledAmount: executed, position,
              closeResidual: position.quantity < executed };
          }
        }
      }
    } catch (error) {
      if (now().monoMs - lastNotice >= 5000) {
        write({ event: 'limit_entry_recovery_failed', symbol, orderId: acknowledgedId ?? identifiedId, error: error.message });
      }
    }
    if (now().monoMs - lastNotice >= 5000) {
      lastNotice = now().monoMs;
      write({ event: 'limit_entry_recovery_pending', symbol, orderId: acknowledgedId ?? identifiedId });
    }
    await wait(500);
  }
}

export async function tradeOnce({
  client, market, signal, rule, plan, quantity, notionalUsdt, minGapBps, write, stopping,
  scheduled, now = clock, wait = delay, rng = Math.random, entryDeadlineMs,
}) {
  const { symbol, side } = signal;
  if (side !== 'buy' && side !== 'sell') throw Error('invalid_live_side');
  const long = side === 'buy';
  const venueSide = long ? 2 : 1;
  const sign = long ? 1 : -1;
  const entryKind = scheduled?.entryKind ?? 'gtc';
  const stopBps = scheduled ? SCHEDULED_ENTRY.stopBps : BITUNIX_STOP_BPS;
  let result;
  let sentAt;
  let sentQuote;
  let recheck;
  let timer;
  let ack;
  const observation = new AbortController();
  let deadlineReached;
  const deadline = new Promise(resolve => { deadlineReached = resolve; });
  try {
    const send = entryKind === 'market' ? client.submitMarketEntry : client.submitLimitEntry;
    const submit = send.call(client, {
      symbol, side: venueSide, effectType: entryKind === 'ioc' ? 3 : GTC, price: plan.price.toFixed(rule.priceDigits),
      amount: plan.quantity.toFixed(rule.qtyDigits), referencePrice: plan.reference, ackOnly: true,
      beforeSend() {
        const at = now();
        const snapshot = market.snapshot(symbol, side, at.wallMs);
        const fresh = scheduled
          ? planScheduledEntry({ side, snapshot, rule, notionalUsdt, entryKind })
          : planLiveEntry({ signal, snapshot, rule, quantity, notionalUsdt, minGapBps });
        const stopPrice = fresh.reason ? null : venueStopPrice(side, entryKind === 'market' ? fresh.touch : fresh.price, rule.priceDigits, stopBps);
        const stopHasRoom = positive(stopPrice) &&
          (long ? stopPrice < snapshot.lbank?.bid : stopPrice > snapshot.lbank?.ask);
        const reason = stopping() ? 'operator_stop' : scheduled && at.wallMs >= scheduled.end ? 'scheduled_window_expired' :
          fresh.reason ?? (stopHasRoom ? null : 'venue_stop_already_crossed');
        if (reason) {
          recheck = { reason, gapBps: snapshot.directionalGapBps, spreadBps: snapshot.spreadBps,
            bitunixBookAgeMs: snapshot.lbank?.ageMs ?? null, signalToRecheckMs: at.monoMs - signal.at.monoMs };
          return false;
        }
        sentAt = at;
        const cancelDelayMs = entryDeadlineMs ?? (scheduled ? 1000 : drawActionDelayMs(BITUNIX_GTC_CANCEL_MS, rng));
        sentQuote = { ...fresh, gapBps: scheduled ? null : snapshot.directionalGapBps, spreadBps: snapshot.spreadBps,
          venueStopPrice: stopPrice, cancelDelayMs };
        timer = setTimeout(() => deadlineReached({ ...ack, unresolved: true, deadlineReached: true }), cancelDelayMs);
        return { price: fresh.price.toFixed(rule.priceDigits), referencePrice: fresh.reference,
          amount: fresh.quantity.toFixed(rule.qtyDigits), stopLossPrice: stopPrice.toFixed(rule.priceDigits),
          fetchDeadlineMs: Math.min(Date.now() + cancelDelayMs, scheduled?.end ?? Infinity) };
      },
    }).then(async response => {
      ack = response;
      if (!sentAt || response.notSent || response.settled) return response;
      if (observation.signal.aborted || !response.accepted || !validId(response.orderId)) return deadline;
      try {
        const filled = await client.observeLimitEntry({ orderId: response.orderId, amount: sentQuote.quantity, side: venueSide,
          price: sentQuote.price, referencePrice: sentQuote.reference, dispatchMs: sentAt.wallMs,
          fillTimeoutMs: Math.max(1, sentQuote.cancelDelayMs - (now().monoMs - sentAt.monoMs) - 120), signal: observation.signal });
        if (filled.settled) return { ...response, ...filled };
      } catch (error) {
        ack = { ...response, error: error.message };
      }
      return deadline;
    }, error => {
      ack = { unresolved: true, uncertain: true, error: error.message };
      return sentAt ? deadline : ack;
    });
    result = await Promise.race([submit, deadline]);
  } catch (error) {
    result = { unresolved: true, uncertain: true, error: error.message };
  } finally {
    clearTimeout(timer);
    observation.abort();
  }
  if (result.notSent) {
    write({ event: 'entry_skipped_at_dispatch', symbol,
      reason: result.deadlineExpired ? 'browser_dispatch_deadline' :
        result.transportError ? 'browser_error_before_dispatch' : recheck?.reason ?? 'dispatch_recheck',
      recheck, pacingMs: result.pacingMs, error: result.transportError });
    return 'skip';
  }
  write({ event: 'limit_entry_outcome', timeInForce: entryKind.toUpperCase(), strategy: scheduled ? 'scheduled' : 'gap',
    symbol, side, sentAt, sentQuote, status: result.status, orderId: result.orderId,
    ackMs: result.ackMs, pacingMs: result.pacingMs, browserHttpMs: result.apiMs,
    browserFetchStartedAtMs: result.browserFetchStartedAtMs,
    signalToBrowserFetchMs: Number.isFinite(result.browserFetchStartedAtMs)
      ? result.browserFetchStartedAtMs - signal.at.wallMs : null,
    fillObservedMs: result.fillVisibleMs, fillDetailsComplete: result.fillDetailsComplete,
    signalToSendMs: sentAt ? sentAt.monoMs - signal.at.monoMs : null,
    binanceEventToSendMs: sentAt && sentQuote ? sentAt.wallMs - signal.eventMs : null,
    executionTimestampMs: null, executionGapBps: null,
    filledAmount: result.filledAmount, unresolved: result.unresolved, entryDeadlineReached: result.deadlineReached,
    httpStatus: result.httpStatus, venueCode: result.code, error: result.error ?? result.transportError, fills: result.fills });
  if (result.deadlineReached) {
    result = await recoverEntry({ client, symbol, venueSide, sentAt, sentQuote, entryKind, acknowledgement: () => ack, write, now, wait });
    write({ event: 'limit_entry_recovery', symbol, orderId: result.orderId, status: result.notSent ? 'NOT_SENT' : result.status,
      filledAmount: result.filledAmount, unresolved: false });
    if (result.notSent) return 'skip';
  }
  if (result.noFill === true && result.settled === true) return 'no_fill';
  const confirmedQuantity = result.settled && positive(result.filledAmount) ? result.filledAmount : null;
  if (!confirmedQuantity) {
    write({ event: 'exposure_unresolved', symbol, reason: 'entry_outcome_unknown', orderId: result.orderId });
    return 'unresolved';
  }

  const firstFillMs = sentAt && result.fillVisibleMs != null
    ? sentAt.monoMs + result.fillVisibleMs : now().monoMs;
  const maxHoldMs = scheduled?.holdMs ?? Math.round(300000 + 900000 * Math.pow(rng(), HOLD_SKEW));
  const gapGateMs = scheduled ? Infinity : rng() < EXIT_LATE_GAP_SHARE ? EXIT_LATE_GAP_GATE_MS : EXIT_MIN_HOLD_MS;
  let position = result.position;
  let positionAlreadyClosed = result.positionAlreadyClosed;
  for (let attempt = 0; attempt < 8 && !position; attempt++) {
    try {
      const exposure = await accountExposure(client);
      const row = exposure.positions.length === 1 && !exposure.openOrders
        ? positionDetails(exposure.positions[0]) : null;
      if (row?.symbol === symbol && row.side === venueSide &&
          (!validId(result.positionId) || row.id === String(result.positionId)) &&
          Math.abs(row.quantity - confirmedQuantity) <= confirmedQuantity * 1e-8) position = row;
      if (attempt === 7 && exposure.flat && validId(result.positionId)) {
        const closed = await getClosedPosition(client, String(result.positionId), symbol, venueSide);
        if (closed && Number(closed.closeAmount) === confirmedQuantity) {
          position = positionDetails(closed);
          positionAlreadyClosed = true;
        }
      }
    } catch (error) {
      write({ event: 'account_recheck_failed', symbol, error: error.message });
    }
    if (!position) await wait(350);
  }
  if (!position) {
    write({ event: 'exposure_unresolved', symbol, reason: 'confirmed_fill_position_unverified', orderId: result.orderId });
    return 'unresolved';
  }
  const observed = now();
  const observedQuote = market.snapshot(symbol, side, observed.wallMs);
  const fillGap = observedQuote.binance?.lastTrade && positive(position.price)
    ? sign * (observedQuote.binance.lastTrade / position.price - 1) * 10000 : null;
  const receivedGap = sentQuote?.reference && positive(position.price)
    ? sign * (sentQuote.reference / position.price - 1) * 10000 : null;
  write({ event: 'position_confirmed', symbol, side, positionId: position.id, quantity: position.quantity,
    entryPrice: positive(position.price) ? position.price : null, gapAtDispatchBps: sentQuote?.gapBps ?? null,
    entryGapAgainstDispatchReferenceBps: receivedGap, fillGapAtPositionObservationBps: fillGap,
    binancePriceAtPositionObservation: observedQuote.binance?.lastTrade ?? null, maxHoldMs, stopBps });

  if (positionAlreadyClosed) return journalClose(client, position, 'venue_position_closed', write, wait);

  const trigger = sentQuote.venueStopPrice;
  let stopVerified = matchesVenueStop(position.tpSl, trigger);
  const entryFees = position.price * position.quantity * feeRate;
  let exitReason = stopVerified ? 'price_unavailable' : 'venue_stop_unverified';
  if (positive(position.price)) {
    const verifyBy = observed.monoMs + 1500;
    let verifiedLogged = false;
    let readingStop = false;
    let nextStopRead = observed.monoMs;
    let positionMissing = false;
    let readingPosition = false;
    let nextPositionRead = observed.monoMs + 5000;
    for (;;) {
      const at = now();
      if (stopVerified && !verifiedLogged) {
        verifiedLogged = true;
        write({ event: 'venue_stop_verified', symbol, positionId: position.id, triggerPrice: trigger, stopBps });
      }
      const snapshot = market.snapshot(symbol, side, at.wallMs);
      const elapsedMs = at.monoMs - firstFillMs;
      const exitPrice = snapshot.lbankUsable
        ? bookVwap(snapshot.lbank.levels?.[long ? 'bids' : 'asks'], position.quantity) : null;
      const decision = decideExit({ side, entryPrice: position.price, quantity: position.quantity,
        entryFees, feeRate, exitPrice, lbankBid: snapshot.lbankUsable ? snapshot.lbank.bid : null,
        lbankAsk: snapshot.lbankUsable ? snapshot.lbank.ask : null,
        binanceBid: snapshot.binanceBook?.usable ? snapshot.binanceBook.bid : null,
        binanceAsk: snapshot.binanceBook?.usable ? snapshot.binanceBook.ask : null,
        elapsedMs, maxHoldMs, gapGateMs, stopBps });
      const reason = positionMissing ? 'venue_position_closed' : stopping() ? 'operator_stop' :
        result.closeResidual ? 'entry_residual_after_venue_close' :
        !stopVerified && at.monoMs >= verifyBy ? 'venue_stop_unverified' :
        elapsedMs >= maxHoldMs ? 'maximum_hold' : decision?.watchBps == null ? decision?.reason : null;
      if (reason) {
        exitReason = reason;
        const midpoint = snapshot.lbankUsable ? (snapshot.lbank.bid + snapshot.lbank.ask) / 2 : null;
        const estimatedExitSpreadBps = midpoint && exitPrice ? sign * (midpoint - exitPrice) / position.price * 10000 : null;
        write({ event: 'exit_decision', symbol, elapsedMs, exitReason, estimatedExitPrice: exitPrice,
          estimatedExitSpreadBps, stopBps, ...decision, reason: exitReason });
        break;
      }
      if (!stopVerified && !readingStop && at.monoMs >= nextStopRead) {
        readingStop = true;
        nextStopRead = at.monoMs + 350;
        void client.pendingStops(symbol).then(response => {
          const records = dataOf(response)?.records;
          stopVerified = Array.isArray(records) && records.some(row =>
            row.symbol === symbol && validId(row.positionId) && String(row.positionId) === position.id &&
            (row.type === 'POSITION_TPSL' || Number(row.slQty) === position.quantity) && matchesVenueStop(row, trigger));
        }).catch(() => {}).finally(() => { readingStop = false; });
      }
      if (!readingPosition && at.monoMs >= nextPositionRead) {
        readingPosition = true;
        nextPositionRead = at.monoMs + 5000;
        void client.positions(symbol).then(async response => {
          const rows = dataOf(response);
          if (Array.isArray(rows) && !rows.some(row => String(row.positionId ?? row.id) === position.id)) {
            positionMissing = (await accountExposure(client)).flat;
          }
        }).catch(() => {}).finally(() => { readingPosition = false; });
      }
      await wait(150);
    }
  }

  // A second close targets only the same position, after a fresh read shows it still open.
  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      const exposure = await accountExposure(client);
      if (exposure.flat) return journalClose(client, position, exitReason, write, wait);
      const stillOpen = exposure.positions.length === 1 ? positionDetails(exposure.positions[0]) : null;
      if (stillOpen?.id !== position.id || stillOpen.symbol !== symbol || stillOpen.side !== venueSide) break;
      const sent = now();
      const response = await client.closePositionMarket(symbol, position.id);
      write({ event: 'close_ack', symbol, positionId: position.id, attempt, exitReason,
        ackMs: now().monoMs - sent.monoMs, code: response.body?.code });
    } catch (error) {
      write({ event: 'close_or_verify_failed', symbol, attempt, error: error.message });
    }
    await wait(350 * attempt);
  }
  try {
    if ((await accountExposure(client)).flat) return journalClose(client, position, exitReason, write, wait);
  } catch (error) {
    write({ event: 'account_recheck_failed', symbol, error: error.message });
  }
  write({ event: 'exposure_unresolved', symbol, positionId: position.id, reason: 'close_unverified' });
  return 'unresolved';
}
