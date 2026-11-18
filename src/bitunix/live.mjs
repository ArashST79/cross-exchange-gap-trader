import { setTimeout as delay } from 'node:timers/promises';
import { clock, decideExit, entryMaxSpreadBps, EXIT_LATE_GAP_GATE_MS, EXIT_MIN_HOLD_MS,
  EXIT_LATE_GAP_SHARE, HOLD_SKEW } from '../strategy.mjs';
import { planEntry } from './market.mjs';

const positive = x => Number.isFinite(x) && x > 0;
const validId = value => (typeof value === 'string' || Number.isSafeInteger(value)) &&
  /^[1-9][0-9]*$/.test(String(value));
export const savedSizing = { leverage: 10, marginMinShare: 0.70, marginMaxShare: 1 };
export const BITUNIX_STOP_BPS = 150;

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
  return { id: String(id), symbol: row.symbol, side: Number(row.side), quantity, price };
}

async function journalClose(client, position, exitReason, write, wait) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const data = dataOf(await client.call('/position/history', {
        method: 'GET', params: { page: 1, pageSize: 20 },
      }));
      const row = data?.records?.find(item => validId(item.id) && String(item.id) === position.id &&
        item.symbol === position.symbol && Number(item.side) === position.side);
      if (row && positive(Number(row.closePrice)) &&
          Math.abs(Number(row.closeAmount) - position.quantity) <= position.quantity * 1e-8) {
        const readNumber = value => value == null || value === '' || !Number.isFinite(Number(value)) ? null : Number(value);
        write({ event: 'close_verified', symbol: position.symbol, positionId: position.id, exitReason,
          closePrice: Number(row.closePrice), roundTripFeesUsdt: readNumber(row.positionFee),
          netUsdt: readNumber(row.profitReal), fundingUsdt: readNumber(row.fundingAmount) });
        return 'flat';
      }
    } catch {
      // The account is already flat. Delay only the history retry.
    }
    if (attempt < 2) await wait(350);
  }
  write({ event: 'close_verified', symbol: position.symbol, positionId: position.id, exitReason, closePrice: null });
  return 'flat';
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

export async function tradeOnce({
  client, market, signal, rule, plan, quantity, notionalUsdt, minGapBps, write, stopping,
  now = clock, wait = delay, rng = Math.random,
}) {
  const { symbol, side } = signal;
  if (side !== 'buy' && side !== 'sell') throw Error('invalid_live_side');
  const long = side === 'buy';
  const venueSide = long ? 2 : 1;
  const sign = long ? 1 : -1;
  let result;
  let sentAt;
  let sentQuote;
  let recheck;
  try {
    result = await client.submitIoc({
      symbol, side: venueSide, price: plan.price.toFixed(rule.priceDigits),
      amount: plan.quantity.toFixed(rule.qtyDigits), referencePrice: plan.reference,
      beforeSend() {
        const at = now();
        const snapshot = market.snapshot(symbol, side, at.wallMs);
        const fresh = planLiveEntry({ signal, snapshot, rule, quantity, notionalUsdt, minGapBps });
        const reason = stopping() ? 'operator_stop' : fresh.reason;
        if (reason) {
          recheck = { reason, gapBps: snapshot.directionalGapBps, spreadBps: snapshot.spreadBps,
            bitunixBookAgeMs: snapshot.lbank?.ageMs ?? null, signalToRecheckMs: at.monoMs - signal.at.monoMs };
          return false;
        }
        sentAt = at;
        sentQuote = { ...fresh, gapBps: snapshot.directionalGapBps, spreadBps: snapshot.spreadBps };
        return { price: fresh.price.toFixed(rule.priceDigits), referencePrice: fresh.reference,
          amount: fresh.quantity.toFixed(rule.qtyDigits) };
      },
    });
  } catch (error) {
    result = { unresolved: true, uncertain: true, error: error.message };
  }
  if (result.notSent) {
    write({ event: 'entry_skipped_at_dispatch', symbol,
      reason: result.transportError ? 'browser_error_before_dispatch' : recheck?.reason ?? 'dispatch_recheck',
      recheck, pacingMs: result.pacingMs, error: result.transportError });
    return 'skip';
  }
  write({ event: 'ioc_outcome', symbol, side, sentAt, sentQuote, status: result.status, orderId: result.orderId,
    ackMs: result.ackMs, pacingMs: result.pacingMs, browserHttpMs: result.apiMs,
    browserFetchStartedAtMs: result.browserFetchStartedAtMs,
    signalToBrowserFetchMs: Number.isFinite(result.browserFetchStartedAtMs)
      ? result.browserFetchStartedAtMs - signal.at.wallMs : null,
    fillObservedMs: result.fillVisibleMs, fillDetailsComplete: result.fillDetailsComplete,
    signalToSendMs: sentAt ? sentAt.monoMs - signal.at.monoMs : null,
    binanceEventToSendMs: sentAt && sentQuote ? sentAt.wallMs - signal.eventMs : null,
    executionTimestampMs: null, executionGapBps: null,
    filledAmount: result.filledAmount, unresolved: result.unresolved, error: result.error ?? result.transportError, fills: result.fills });
  if (result.unresolved && result.accepted && validId(result.orderId)) {
    const original = result;
    try {
      const recovered = await client.observeIoc({ orderId: original.orderId, amount: sentQuote?.quantity ?? plan.quantity, side: venueSide,
        price: sentQuote?.price ?? plan.price, referencePrice: sentQuote?.reference ?? plan.reference,
        dispatchMs: sentAt?.wallMs, fillTimeoutMs: 8000 });
      result = { ...original, ...recovered, fillVisibleMs: original.fillVisibleMs ?? recovered.fillVisibleMs };
      write({ event: 'ioc_recovery', symbol, orderId: result.orderId, status: result.status,
        filledAmount: result.filledAmount, unresolved: result.unresolved, fills: result.fills });
    } catch (error) {
      write({ event: 'ioc_recovery_failed', symbol, orderId: original.orderId, error: error.message });
    }
  }
  if (result.noFill === true && result.settled === true) return 'no_fill';
  const confirmedQuantity = result.settled && positive(result.filledAmount) ? result.filledAmount : null;
  if (!confirmedQuantity) {
    write({ event: 'exposure_unresolved', symbol, reason: 'entry_outcome_unknown', orderId: result.orderId });
    return 'unresolved';
  }

  const firstFillMs = sentAt && result.fillVisibleMs != null
    ? sentAt.monoMs + result.fillVisibleMs : now().monoMs;
  const maxHoldMs = Math.round(300000 + 900000 * Math.pow(rng(), HOLD_SKEW));
  const gapGateMs = rng() < EXIT_LATE_GAP_SHARE ? EXIT_LATE_GAP_GATE_MS : EXIT_MIN_HOLD_MS;
  let position;
  for (let attempt = 0; attempt < 8 && !position; attempt++) {
    try {
      const exposure = await accountExposure(client);
      const row = exposure.positions.length === 1 && !exposure.openOrders
        ? positionDetails(exposure.positions[0]) : null;
      if (row?.symbol === symbol && row.side === venueSide &&
          Math.abs(row.quantity - confirmedQuantity) <= confirmedQuantity * 1e-8) position = row;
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
    binancePriceAtPositionObservation: observedQuote.binance?.lastTrade ?? null });

  const feeRate = 0.0006;
  const entryFees = position.price * position.quantity * feeRate;
  let exitReason = 'price_unavailable';
  if (positive(position.price)) {
    for (;;) {
      const at = now();
      const snapshot = market.snapshot(symbol, side, at.wallMs);
      const elapsedMs = at.monoMs - firstFillMs;
      const exitPrice = snapshot.lbankUsable
        ? bookVwap(snapshot.lbank.levels?.[long ? 'bids' : 'asks'], position.quantity) : null;
      const decision = decideExit({ side, entryPrice: position.price, quantity: position.quantity,
        entryFees, feeRate, exitPrice, lbankBid: snapshot.lbankUsable ? snapshot.lbank.bid : null,
        lbankAsk: snapshot.lbankUsable ? snapshot.lbank.ask : null,
        binanceBid: snapshot.binanceBook?.usable ? snapshot.binanceBook.bid : null,
        binanceAsk: snapshot.binanceBook?.usable ? snapshot.binanceBook.ask : null,
        elapsedMs, maxHoldMs, gapGateMs, stopBps: BITUNIX_STOP_BPS });
      if (stopping() || elapsedMs >= maxHoldMs || (decision && decision.reason !== 'watch_50bps')) {
        exitReason = stopping() ? 'operator_stop' : elapsedMs >= maxHoldMs ? 'maximum_hold' : decision.reason;
        const midpoint = snapshot.lbankUsable ? (snapshot.lbank.bid + snapshot.lbank.ask) / 2 : null;
        const estimatedExitSpreadBps = midpoint && exitPrice ? sign * (midpoint - exitPrice) / position.price * 10000 : null;
        write({ event: 'exit_decision', symbol, elapsedMs, exitReason, estimatedExitPrice: exitPrice,
          estimatedExitSpreadBps, stopBps: BITUNIX_STOP_BPS, ...decision });
        break;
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
