import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { DurableJournal, readJournal } from '../live/journal.mjs';
import { acquireLock } from '../live/lock.mjs';
import { reconcileLimitEntry } from './entry-reconciliation.mjs';
import { ENTRY_GAP_BPS } from '../live/jump-gap-entry.mjs';

const now = () => Date.now();

export function createBitbaseLive(adapter, quote, { directory = 'journals/bitbase', clock = now, sleep = wait, random = Math.random, priceWindows, startResearch } = {}) {
  const state = { status: 'off', orderId: null, lastReason: null, busy: false, lastAck: null };
  const path = join(directory, 'live-orders.jsonl');
  let lock, journal, research, nextEntryAt = 0, draining = false, flattenOnDrain = false;

  async function append(row) {
    const saved = await journal.append(row);
    research?.journal(saved);
  }

  async function stop({ flatten = true } = {}) {
    draining = true;
    flattenOnDrain ||= flatten;
    if (state.busy || state.status === 'starting' || state.status === 'stopping') return;
    state.status = 'stopping';
    await journal?.close();
    if (research) {
      await priceWindows?.flush();
      await research.close().catch(() => {});
      research = null;
    }
    await lock?.release();
    journal = null;
    lock = null;
    state.status = 'off';
  }

  async function start() {
    if (state.status !== 'off') throw Error('Bitbase live runner must be off');
    draining = false;
    flattenOnDrain = false;
    state.status = 'starting';
    try {
      await mkdir(directory, { recursive: true });
      lock = await acquireLock(join(directory, 'live.lock'));
      const history = await readJournal(path);
      const lastTrade = history.events.findLast(row => row.event === 'entry_intent' || row.event === 'trade_terminal');
      if (history.truncatedTail || lastTrade?.event === 'entry_intent') throw Error('Previous Bitbase trade is unresolved');
      const [account, positions] = await Promise.all([adapter.status(), adapter.positions()]);
      if (account.allowEntry === false) throw Error('Bitbase reports that opening positions is disabled for this account');
      if (!/^[a-z0-9]+_usdt$/.test(account.symbol) || account.reconnecting || account.positions !== 0 ||
          account.openOrders !== 0 || positions.length !== 0 || !(account.availableMargin > 0) ||
          !(account.leverage > 0)) throw Error('Bitbase startup requires a verified flat account');
      if (draining) throw Error('Bitbase start canceled');
      await adapter.warm?.();
      if (draining) throw Error('Bitbase start canceled');
      journal = await new DurableJournal(path).open();
      try { research = await startResearch?.(); }
      catch (error) { console.error('Bitbase research recorder startup failed:', error.code || error.name); }
      if (draining) {
        state.status = 'off';
        await stop();
        throw Error('Bitbase start canceled');
      }
      state.status = 'live';
      state.lastReason = null;
    } catch (error) {
      state.status = 'off';
      await lock?.release();
      lock = null;
      throw error;
    }
  }

  async function managePosition(candidate, fill, openedAt, orderWork, recordCloseTiming) {
    const symbol = candidate.symbol;
    const side = candidate.side === 'buy' ? 'LONG' : 'SHORT';
    const verifyPosition = positions => {
      if (positions.length !== 1 || positions[0].side !== side ||
          positions[0].quantity !== fill.filled) throw Error('Bitbase position differs from verified fill');
    };
    let confirmed = false;
    for (let attempt = 0; attempt < 8; attempt++) {
      const positions = await adapter.positions(symbol);
      if (positions.length > 0) {
        verifyPosition(positions);
        confirmed = true;
        break;
      }
      await sleep(250);
    }
    if (!confirmed) throw Error('Bitbase fill did not reconcile to an open position');

    const plannedHoldMs = Math.round(1000 + random() * 1000);
    const closeAt = openedAt + plannedHoldMs;
    await append({ event: 'exit_plan', orderId: fill.orderId, symbol,
      policy: 'Timed market close', plannedHoldMs });
    while (!(draining && flattenOnDrain) && clock() < closeAt) {
      await sleep(Math.min(100, closeAt - clock()));
    }

    const positions = await adapter.positions(symbol);
    if (!positions.length) return 'manual_close';
    verifyPosition(positions);
    const reason = draining && flattenOnDrain ? 'operator_stop' : 'timed_market_close';
    await append({ event: 'close_intent', symbol, side, quantity: fill.filled, reason,
      browserReads: orderWork?.snapshot() });
    await adapter.closePosition({ symbol, side, quantity: fill.filled }, { recordTiming: recordCloseTiming });
    for (let attempt = 0; attempt < 12; attempt++) {
      if ((await adapter.positions(symbol)).length === 0) return reason;
      await sleep(250);
    }
    throw Error('Bitbase close did not verify flat');
  }

  async function candidate(entry) {
    const timeInForce = 'IOC';
    if (entry.source === 'scheduled' || state.status !== 'live' || state.busy || draining || !entry.size || clock() < nextEntryAt ||
        clock() - entry.at > 300 || !/^[a-z0-9]+_usdt$/.test(entry.symbol)) return;
    state.busy = true;
    state.orderId = null;
    let intentWritten = false, orderWork;
    try {
      orderWork = adapter.beginOrderWork?.();
      const { symbol, size, price, side } = entry;
      await append({ event: 'entry_intent', symbol, side, price, quantity: size.quantity, timeInForce,
        signalAt: entry.at, signalId: entry.id, gapBps: entry.gapBps, moveBps: entry.moveBps,
        baseline: entry.baseline, signalPrice: entry.signalPrice, thresholdBps: entry.thresholdBps,
        windowMs: entry.windowMs, observedDurationMs: entry.observedDurationMs, touch: entry.touch,
        referencePrice: entry.referencePrice, retainedGapBps: entry.retainedGapBps, offsetBps: entry.offsetBps,
        marginBudget: size.marginBudget, leverageMaxNotional: entry.leverageMaxNotional, source: entry.source,
        estimatedMargin: size.estimatedMargin, leverage: entry.leverage });
      intentWritten = true;
      priceWindows?.event({ event: 'signal', signalId: entry.id, symbol, at: entry.at }, research?.window);
      if (draining || clock() - entry.at > 300) {
        await append({ event: 'trade_terminal', reason: 'entry_expired' });
        return;
      }
      const dispatch = clock();
      const { venue, reference } = quote(symbol);
      const buy = side === 'buy';
      const retainedGap = buy ? reference?.bid / price - 1 : price / reference?.ask - 1;
      if (!venue || !(retainedGap * 10_000 >= ENTRY_GAP_BPS - 1e-8) ||
          (buy ? price < venue.ask : price > venue.bid)) {
        await append({ event: 'trade_terminal', reason: 'entry_quote_changed' });
        return;
      }
      priceWindows?.event({ event: 'entry_dispatch', signalId: entry.id, at: dispatch, price, quantity: size.quantity });
      let wire = null, browserSkip;
      const orderId = await adapter.limitEntry({ symbol, side: side === 'buy' ? 'long' : 'short',
        price, quantity: size.quantity, leverage: entry.leverage, requiredMargin: size.estimatedMargin,
        expiresAt: entry.at + 300, timeInForce, recordTiming: value => { wire = value; },
        recordSkip: reason => { browserSkip = reason; } });
      if (orderId === null) {
        const reason = browserSkip ?? 'entry_skipped_in_browser';
        await append({ event: 'trade_terminal', reason });
        state.lastReason = reason;
        if (reason === 'venue_risk_control') draining = true;
        return;
      }
      state.orderId = orderId;
      const ackAt = clock(), ackTrade = quote(symbol).trade;
      const acknowledgement = { symbol, orderId, ackAt, dispatchAt: dispatch, latencyMs: ackAt - dispatch,
        referencePriceAtAck: ackTrade?.price, referenceExchangeAtAck: ackTrade?.exchangeMs,
        browserReads: orderWork?.snapshot(), wire };
      priceWindows?.event({ event: 'entry_ack', signalId: entry.id, at: ackAt });
      state.lastAck = acknowledgement;
      await append({ event: 'entry_ack', ...acknowledgement });
      const fill = await reconcileLimitEntry(adapter, { symbol, orderId, side, quantity: size.quantity,
        nativeIoc: true },
      { sleep, clock, journal: row => append(row) });
      const venueFillAt = Number(fill.updatedAt);
      const openedAt = venueFillAt >= dispatch && venueFillAt <= clock() ? venueFillAt : ackAt;
      await append({ event: 'entry_terminal', ...fill });
      let closeWire;
      const reason = fill.filled > 0 ? await managePosition(entry, fill, openedAt, orderWork,
        value => { closeWire = value; }) : 'entry_unfilled';
      let flat = false;
      const flatDeadline = clock() + 45_000;
      for (let attempt = 0; attempt < 40 && clock() < flatDeadline; attempt++) {
        const account = await adapter.status().catch(() => null);
        if (account && !account.reconnecting && account.positions === 0 && account.openOrders === 0) {
          flat = true;
          break;
        }
        await sleep(1000);
      }
      if (!flat) throw Error('Bitbase exposure did not verify flat');
      await append({ event: 'trade_terminal', orderId, reason, closeWire });
      state.lastReason = reason;
      nextEntryAt = clock() + (fill.filled > 0 ? 42_000 + Math.random() * 36_000 : 14_000 + Math.random() * 12_000);
    } catch (error) {
      state.status = 'halted';
      state.lastReason = error.message;
      await append({ event: 'runner_halted', orderId: state.orderId, intentWritten,
        reason: state.lastReason }).catch(() => {});
    } finally {
      orderWork?.release();
      state.busy = false;
      if (draining && state.status !== 'halted') await stop();
    }
  }

  return { state, start, stop, candidate };
}
