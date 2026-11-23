import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { decideExit } from '../strategy.mjs';
import { DurableJournal, readJournal } from '../live/journal.mjs';
import { acquireLock } from '../live/lock.mjs';
import { reconcileLimitEntry } from './entry-reconciliation.mjs';
import { ENTRY_GAP_BPS } from '../live/jump-gap-entry.mjs';
import { countGapOrder, prepareMajorEntryCycle } from '../live/major-entry-cycle.mjs';

const feeRate = 0.0006;
const now = () => Date.now();
const fastExit = Object.freeze({ maxHoldMs: 60_000, gapGateMs: 10_000, gapBpsOverride: 15, gapBeforeWatch: true });
const ordersPerMajor = 20;

export function createBitbaseLive(adapter, quote, { directory = 'journals/bitbase', clock = now, sleep = wait } = {}) {
  const state = { status: 'off', orderId: null, lastReason: null, busy: false, lastAck: null,
    majorCycle: prepareMajorEntryCycle(null, ordersPerMajor) };
  const path = join(directory, 'live-orders.jsonl');
  let lock, journal, nextEntryAt = 0, nextMajorCheckAt = 0, draining = false, flattenOnDrain = false;

  async function stop({ flatten = true } = {}) {
    draining = true;
    flattenOnDrain ||= flatten;
    if (state.busy || state.status === 'starting' || state.status === 'stopping') return;
    state.status = 'stopping';
    await journal?.close();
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
      state.majorCycle = prepareMajorEntryCycle(history.events.findLast(row => row.majorCycle)?.majorCycle, ordersPerMajor);
      const [account, positions] = await Promise.all([adapter.status(), adapter.positions()]);
      if (!/^[a-z0-9]+_usdt$/.test(account.symbol) || account.reconnecting || account.positions !== 0 ||
          account.openOrders !== 0 || positions.length !== 0 || !(account.availableMargin > 0) ||
          !(account.leverage > 0)) throw Error('Bitbase startup requires a verified flat account');
      if (draining) throw Error('Bitbase start canceled');
      journal = await new DurableJournal(path).open();
      state.status = 'live';
      state.lastReason = null;
    } catch (error) {
      state.status = 'off';
      await lock?.release();
      lock = null;
      throw error;
    }
  }

  async function managePosition(candidate, fill) {
    const symbol = candidate.symbol;
    const side = candidate.side === 'buy' ? 'LONG' : 'SHORT';
    let confirmed = false;
    for (let attempt = 0; attempt < 8; attempt++) {
      const positions = await adapter.positions(symbol);
      if (positions.length > 0) {
        if (positions.length !== 1 || positions[0].side !== side ||
            positions[0].quantity !== fill.filled) throw Error('Bitbase position differs from verified fill');
        confirmed = true;
        break;
      }
      await sleep(250);
    }
    if (!confirmed) throw Error('Bitbase fill did not reconcile to an open position');
    const openedAt = clock();
    await journal.append({ event: 'exit_plan', orderId: fill.orderId, symbol,
      policy: 'Fast exit', plannedHoldMs: fastExit.maxHoldMs });
    let nextPositionCheck = 0;
    while (true) {
      const elapsedMs = clock() - openedAt;
      const { venue, reference } = quote(symbol);
      const exitPrice = candidate.side === 'buy' ? venue?.bid : venue?.ask;
      const decision = decideExit({ side: candidate.side, entryPrice: fill.fillPrice,
        quantity: fill.filled, entryFees: fill.fillPrice * fill.filled * feeRate, feeRate, exitPrice,
        lbankBid: venue?.bid, lbankAsk: venue?.ask, binanceBid: reference?.bid, binanceAsk: reference?.ask,
        elapsedMs, ...fastExit });
      const reason = draining && flattenOnDrain ? 'operator_stop' :
        decision?.reason === 'watch_50bps' ? null : decision?.reason;
      if (reason || clock() >= nextPositionCheck) {
        const positions = await adapter.positions(symbol);
        if (positions.length === 0) return 'manual_close';
        if (positions.length !== 1 || positions[0].side !== side ||
            positions[0].quantity !== fill.filled) throw Error('Bitbase position differs from verified fill');
        nextPositionCheck = clock() + 10_000;
        if (reason) {
          await journal.append({ event: 'close_intent', symbol, side, quantity: fill.filled, reason });
          await adapter.closePosition({ symbol, side, quantity: fill.filled });
          for (let attempt = 0; attempt < 12; attempt++) {
            if ((await adapter.positions(symbol)).length === 0) return reason;
            await sleep(250);
          }
          throw Error('Bitbase close did not verify flat');
        }
      }
      await sleep(100);
    }
  }

  async function candidate(entry) {
    const scheduled = entry.source === 'scheduled';
    const timeInForce = scheduled ? 'GTC' : 'IOC';
    const majorDue = (state.majorCycle.pending[0]?.at ?? Infinity) <= clock();
    if (state.status !== 'live' || state.busy || draining || !entry.size || clock() < nextEntryAt ||
        clock() - entry.at > 300 || !/^[a-z0-9]+_usdt$/.test(entry.symbol) || scheduled !== majorDue) return;
    state.busy = true;
    state.orderId = null;
    let intentWritten = false;
    try {
      const { symbol, size, price, side } = entry;
      await journal.append({ event: 'entry_intent', symbol, side, price, quantity: size.quantity, timeInForce,
        signalAt: entry.at, signalId: entry.id, gapBps: entry.gapBps, moveBps: entry.moveBps,
        baseline: entry.baseline, signalPrice: entry.signalPrice, thresholdBps: entry.thresholdBps,
        windowMs: entry.windowMs, observedDurationMs: entry.observedDurationMs, touch: entry.touch,
        referencePrice: entry.referencePrice, retainedGapBps: entry.retainedGapBps, offsetBps: entry.offsetBps,
        marginBudget: size.marginBudget, source: entry.source,
        estimatedMargin: size.estimatedMargin, leverage: entry.leverage });
      intentWritten = true;
      if (draining || clock() - entry.at > 300) {
        await journal.append({ event: 'trade_terminal', reason: 'entry_expired' });
        return;
      }
      const dispatch = clock();
      const { venue, reference } = quote(symbol);
      const buy = side === 'buy';
      const retainedGap = buy ? reference?.bid / price - 1 : price / reference?.ask - 1;
      if (!venue || (!scheduled && !(retainedGap * 10_000 >= ENTRY_GAP_BPS - 1e-8)) ||
          (buy ? price < venue.ask : price > venue.bid)) {
        await journal.append({ event: 'trade_terminal', reason: 'entry_quote_changed' });
        return;
      }
      let wire = null;
      const orderId = await adapter.limitEntry({ symbol, side: side === 'buy' ? 'long' : 'short',
        price, quantity: size.quantity, leverage: entry.leverage, requiredMargin: size.estimatedMargin,
        expiresAt: entry.at + 300, timeInForce, recordTiming: value => { wire = value; } });
      if (orderId === null) {
        await journal.append({ event: 'trade_terminal', reason: 'entry_skipped_in_browser' });
        state.lastReason = 'entry_skipped_in_browser';
        return;
      }
      state.orderId = orderId;
      const ackAt = clock(), ackTrade = quote(symbol).trade;
      const acknowledgement = { symbol, orderId, ackAt, dispatchAt: dispatch, latencyMs: ackAt - dispatch,
        referencePriceAtAck: ackTrade?.price, referenceExchangeAtAck: ackTrade?.exchangeMs, wire };
      state.lastAck = acknowledgement;
      const majorCycle = scheduled ? { ...state.majorCycle, pending: state.majorCycle.pending.slice(1) }
        : countGapOrder(state.majorCycle, { event: 'order_ack', phase: 'open', random: false,
          status: 'accepted', orderId, ackAt: { wallMs: ackAt } });
      await journal.append({ event: 'entry_ack', ...acknowledgement, majorCycle });
      state.majorCycle = majorCycle;
      const cancelAt = dispatch + 1000;
      const fill = await reconcileLimitEntry(adapter, { symbol, orderId, side, quantity: size.quantity,
        cancelAfterMs: Math.max(0, cancelAt - clock()), nativeIoc: timeInForce === 'IOC' },
      { sleep, clock, journal: row => journal.append(row) });
      await journal.append({ event: 'entry_terminal', ...fill });
      const reason = fill.filled > 0 ? await managePosition(entry, fill) : 'entry_unfilled';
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
      await journal.append({ event: 'trade_terminal', orderId, reason });
      state.lastReason = reason;
      nextEntryAt = clock() + (fill.filled > 0 ? 42_000 + Math.random() * 36_000 : 14_000 + Math.random() * 12_000);
    } catch (error) {
      state.status = 'halted';
      state.lastReason = error.message;
      await journal?.append({ event: 'runner_halted', orderId: state.orderId, intentWritten,
        reason: state.lastReason }).catch(() => {});
    } finally {
      state.busy = false;
      if (draining && state.status !== 'halted') await stop();
    }
  }

  async function checkMajor(makeCandidate) {
    const time = clock();
    if (state.status !== 'live' || state.busy || draining || time < nextEntryAt || time < nextMajorCheckAt ||
        (state.majorCycle.pending[0]?.at ?? Infinity) > time) return;
    nextMajorCheckAt = time + 5000;
    const entry = makeCandidate();
    if (entry) await candidate(entry);
  }

  return { state, start, stop, candidate, checkMajor };
}
