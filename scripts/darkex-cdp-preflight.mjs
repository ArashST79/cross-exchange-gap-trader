import { validPort } from './start.mjs';
import { connectVenue, controlUrl } from '../src/darkex/venue.mjs';
import { orderTier } from '../src/darkex/readiness.mjs';

// Exercise the same signed-in CDP path as the live runner without navigating,
// reloading, changing settings, submitting orders or printing private balances.
const port = validPort(process.env.DARKEX_CDP_PORT ?? 18802);
let venue;
try {
  const symbols = [...new Set(process.argv.slice(2).map(s => s.toUpperCase()))];
  if (!symbols.length) symbols.push('ETHUSDT');
  if (symbols.some(s => !/^[A-Z0-9]+USDT$/.test(s))) throw Error('Expected USDT contract symbols');
  venue = await connectVenue(port);
  console.log('Attached via 127.0.0.1:' + port + ' to ' + controlUrl);
  const [catalog, orders, global] = await Promise.all([
    venue.call('catalog'), venue.call('open'), venue.call('account', { symbol: 'ETHUSDT' }),
  ]);
  const flat = global.positions.length === 0 && !global.openOrders.length && !orders.length;
  const funded = global.available > 0;
  console.log(JSON.stringify({ accountRead: true, flat, funded }));
  if (!flat || !funded) process.exitCode = 1;
  for (const symbol of symbols) {
    if (!catalog.some(t => t.symbol === symbol)) throw Error('Contract missing from Darkex catalog');
    const [account, tiers] = await Promise.all([
      symbol === 'ETHUSDT' ? global : venue.call('account', { symbol }), venue.call('tiers', { symbol }),
    ]);
    const tier = orderTier(account, tiers);
    const reason = tier.reason ?? (tier.defaultLeverage !== 20 ? 'saved_leverage_not_20x' : null);
    const settingsOK = !reason;
    console.log(JSON.stringify({ symbol, savedLeverage: account.leverage, settingsOK, reason }));
    if (!settingsOK) process.exitCode = 1;
  }
} catch (error) {
  console.error('Darkex preflight failed. Check the CDP port, exact ETHUSDT URL and sign-in.');
  if (/^(Keep exactly|Expected USDT|Contract missing|Darkex rejected)/.test(error.message)) console.error(error.message);
  process.exitCode = 1;
} finally {
  venue?.close();
}
