// Read-only connection/configuration check. Never sets leverage or sends an order.
process.env.CDP_PORT ||= '18800';
const { createLbankAccountTransport } = await import('../src/live/lbank-account-transport.mjs');
const { LbankFuturesBroker } = await import('../src/live/lbank-broker.mjs');
const { classicSettings } = await import('../src/live/lbank-kharaki-settings.mjs');
const transport = await createLbankAccountTransport({ sessionFile: null, directOrders: false, directH2: false });
try {
  await transport.warm();
  const symbols = process.argv.slice(2).length ? process.argv.slice(2) : ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'TRXUSDT'];
  const broker = new LbankFuturesBroker({ transport, journal: async () => {}, volumeMultiple: 1, venueSymbols: new Map(symbols.map(s => [s, s])) });
  const settings = classicSettings(broker);
  const [balance, account] = await Promise.all([transport.marginBalance(), broker.account(symbols[0])]);
  if (!Number.isFinite(balance)) throw Error('balance_unavailable');
  const configs = [];
  for (const symbol of symbols) {
    const row = await settings.refresh(symbol);
    if (!row) throw Error('instrument_settings_unavailable:' + symbol);
    configs.push({ symbol, long: row.long, short: row.short, max: row.max,
      priceTick: row.rules.priceTick, quantityTick: row.rules.volumeTick });
  }
  const fills = await transport.request({ path: '/cfd/query/v1.0/Trade?pageNo=1&pageSize=10' });
  if (fills.code !== 200 || !Array.isArray(fills.data)) throw Error('fill_history_unavailable');
  console.log(JSON.stringify({ verified: true, readOnly: true, engine: transport.engine, balance,
    flat: account.flat, openOrders: account.openOrderCount, fillHistoryRows: fills.data.length, configs }));
} catch (error) {
  console.error(JSON.stringify({ verified: false, reason: error.message }));
  process.exitCode = 1;
} finally { await transport.close(); }
