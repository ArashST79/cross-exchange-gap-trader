import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';

const second = time => Math.floor(time / 1000) * 1000;
const wall = at => Number.isFinite(at?.wallMs) ? at.wallMs : Number.isFinite(at) ? at : null;
const price = value => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
};
const timestamp = value => {
  const time = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(time) ? time : null;
};
const idPattern = /^[1-9][0-9]{0,24}$/;
const maxHistoryAge = 48 * 60 * 60 * 1000;
export const positionTimelinePath = /^\/api\/position-timeline\/([1-9][0-9]{0,24})$/;

export function positionEvents(attempt, journal) {
  const { symbol, positionId, orderId } = attempt;
  const matchingOrder = row => orderId && row.orderId === orderId;
  const entry = journal.find(row => ['limit_entry_outcome', 'ioc_outcome'].includes(row.event) &&
    (matchingOrder(row) || row.symbol === symbol && wall(row.sentAt) === attempt.at));
  const close = journal.find(row => row.event === 'close_verified' && row.positionId === positionId);
  const rows = [];
  const add = (time, source, event, fields = {}) => {
    if (Number.isFinite(time)) rows.push({ time, source, event, ...fields });
  };
  const sentAt = wall(entry?.sentAt) ?? wall(attempt.at);
  const candidate = journal.findLast(row => row.event === 'entry_candidate' && row.symbol === symbol &&
    row.side === attempt.side && wall(row.at) !== null && sentAt - wall(row.at) >= 0 && sentAt - wall(row.at) <= 500);
  if (candidate) {
    add(candidate.bitunixBookTimeMs, 'Bitunix book', attempt.side === 'sell' ? 'Best bid used for entry' : 'Best ask used for entry',
      { bitunix: attempt.touch });
    add(candidate.binanceTradeTimeMs, 'Binance', 'Trigger trade', { binance: attempt.binanceDecisionPrice });
    add(wall(candidate.localSignalAt) ?? wall(candidate.at), 'Bot', 'Signal received', { gapBps: attempt.gapBps });
  }
  add(sentAt, 'Bot', 'Entry dispatched', { bitunix: attempt.requested, quantity: entry?.sentQuote?.quantity,
    detail: entry?.timeInForce ?? (entry?.event === 'ioc_outcome' ? 'IOC' : undefined) });
  add(entry?.browserFetchStartedAtMs, 'Chrome', 'Entry request started');
  if (entry?.orderId && Number.isFinite(entry.ackMs)) {
    add(sentAt + entry.ackMs, 'Bot', 'Entry acknowledged', { precision: 'approximate', detail: entry.ackMs + ' ms after dispatch' });
  }
  for (const row of journal) {
    const time = wall(row.at);
    if (matchingOrder(row)) {
      if (row.event === 'gtc_cancel_dispatch') add(time, 'Bot', 'Cancel sent', { detail: row.dispatchToCancelMs?.toFixed(2) + ' ms after dispatch' });
      if (row.event === 'gtc_cancel_ack') add(time, 'Bot', 'Cancel response', { detail: 'Bitunix code ' + row.code });
      if (['limit_entry_recovery', 'ioc_recovery'].includes(row.event) && row.status) {
        add(time, 'Bot', 'Entry status confirmed', { detail: row.status, quantity: row.filledAmount });
      }
    }
    if (row.positionId === positionId) {
      if (row.event === 'position_confirmed') add(time, 'Bot', 'Position confirmed', { binance: row.binancePriceAtPositionObservation,
        bitunix: row.entryPrice, gapBps: row.fillGapAtPositionObservationBps, quantity: row.quantity });
      if (row.event === 'venue_stop_verified') add(time, 'Bot', 'Bitunix stop verified', { bitunix: row.triggerPrice, detail: 'Mark price trigger' });
      if (row.event === 'close_ack') add(time, 'Bot', 'Close response', { detail: row.ackMs?.toFixed(2) + ' ms HTTP round trip' });
    }
  }
  const closeRequest = close && journal.findLast(row => row.event === 'exit_decision' && row.symbol === symbol &&
    wall(row.at) >= sentAt && wall(row.at) <= wall(close.at));
  if (closeRequest) add(wall(closeRequest.at), 'Bot', 'Exit decided', { bitunix: closeRequest.estimatedExitPrice,
    detail: closeRequest.exitReason?.replaceAll('_', ' ') });
  if (close) add(wall(close.at), 'Bot', 'Close verified', { bitunix: close.closePrice,
    detail: Number.isFinite(close.netUsdt) ? close.netUsdt.toFixed(4) + ' USDT net' : undefined });
  const loggedFills = [entry, ...journal.filter(row => matchingOrder(row) && row.event === 'ioc_recovery')]
    .flatMap(row => row?.fills ?? []);
  return { rows, sentAt, browserAt: entry?.browserFetchStartedAtMs, closeAt: wall(close?.at), loggedFills };
}

function verifiedFills(records, attempt) {
  const values = new Map();
  for (const row of records) {
    const time = timestamp(row.ctime), p = price(row.price), quantity = price(row.amount);
    if (row.dealId && time !== null && p && quantity) values.set(String(row.dealId), { time: second(time), price: p, quantity });
  }
  const fills = [...values.values()];
  const total = fills.reduce((sum, row) => sum + row.quantity, 0);
  return Math.abs(total - attempt.quantity) <= attempt.quantity * 1e-8 ? fills : [];
}

async function binancePrints(symbol, seconds, fetchImpl) {
  return (await Promise.allSettled(seconds.map(async startTime => {
    const query = new URLSearchParams({ symbol, startTime, endTime: startTime + 999, limit: 1000 });
    const response = await fetchImpl('https://fapi.binance.com/fapi/v1/aggTrades?' + query, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw Error('binance_trades_unavailable');
    const rows = await response.json();
    if (!Array.isArray(rows) || rows.length >= 1000 || rows.some(row => row.T < startTime || row.T > startTime + 999 ||
        !Number.isInteger(row.T) || !price(row.p))) throw Error('binance_trade_window_incomplete');
    return rows;
  })));
}

export async function buildPositionTimeline(attempt, journal, { openClient, fetchImpl = fetch, now = Date.now } = {}) {
  const { rows, sentAt, browserAt, closeAt, loggedFills } = positionEvents(attempt, journal);
  let fills = verifiedFills(loggedFills, attempt);
  const notes = [];
  if (!fills.length && attempt.orderId) {
    let client;
    try {
      client = await openClient();
      const result = await client.deals({ symbol: attempt.symbol, pageSize: 50 });
      if (result.status !== 200 || result.body?.code !== 0 || !Array.isArray(result.body.data?.records)) throw Error('bitunix_deals_unavailable');
      fills = verifiedFills(result.body.data.records.filter(row => row.orderId === attempt.orderId && row.symbol === attempt.symbol), attempt);
    } catch { /* The journal timeline remains available if Bitunix lookup fails. */ }
    finally { client?.close(); }
  }
  for (const fill of fills) rows.push({ time: fill.time, precision: 'second', source: 'Bitunix deal',
    event: 'Entry fill reported', bitunix: fill.price, quantity: fill.quantity });
  if (!fills.length) notes.push('Bitunix deal time is unavailable. The timeline shows the bot’s recorded events.');
  else notes.push('Bitunix reports fills to the second. Each fill row covers the full second shown.');
  notes.push('Bitunix quotes appear where the journal recorded them. Binance rows are aggregate trade prints.');
  const start = fills[0]?.time ?? sentAt;
  const windows = new Set();
  if (Number.isFinite(start)) for (const time of [start - 1000, start, start + 1000, ...fills.map(row => row.time)]) {
    windows.add(second(time));
  }
  const expired = Number.isFinite(start) && now() - start >= maxHistoryAge;
  const evidence = expired ? [] : await binancePrints(attempt.symbol, [...windows].slice(0, 8), fetchImpl);
  const prints = evidence.flatMap(result => result.status === 'fulfilled' ? result.value : []);
  const secondsToFills = new Map();
  for (const fill of fills) {
    const group = secondsToFills.get(fill.time) ?? { quantity: 0, value: 0 };
    group.quantity += fill.quantity;
    group.value += fill.quantity * fill.price;
    secondsToFills.set(fill.time, group);
  }
  const fillGaps = [];
  for (const row of prints) {
    const group = secondsToFills.get(second(row.T));
    const priceAtFill = group ? group.value / group.quantity : null;
    const gapBps = priceAtFill && (attempt.side === 'buy' || attempt.side === 'sell')
      ? (attempt.side === 'sell' ? -1 : 1) * 10000 * (Number(row.p) / priceAtFill - 1) : null;
    if (Number.isFinite(gapBps) && (!Number.isFinite(browserAt) || row.T >= Math.floor(browserAt))) fillGaps.push(gapBps);
    rows.push({ time: row.T, source: 'Binance print', event: 'Aggregate trade', binance: Number(row.p), quantity: Number(row.q), gapBps });
  }
  if (expired) notes.push('Binance trade history has expired for this fill.');
  else if (evidence.some(row => row.status === 'rejected')) notes.push('Some Binance trade prints are unavailable.');
  if (fillGaps.length) notes.push('The sampled gap range uses Binance prints in the fill second after the recorded request start when available. It assumes aligned clocks.');
  return { rows: rows.sort((a, b) => a.time - b.time), closeAt, notes, printCount: prints.length,
    gapRange: fillGaps.length ? [Math.min(...fillGaps), Math.max(...fillGaps)] : null,
    complete: (fills.length > 0 && (expired || evidence.every(row => row.status === 'fulfilled'))) || expired };
}

export function createPositionTimelines({ directory, openClient }) {
  const saved = new Map();
  let choices = new Map(), busy = false;
  return {
    update(attempts, journals) {
      choices = new Map(attempts.filter(row => row.flatConfirmed && row.fillPriceVerified && idPattern.test(row.positionId))
        .map(row => [String(row.positionId), { row, journal: journals.get(row.session)?.rows ?? [] }]));
    },
    get(id) {
      const choice = choices.get(id);
      if (!choice) return saved.get(id)?.timeline ?? null;
      return saved.get(id)?.timeline ?? { rows: positionEvents(choice.row, choice.journal).rows, pending: true };
    },
    async poll() {
      if (busy) return;
      const item = [...choices].find(([id]) => (saved.get(id)?.retryAt ?? 0) <= Date.now());
      if (!item) return;
      const [id, { row, journal }] = item;
      busy = true;
      try {
        const path = new URL(id + '.json', directory);
        if (!saved.has(id)) {
          try {
            const timeline = JSON.parse(await readFile(path, 'utf8'));
            if (timeline.complete) {
              saved.set(id, { timeline, retryAt: Infinity });
              return;
            }
          } catch { /* Archive entry absent or incomplete. Rebuild it from the journal. */ }
        }
        const timeline = await buildPositionTimeline(row, journal, { openClient });
        saved.set(id, { timeline, retryAt: timeline.complete ? Infinity : Date.now() + 60000 });
        await mkdir(directory, { recursive: true });
        const temporary = new URL(id + '.tmp', directory);
        await writeFile(temporary, JSON.stringify(timeline));
        await rename(temporary, path);
      } catch (error) {
        saved.set(id, { timeline: { ...positionEvents(row, journal), notes: ['Timeline archive unavailable.'] }, retryAt: Date.now() + 60000 });
        console.error('Position timeline:', error.code ?? error.name);
      } finally { busy = false; }
    },
  };
}
