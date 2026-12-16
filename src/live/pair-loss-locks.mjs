import { readFile } from 'node:fs/promises';
import { saveSchedule } from './random-schedule.mjs';

// The cycle runner manages a single position. A recovery may supply the only
// exit plan, and journal fill rows can contain just a subset of executions.
export async function roundTripNet(trade, broker) {
  if (!trade.open.length || !trade.close.length || !['buy', 'sell'].includes(trade.side)) return null;
  const amounts = { open: 0, close: 0 };
  let net = 0;
  for (const phase of ['open', 'close']) {
    const selling = (phase === 'open') === (trade.side === 'sell');
    for (const id of new Set(trade[phase])) {
      const { fills } = await broker.fillsForOrder(id, { symbol: trade.symbol, maxPages: 2 });
      for (const { quantity, price, fee } of fills) {
        if (!(quantity > 0 && price > 0 && Number.isFinite(fee))) return null;
        amounts[phase] += quantity;
        net += (selling ? 1 : -1) * price * quantity - fee;
      }
    }
  }
  const expected = trade.quantity ?? amounts.open;
  if (!(expected > 0) || Object.values(amounts).some(q => Math.abs(q - expected) > expected * 1e-9)) return null;
  return Number(net.toFixed(8));
}

export async function openPairLocks(file) {
  let state;
  try { state = JSON.parse(await readFile(file, 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    state = { version: 1, pairs: {} };
  }
  if (state?.version !== 1 || !state.pairs || typeof state.pairs !== 'object' || Array.isArray(state.pairs) ||
      Object.entries(state.pairs).some(([symbol, s]) => ![0, 1, 2].includes(s?.losses) ||
        (s.pending && (s.pending.symbol !== symbol || !Array.isArray(s.pending.open) || !Array.isArray(s.pending.close))))) {
    throw Error('invalid_pair_loss_state');
  }
  const pairs = state.pairs;
  const blocked = symbol => pairs[symbol]?.losses >= 2 || Boolean(pairs[symbol]?.pending);
  let current, writes = Promise.resolve();
  const save = () => writes = writes.then(() => saveSchedule(file, state));
  const retries = new Map();
  for (const s of Object.keys(pairs)) if (pairs[s].pending) retries.set(s, 0);
  return {
    blocked,
    blockedSymbols: () => Object.keys(pairs).filter(blocked),
    observe(row) {
      if (row.event === 'order_intent' && row.phase === 'open' && current?.signalId !== row.signalId) {
        // Fee positions neither consume nor reset the gap trade streak.
        if (row.majorEntrySource === 'kharaki_fee') { current = null; return; }
        current = { symbol: row.symbol, signalId: row.signalId, side: row.side, open: [], close: [] };
      }
      if (!current || current.signalId !== row.signalId) return;
      if (row.event === 'exit_plan' && row.quantity > 0) current.quantity = row.quantity;
      if ((row.event === 'order_ack' || row.event === 'order_fill') && row.orderId) {
        const ids = row.phase === 'open' ? current.open : current.close;
        if (!ids.includes(row.orderId)) ids.push(row.orderId);
      }
      if (row.event === 'flat_after_unfilled_entry') current = null;
    },
    async closed(row) {
      if (!current || current.signalId !== row.signalId) return;
      const trade = current;
      current = null;
      const prior = pairs[trade.symbol];
      if (blocked(trade.symbol) || prior?.last === trade.signalId) return;
      pairs[trade.symbol] = { losses: prior?.losses ?? 0, pending: trade };
      retries.set(trade.symbol, 0);
      await save();
    },
    async reconcile(broker, now = Date.now()) {
      const symbol = Object.keys(pairs).find(s => pairs[s].pending && (retries.get(s) ?? 0) <= now);
      if (!symbol) return;
      retries.set(symbol, now + 30000);
      const { pending, losses } = pairs[symbol];
      const net = await roundTripNet(pending, broker);
      if (net === null) return { symbol, pending: true };
      const count = net < 0 ? losses + 1 : 0;
      pairs[symbol] = { losses: count, last: pending.signalId, net };
      retries.delete(symbol);
      await save();
      return { symbol, net, losses: count, blocked: blocked(symbol) };
    },
    due(now) {
      for (const at of retries.values()) if (at <= now) return true;
      return false;
    },
  };
}
