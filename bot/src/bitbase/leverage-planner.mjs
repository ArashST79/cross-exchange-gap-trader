import { bufferedLimit, entryMarginPlan, sizeEntry } from './entry-sizing.mjs';
import { kharaki } from './kharaki.mjs';

// The same contract value divides every tier's capacity, so maximizing the
// notional first also maximizes the number of whole contracts at any price.
export function leveragePlan(market, tiers, availableMargin) {
  const budget = entryMarginPlan(availableMargin)?.maxUsdt;
  if (!budget || market.openSwitch === false || !Array.isArray(tiers) ||
      !Number.isFinite(market.maxNotional) || market.maxNotional <= 0) return null;
  let best = null;
  for (const tier of tiers) {
    if (!tier || ![tier.minLeverage, tier.maxLeverage, tier.maxNotional].every(x => Number.isFinite(x) && x > 0)) continue;
    const leverage = Math.floor(tier.maxLeverage);
    if (!Number.isSafeInteger(leverage) || leverage < tier.minLeverage) continue;
    const capacity = Math.min(budget * leverage, bufferedLimit(market.maxNotional, tier.maxNotional));
    if (capacity < market.minNotional) continue;
    if (!best || capacity > best.capacity || (capacity === best.capacity && leverage > best.leverage))
      best = { leverage, capacity };
  }
  return best;
}

function tierLimit(tiers, leverage) {
  let limit = 0;
  for (const tier of tiers) {
    if (tier?.minLeverage > 0 && tier.minLeverage <= leverage && leverage <= tier.maxLeverage &&
        Number.isFinite(tier.maxLeverage) && Number.isFinite(tier.maxNotional)) limit = Math.max(limit, tier.maxNotional);
  }
  return limit;
}

export function createLeveragePlanner(adapter, markets, clock = Date.now) {
  const state = { active: false, ready: 0, pending: 0, changed: 0, error: null };
  const retryAfter = new Map(), priority = new Map(), targets = new Map();
  let brackets = new Map(), bracketsAt = 0, account, snapshot, settings, session, timer, inflight;
  let changing, blockedUntil = 0, revision = 0, consecutiveErrors = 0;

  function current(market, side) {
    if (!settings || changing === market.symbol) return null;
    // Absence from a successful account list means the symbol's published initial setting.
    // Never substitute a guessed 20x when either data source is missing.
    const value = settings.get(market.symbol + '/' + side) ?? settings.get(market.symbol + '/BOTH') ?? market.defaultLeverage;
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  function fresh() {
    return !!snapshot?.accountUid && !!settings && clock() - snapshot.at <= 15_000 && clock() - bracketsAt <= 90_000 &&
      (!session || (!session.blockedReason && session.uid === snapshot.accountUid));
  }
  function plan() {
    targets.clear();
    for (const market of markets.values()) {
      const target = leveragePlan(market, brackets.get(market.symbol), snapshot?.availableMargin);
      if (target) targets.set(market.symbol, target);
    }
  }
  function updateAccount(value) {
    const next = value?.leverageSnapshot;
    if (snapshot && next && next.at < snapshot.at) return;
    const recalc = next?.availableMargin !== snapshot?.availableMargin || !targets.size;
    account = value;
    snapshot = next;
    settings = Array.isArray(next?.settings) ? new Map(next.settings.map(row =>
      [row.symbol + '/' + row.positionSide, row.leverage])) : null;
    if (recalc) plan();
    if (session && next?.accountUid && next.accountUid !== session.uid && !session.blockedReason) {
      session.blockedReason = state.error = 'account_changed';
      session.blocked('account_changed');
    }
  }
  function updateBrackets(rows) {
    brackets = new Map(rows);
    bracketsAt = clock();
    plan();
  }
  function size(market, side, price) {
    priority.set(market.symbol, clock());
    if (!fresh()) return null;
    const leverage = current(market, side === 'buy' ? 'LONG' : 'SHORT');
    const tiers = brackets.get(market.symbol);
    if (!leverage || !tiers || !targets.has(market.symbol)) return null;
    const leverageMaxNotional = tierLimit(tiers, leverage);
    const size = sizeEntry({ ...market, availableMargin: snapshot.availableMargin, leverage, leverageMaxNotional, price });
    return size && { leverage, leverageMaxNotional, size, defaultLeverage: market.defaultLeverage,
      targetLeverage: targets.get(market.symbol).leverage };
  }
  function valid(entry) {
    const market = markets.get(entry.symbol);
    return fresh() && market && current(market, entry.side === 'buy' ? 'LONG' : 'SHORT') === entry.leverage &&
      entry.size.estimatedMargin <= entryMarginPlan(snapshot.availableMargin)?.maxUsdt &&
      entry.size.notional <= bufferedLimit(market.maxNotional, tierLimit(brackets.get(entry.symbol) ?? [], entry.leverage));
  }
  function nextChange() {
    let choice = null, pending = 0, ready = 0;
    const sides = snapshot.mode === 2 ? ['BOTH'] : ['LONG', 'SHORT'];
    const budget = entryMarginPlan(snapshot.availableMargin)?.maxUsdt;
    const now = clock();
    for (const [symbol, target] of targets) {
      const market = markets.get(symbol);
      for (const positionSide of sides) {
        const relevant = positionSide === 'BOTH' ? ['LONG', 'SHORT'] : [positionSide];
        const existing = relevant.map(side => current(market, side));
        if (existing.every(v => v === target.leverage)) { ready++; continue; }
        const currentCapacity = Math.min(...existing.map(l => l ?
          Math.min(budget * l, bufferedLimit(market.maxNotional, tierLimit(brackets.get(symbol), l))) : 0));
        // Keep a verified setting if changing it buys no more capacity.
        const gain = target.capacity - currentCapacity;
        if (gain <= 0) { ready++; continue; }
        pending++;
        if (now < (retryAfter.get(symbol) ?? 0)) continue;
        const score = priority.get(symbol) ?? 0;
        if (!choice || score > choice.score || (score === choice.score && gain > choice.gain))
          choice = { symbol, positionSide, leverage: target.leverage, score, gain };
      }
    }
    Object.assign(state, { pending, ready });
    return choice;
  }
  async function adjust() {
    if (!session || !session.idle() || !fresh() || account.reconnecting || account.positions !== 0 ||
        account.openOrders !== 0 || ![1, 2].includes(snapshot.mode) || clock() < blockedUntil) return;
    const next = nextChange();
    if (!next) return;
    const { symbol, positionSide, leverage } = next, epoch = revision;
    changing = symbol;
    let result;
    try {
      result = await adapter.adjustLeverage({ symbol, positionSide, leverage, mode: snapshot.mode, accountUid: session.uid });
    } catch { result = 'unverified'; }
    finally { changing = null; }
    if (revision !== epoch || !session || session.blockedReason || session.uid !== snapshot?.accountUid) return;
    if (result === 'verified' && settings) {
      for (const side of positionSide === 'BOTH' ? ['LONG', 'SHORT'] : [positionSide])
        settings.set(symbol + '/' + side, leverage);
      state.changed++;
      consecutiveErrors = 0;
      state.error = null;
    } else if (result === 'venue_risk_control') {
      session.blockedReason = state.error = result;
      session.blocked(result);
    } else {
      // Do not trade at the old setting following an ambiguous adjustment.
      if (result !== 'busy' && result !== 'unavailable')
        for (const side of ['LONG', 'SHORT']) settings?.set(symbol + '/' + side, NaN);
      retryAfter.set(symbol, clock() + 60_000);
      if (result === 'rate_limited' || (result !== 'busy' && ++consecutiveErrors >= 3)) {
        blockedUntil = clock() + 60_000;
        consecutiveErrors = 0;
      }
      state.error = result;
    }
  }
  function tick() {
    if (!inflight) inflight = adjust().finally(() => { inflight = null; });
    return inflight;
  }
  function start(value, idle, blocked) {
    if (session) throw Error('Bitbase leverage planner already running');
    updateAccount(value);
    if (!snapshot?.accountUid || !settings || ![1, 2].includes(snapshot.mode))
      throw Error('Bitbase leverage settings unavailable');
    session = { uid: snapshot.accountUid, idle, blocked };
    priority.clear();
    retryAfter.clear();
    consecutiveErrors = 0;
    Object.assign(state, { active: true, changed: 0, ready: 0, pending: 0, error: null });
    timer = setInterval(() => void tick(), kharaki.leverageUpdateIntervalMs).unref();
  }
  async function stop() {
    clearInterval(timer);
    session = null;
    revision++;
    state.active = false;
    await inflight;
  }
  return { updateAccount, updateBrackets, plan, size, valid, start, stop, state, tick, accountUid: () => session?.uid };
}
