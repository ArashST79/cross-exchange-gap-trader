import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { DurableJournal, readJournal } from '../live/journal.mjs';
import { acquireLock } from '../live/lock.mjs';
import { entryMarginPolicy } from '../bitbase/entry-sizing.mjs';
import { kharaki } from '../bitbase/kharaki.mjs';
import { accountFresh } from './account-health.mjs';

// Weex runs the same gap strategy as Bitbase, but every guard reads JSON state
// instead of page text, so there is no counterpart to the flat-text races.
const now = () => Date.now();
const { exitPolicy } = kharaki;

export function createWeexLive(adapter, quote, { directory = 'journals/weex', clock = now, sleep = wait,
  random = Math.random } = {}) {
  const levCache = new Map();
  const leverageRequests = new Map();
  const rulesCache = new Map();
  let balance = NaN, balanceTimer = null;
  const state = { status: 'off', orderId: null, lastReason: null, busy: false, preset: kharaki.name, exitPolicy,
    lastAccountAt: null, accountError: null };
  const path = join(directory, 'live-orders.jsonl');
  let lock, journal, draining = false, flattenOnDrain = false;

  const append = row => journal.append(row);

  async function stop({ flatten = true } = {}) {
    draining = true;
    flattenOnDrain ||= flatten;
    clearInterval(balanceTimer);
    if (state.busy || state.status === 'starting' || state.status === 'stopping') return;
    state.status = 'stopping';
    await journal?.close();
    await lock?.release();
    journal = null; lock = null;
    state.status = 'off';
  }

  async function start() {
    if (state.status !== 'off') throw Error('Weex live runner must be off');
    draining = false; flattenOnDrain = false;
    state.status = 'starting';
    try {
      await mkdir(directory, { recursive: true });
      lock = await acquireLock(join(directory, 'live.lock'));
      const history = await readJournal(path);
      const lastTrade = history.events.findLast(row => row.event === 'entry_intent' || row.event === 'trade_terminal');
      if (history.truncatedTail || lastTrade?.event === 'entry_intent') throw Error('Previous Weex trade is unresolved');
      const [account, positions] = await Promise.all([adapter.status(), adapter.positions()]);
      if (account.positions !== 0 || positions.length !== 0 || account.openOrders !== 0 ||
          !(account.availableMargin > 0)) throw Error('Weex startup requires a verified flat account');
      if (draining) throw Error('Weex start canceled');
      journal = await new DurableJournal(path).open();
      state.status = 'live';
      state.lastReason = null;
      balance = account.availableMargin;
      state.lastAccountAt = clock(); state.accountError = null;
      // Refresh the balance off the entry path, and prime contract rules plus
      // leverage so an entry costs one order call instead of four.
      balanceTimer = setInterval(() => {
        adapter.status().then(next => {
          if (!(Number.isFinite(next.availableMargin) && next.availableMargin > 0)) throw Error('WEEX available margin unavailable');
          balance = next.availableMargin; state.lastAccountAt = clock(); state.accountError = null;
        }).catch(error => { state.accountError = error.message; });
      }, 2000);
      balanceTimer.unref?.();
      prime().catch(() => {});
    } catch (error) {
      state.status = 'off';
      await lock?.release();
      lock = null;
      throw error;
    }
  }

  // Warm the caches used on the entry path: rules for every listed contract and
  // the leverage Weex will size against, a few at a time.
  async function prime() {
    const catalogue = adapter.catalogue ?? await adapter.markets().catch(() => []);
    for (const row of catalogue) {
      if (!row.symbol || rulesCache.has(row.symbol)) continue;
      rulesCache.set(row.symbol, { symbol: row.symbol, contractId: row.contractId, price: 0,
        tradeable: true, contractSize: 1, minQty: row.minSize, minNotional: row.minSize,
        maxNotional: row.tiers?.at(-1)?.end, maxSize: row.maxSize, maxLeverage: row.tiers?.[0]?.maxLeverage,
        leverageMaxNotional: row.tiers?.[0]?.end, takerFeeRate: row.takerFeeRate,
        makerFeeRate: row.makerFeeRate, tick: row.tick });
    }
    const entries = [...rulesCache.values()].slice(0, 600);
    for (const row of entries) {
      if (draining || !accountFresh(state.lastAccountAt,clock())) break;
      if (levCache.has(row.symbol)) continue;
      await verifiedLeverage(row.symbol,Math.min(50,row.maxLeverage??50)).catch(() => {});
      if (!draining) await sleep(200);
    }
  }

  async function verifiedLeverage(symbol, leverage) {
    if (levCache.get(symbol) === leverage) return leverage;
    if (leverageRequests.has(symbol)) {
      await leverageRequests.get(symbol);
      if (levCache.get(symbol) === leverage) return leverage;
    }
    const work=adapter.adjustLeverage({symbol,leverage}).then(result=>{
      if(result!=='verified')throw Error('WEEX leverage was not confirmed');
      levCache.set(symbol,leverage);return leverage;
    }).finally(()=>leverageRequests.delete(symbol));
    leverageRequests.set(symbol,work);return work;
  }

  async function flat(timeoutMs = 20_000) {
    const deadline = clock() + timeoutMs;
    for (let attempt = 0; attempt < 60 && clock() < deadline; attempt++) {
      const account = await adapter.status().catch(() => null);
      if (account && account.positions === 0 && account.openOrders === 0) return account;
      await sleep(300);
    }
    return null;
  }

  async function sizeFor(entry, rules, account) {
    const cap = Math.min(rules.leverageMaxNotional ?? rules.maxNotional, rules.maxNotional);
    // What an order actually costs: margin notional/leverage, plus the taker fee
    // on the notional. Solve for the largest notional the balance covers rather
    // than guessing a fraction, keeping 5% back for slippage.
    const feeRate = rules.takerFeeRate ?? 0.0008;
    const usable = account.availableMargin * 0.95;
    const costPerNotional = 1 / entry.leverage + feeRate;
    let notional = usable / costPerNotional;
    notional = Math.min(notional, cap * entryMarginPolicy.exchangeCapFraction);
    const step = rules.minQty || 0.00000001;
    let quantity = Math.floor(notional / rules.price / step) * step;
    // Contracts cap the order size as well as the notional.
    if (rules.maxSize > 0) quantity = Math.min(quantity, Math.floor(rules.maxSize / step) * step);
    const floorQty = rules.minQty ?? step;
    if (!(quantity >= floorQty)) quantity = floorQty;
    const actual = quantity * rules.price;
    if (actual < (rules.minNotional ?? 0) || actual < cap * 0) return null;
    return { quantity: Number(quantity.toFixed(10)), notional: actual };
  }

  async function manage(entry, rules, fill, openedAt) {
    const { minMs, maxMs } = exitPolicy;
    const holdMs = Math.round(minMs + random() * (maxMs - minMs));
    const deadlineAt = openedAt + holdMs;
    await append({ event: 'exit_plan', orderId: state.orderId, symbol: entry.symbol,
      policy: 'Timed market close', plannedHoldMs: holdMs, openedAt, deadlineAt });
    while (clock() < deadlineAt) await sleep(Math.min(100, Math.max(1, deadlineAt - clock())));
    await append({ event: 'close_intent', symbol: entry.symbol, side: entry.side.toUpperCase(),
      quantity: fill.filled, reason: 'timed_market_close' });
    await adapter.closePosition({ contractId: rules.contractId });
    const closed = await flat();
    if (!closed) throw Error('Weex close did not verify flat');
    await append({ event: 'trade_terminal', orderId: state.orderId, reason: 'timed_market_close' });
    state.lastReason = 'timed_market_close';
  }

  // Called by the shared paper runner for every signal, exactly like Bitbase.
  async function candidate(entry) {
    if (entry.source === 'scheduled' || state.status !== 'live' || state.busy || draining || !entry.size) return;
    if (!accountFresh(state.lastAccountAt,clock())) { state.lastReason = 'account_data_stale'; return; }
    state.busy = true;
    const intentWritten = true;
    const marks = { start: clock() };
    try {
      const symbol = String(entry.symbol).replace('_usdt', '').toUpperCase() + 'USDT';
      // Warms the CORS preflight while the rest of the entry is prepared.
      adapter.warm?.('/api/v1/private/order/createOrder').catch(() => {});
      const cached = rulesCache.get(symbol);
      const rules = cached ?? await adapter.rules(symbol).catch(error => { throw Error('Weex rules unavailable: ' + error.message); });
      if (!rules.tradeable) throw Error('Weex symbol not tradeable');
      // The signal carries the live price; cached rules do not hold one.
      if (entry.price > 0) rules.price = entry.price;
      // Leverage must be set on the contract first; Weex sizes the order by the
      // account setting, so an unset contract oversizes the margin.
      const wanted = Math.min(entry.leverage ?? 20, rules.maxLeverage ?? entry.leverage ?? 20);
      let leverage;
      try { leverage=await verifiedLeverage(symbol,wanted); }
      catch(error) {
        state.lastReason='leverage_confirmation_failed';
        await append({event:'entry_skipped',symbol,reason:state.lastReason});
        return;
      }
      marks.rules = clock();
      const account = Number.isFinite(balance) ? { availableMargin: balance } : await adapter.status();
      const size = await sizeFor({...entry,leverage}, rules, account);
      if (!size) { state.lastReason = 'size_unavailable'; return; }
      if (!accountFresh(state.lastAccountAt,clock())) { state.lastReason = 'account_data_stale'; return; }

      marks.sized = clock();
      await append({ event: 'entry_intent', symbol, side: entry.side, price: rules.price, quantity: size.quantity,
        leverage, signalId: entry.signalId ?? null, gapBps: entry.gapBps ?? null, thresholdBps: entry.thresholdBps ?? null,
        signalAt: entry.at ?? null, moveBps: entry.moveBps ?? null, referencePrice: entry.referencePrice ?? null,
        touch: entry.touch ?? null, timeInForce: 'market', preset: state.preset,
        marginBudget: size.notional / leverage, estimatedMargin: size.notional / leverage });
      marks.appended = clock();
      if (!accountFresh(state.lastAccountAt,clock())) {
        state.lastReason = 'account_data_stale';
        await append({event:'trade_terminal',reason:state.lastReason});
        return;
      }
      let placed = await adapter.marketEntry({ symbol, side: entry.side, size: size.quantity, leverage });
      // One halving retry when the venue says the margin does not cover it.
      if (placed.skipped && /margin/i.test(placed.skipped)) {
        const smaller = Number((size.quantity / 2).toFixed(10));
        if (smaller * rules.price >= (rules.minNotional ?? 0) && accountFresh(state.lastAccountAt,clock())) {
          await append({ event: 'entry_resize', symbol, from: size.quantity, to: smaller, reason: placed.skipped });
          size.quantity = smaller;
          placed = await adapter.marketEntry({ symbol, side: entry.side, size: smaller, leverage });
        }
      }
      if (placed.skipped) {
        const reason = placed.skipped;
        await append({ event: 'trade_terminal', orderId: null, reason,
          detail: 'Weex rejected the entry: ' + reason });
        state.lastReason = reason;
        if (reason === 'venue_risk_control') state.status = 'halted';
        return;
      }
      marks.acked = clock();
      await append({ event: 'entry_timing', symbol,
        toRules: marks.rules - marks.start, toSize: marks.sized - marks.rules,
        toAppend: marks.appended - marks.sized, toAck: marks.acked - marks.appended }).catch(() => {});
      state.orderId = placed.orderId;
      await append({ event: 'entry_ack', symbol, orderId: state.orderId, leverage,
        dispatchAt: marks.appended, latencyMs: marks.acked - marks.appended });

      let fill = null;
      for (let attempt = 0; attempt < 20 && !fill; attempt++) {
        const detail = await adapter.orderDetail(state.orderId).catch(() => null);
        if (detail && detail.filled > 0) fill = detail;
        else await sleep(250);
      }
      await append({ event: 'entry_terminal', orderId: state.orderId, state: fill ? 'FILLED' : 'UNFILLED',
        filled: fill?.filled ?? 0, fillPrice: fill?.fillPrice ?? null, fee: fill?.fee ?? null });
      if (!fill) {
        await append({ event: 'trade_terminal', orderId: state.orderId, reason: 'entry_unfilled' });
        state.lastReason = 'entry_unfilled';
        return;
      }
      await manage(entry, rules, fill, clock());
    } catch (error) {
      // Their edge throws transient fetch failures; keep running instead of halting.
      const transient = /Failed to fetch|NetworkError|cdp_timeout|weex_(empty_result|attestation_missing|session_expired)/.test(error.message);
      state.status = transient ? 'live' : 'halted';
      state.lastReason = transient ? 'entry_unreachable' : error.message;
      await append({ event: 'runner_halted', orderId: state.orderId, intentWritten, reason: state.lastReason }).catch(() => {});
      if (intentWritten && !state.orderId)
        await append({ event: 'trade_terminal', reason: state.lastReason.slice(0, 140) }).catch(() => {});
    } finally {
      state.busy = false;
      if (draining && state.status !== 'halted') await stop();
    }
  }

  return { state, start, stop, candidate };
}










