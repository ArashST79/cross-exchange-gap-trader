# Add an exchange and reuse the dashboard

## Start with public feeds

```sh
npm run exchange -- ./src/bitunix/public-adapter.mjs 60 monitor
npm run exchange -- ./src/bitunix/public-adapter.mjs 60 paper
npm run dashboard
```

[The bundled public Bitunix adapter](../src/bitunix/public-adapter.mjs) demonstrates the interface. A custom adapter is an ES module with a default export:

| Field | Contract |
|---|---|
| `id`, `venue`, `referenceVenue` | Stable lowercase journal ID and display names for the execution and reference venues |
| `discover()` | Return canonical symbols with compatible instruments on both exchanges. Keep the exact venue identifiers and explicit unit conversions in the adapter. |
| `subscribe({ symbols, trade, book, down, signal })` | Start initial feeds and return a cleanup function. Deliver data through the callbacks, invalidate a feed with `down('reference')` or `down('execution')`, and honor the abort signal. |
| `strategy` | Optional overrides for `moveBps`, `minGapBps`, `maxSpreadBps`, and `paperDelayMs`. |

Call `trade(symbol, { id, price, exchangeMs, at })` with a contiguous trade sequence for each symbol. Reset the stream on gaps. Call `book(symbol, { bid, ask, exchangeMs, at, levels: { bids, asks } })` with best-first levels in `[price, baseQuantity]` form. Use exchange milliseconds for `exchangeMs` and `clock()` from [the shared strategy](../src/strategy.mjs) at local receipt. Express both prices as quote currency per base unit. A venue with proprietary lot or contract units must normalize them at the adapter boundary. Leave a timestamp unavailable when the venue cannot supply one rather than substituting a receipt timestamp.

The generic CLI detects and journals signals in monitor mode. Paper mode uses the bundled simulator, including its delayed book walk, fee assumptions and simulator-specific gates. It is useful for adapter verification and is separate from the Bitunix live entry and exit policy.

## Add execution

Use the exported `Strategy` class with your own broker and explicit risk settings or build a venue-specific runner around the same signal and journal model. The [LBank broker](../src/live/lbank-broker.mjs) illustrates the shared strategy interface. The [Bitunix runner](../src/run-bitunix.mjs) illustrates a dedicated GTC lifecycle with timed cancellation and reconciliation.

Implement and test capability checks, `rules`, `account`, `submitIoc`, `reconcile`, `openOrders`, `cancelOrder` and any venue-specific fill lookup. Use exact identifiers and cumulative executed quantities. Verify precision, minimum size, side conventions, partial fills, close behavior, and restart recovery. Write results in base units. Only an account observation can confirm flat. If an order acknowledgment is lost, pause new submissions and reconcile before resuming. Install a separate authenticated live command only after verifying the intended venue semantics. The generic public runner has only monitor and paper modes.

## Feed the dashboard

The local dashboard reads bundled Bitunix journals and `journals/*.jsonl` by default. Point it at any other local directory using `DASHBOARD_JOURNAL_DIR`. It can show multiple venues and filter by venue, session, paper/live mode, time window and pair. It never needs exchange credentials. Start it in a separate process to keep rendering and disk reads out of order dispatch.

The small Node HTTP server incrementally tails complete JSONL lines and publishes a bounded snapshot at `/api/snapshot`. The model maps raw venue events to sessions, signals and orders. The frontend uses HTML, CSS and plain JavaScript with a canvas for the gap chart. Build a different frontend against the same snapshot, or extend the model with another event family. A strategy can run while the dashboard is closed.

A minimal custom journal can use the same JSONL format even when the underlying strategy is implemented in another language:

```jsonl
{"event":"startup","venue":"Example Exchange","referenceVenue":"Reference Exchange","mode":"monitor","symbols":["BTCUSDT"],"moveThresholdBps":60,"minGapBps":70,"at":1795000000000}
{"event":"entry_candidate","symbol":"BTCUSDT","side":"buy","moveBps":80,"gapBps":95,"spreadBps":5,"at":1795000000100}
{"event":"heartbeat","bookUpdates":210,"ordersSubmitted":0,"tradingState":"waiting","at":1795000015000}
```

The event model in [journal-model.mjs](../src/dashboard/journal-model.mjs) maps order outcomes, verified positions, fill timing, exits, and estimated or realized economics. Use the Bitunix-style `ioc_outcome`, `position_confirmed`, `close_verified`, and `summary` rows for a new integration. It also supports the native LBank broker and simulator lifecycle rows. Leave unknown metrics empty, and label paper fills through the paper event family.
