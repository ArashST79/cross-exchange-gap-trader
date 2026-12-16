import { setTimeout as delay } from 'node:timers/promises';

const MAX_NOTIONAL = 20;
const MAX_QUANTITY = 0.005;

async function waitFor(read, predicate, pause, attempts = 190) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const value = await read();
    if (predicate(value)) return value;
    await pause(40);
  }
  throw Error('Timed out waiting for Darkex to report the expected state');
}

const flat = ({ positions, openOrders }) => positions === 0 && openOrders === 0;

export async function executeMicroTest(browser, { price, quantity, mode, pause = delay, report = () => {} }) {
  if (!['cancel', 'round-trip'].includes(mode) || !Number.isSafeInteger(Math.round(price * 100)) ||
    price <= 0 || price !== Number(price.toFixed(2)) || ![0.001, 0.002, 0.003, 0.004, MAX_QUANTITY].includes(quantity) ||
    price * quantity > MAX_NOTIONAL) throw Error('Invalid ETHUSDT micro-test parameters');
  if (!flat(await browser.account())) throw Error('Darkex already has exposure or open orders');
  await waitFor(browser.ready, Boolean, pause);
  await waitFor(browser.tabs, flat, pause);
  const order = { price, quantity };
  try {
    const submittedAt = await browser.submit(order);
    report('submission_clicked');
    const observed = await waitFor(browser.tabs, state => !flat(state), pause);
    if (Number.isFinite(observed.observedAt) && Number.isFinite(submittedAt)) {
      report('order_visible', { latencyMs: observed.observedAt - submittedAt });
    }
    let canceledAt;
    const restingCancel = mode === 'cancel' && observed.positions === 0 && observed.openOrders === 1;
    if (restingCancel) {
      canceledAt = await browser.cancel(order);
      report('cancel_clicked');
    } else {
      const filled = await waitFor(browser.tabs, s => s.positions === 1 && s.openOrders === 0, pause)
        .catch(async error => {
          const state = await browser.tabs();
          if (state.positions === 0 && state.openOrders === 1) {
            canceledAt = await browser.cancel(order);
            await waitFor(browser.tabs, flat, pause);
            if (flat(await browser.account())) {
              report('unfilled_order_canceled_and_flat_verified');
              return null;
            }
          }
          throw error;
        });
      if (!filled) return { result: 'unfilled_canceled' };
      await browser.closeLong(quantity);
      report('market_close_clicked');
    }
    const finalState = await waitFor(browser.tabs, flat, pause);
    if (Number.isFinite(finalState.observedAt) && Number.isFinite(canceledAt)) {
      report('cancellation_visible', { latencyMs: finalState.observedAt - canceledAt });
    }
    if (!flat(await browser.account())) throw Error('Darkex account still reports exposure or open orders');
    report('flat_verified');
    return { result: restingCancel ? 'canceled' : 'closed' };
  } catch (error) {
    throw Error('Darkex lifecycle needs reconciliation in the dedicated Chrome tab before another run. ' +
      error.message, { cause: error });
  }
}
