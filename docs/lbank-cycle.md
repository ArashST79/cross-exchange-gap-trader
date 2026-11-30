# LBank cycle strategy

This page preserves an earlier multi-symbol LBank strategy revision. For live entry, exits and dashboard controls, see the [current strategy](live-strategy.md). It is separate from the older guarded BTC micro-test and the Bitunix strategy. All examples use UTC; local receipt timestamps and exchange timestamps are distinct clock domains.

See [findings and research backlog](findings-and-research.md) for the measured cadence sample, the reasoning behind these choices, and questions that remain unverified.

## Confirmed Binance jump

A move of at least 80 bps from a Binance aggregate-trade baseline in the last 300 ms starts a candidate. The move must hold for two distinct Binance trade timestamps. A retrace below 80 bps or expiry of the baseline clears the candidate. Send as soon as the move is confirmed and the live executable gap qualifies. The runner compares the latest books and skips a candidate that retraces during order preparation.

There is no additional confirmation timer. The runner permits one active execution or management chain across symbols. Both gap and queued major orders obey a randomized 14–26 second submission cooldown and 42–78 second cooldowns after a verified close, including recovery closes. The runner draws each duration once when its cooldown starts.
## Executable gap and LBank limit pricing

A short requires `(LBankBid / BinanceAsk − 1) × 10000 ≥ 30`. A long requires `(BinanceBid / LBankAsk − 1) × 10000 ≥ 30`. These use opposite executable book sides, not the last trade or mark price.

The maximum concession is half the absolute Binance move from `B0`. The actual limit remains anchored to the newest LBank quote:

- Short: lower than/equal to the current LBank bid, but no lower than `BinanceAsk × 1.003`.
- Long: higher than/equal to the current LBank ask, but no higher than `BinanceBid / 1.003`.

Tick rounding preserves the retained gap and permitted concession; if no valid marketable tick exists the entry is skipped. Quantity is rounded down and rechecked against notional, contract multiplier, minimum order size, and venue limits. Final repricing uses cached streams rather than an extra REST request.

Example: Binance baseline 100, current Binance 98 → a 200 bps downward move. The short can concede up to 100 bps **from the latest LBank bid**, further constrained to preserve the 30 bps gap.

## Single entry and cancellation

Each confirmed signal can submit one order immediately. Retries in later LBank book cycles are disabled.

The runner targets cancellation of any unfilled remainder 1,000 ms after local dispatch. A late order acknowledgment or transport delay can push cancellation outside the 800–1,200 ms target band. A confirmed full fill skips cancellation. After a cancel request, the runner reconciles final order state and manages recorded fills before releasing the account for another entry.
## Sizing, universe and exits

- New entries are allowed daily during these Toronto local hours: midnight–2 AM, 3–5 AM, noon–2 PM, 3–5 PM, 6–7 PM, 8–9 PM, and 10–11 PM. Idle hours pause both gap and BTC/ETH/SOL entries. The feeds, recording, and position management remain active.
- The dashboard can switch entries to Active or Idle immediately. A manual setting ends after the next scheduled block of that same state. Use Follow schedule to revert sooner.
- While managing a position, the bot checks for an external close every 10 seconds. A verified flat account with zero open orders is labeled Manually closed if the bot did not attempt an exit. The regular post-close cooldown applies.

- Evaluate all validated Binance/LBank USDT perpetual matches with contract multiplier 1. Orders require verified leverage and instrument rules. The mover ranking is informational.
- Refresh the matched catalog every 20 minutes. Subscription changes wait for flat exposure and validate rules and leverage for newly added pairs.
- Warm contract rules at startup and refresh them while idle. The idle runner also verifies account exposure in the background. Entry preflight reads the local results and skips a signal if the verification is stale or missing.
- Draw 60–90% of the current margin balance at 20× sizing leverage, capped at 500 USDT margin. The legacy fallback draws 100–500 USDT if the normal lower bound exceeds the cap. Instrument limits can shrink quantity. Startup sets leverage on eligible symbols; account state remains authoritative. Refresh balance after confirmed closes; a failed balance refresh blocks fresh entries.
- Regular gap positions use a 100 bps net-notional stop and draw one of two exit modes. Standard mode uses a 5–20 minute maximum hold and a 60 bps reverse gap after 10 seconds, dropping to 15 bps after 10 minutes. Short-hold mode accepts a 15 bps reverse gap after 10 seconds and targets a close at one minute. Fees and depth affect the stop calculation. The hold clock starts from the first confirmed fill observation.
- Stop-loss exits use a reduce-only market order for the verified remaining position. If a reverse-gap or time-based limit is in recovery and the price crosses the stop, the next recovery attempt uses a market order. Market orders can slip or partially fill, so the runner verifies the result before sending another close.
- Every six venue-acknowledged gap entry orders queue one BTC/ETH/SOL entry, including accepted orders that later cancel or fill. The entry becomes due 2–4 minutes after the sixth acknowledgment and waits for verified flat exposure and normal eligibility. It uses a random pair, direction, and market or marketable IOC order, with a 5–15 minute target hold and the existing stop. The first run with the six-order policy clears the old four-order count and queue. Progress persists across later restarts.

## Runtime and startup

Use Node 22.18+. No npm dependencies are required. Supply `CDP_HOST`, `CDP_PORT`, `LBANK_WEB_SIGNING_KEY_B64` and a signed-in LBank futures browser tab locally. The shared browser signing value is included in `.env.example`; it is separate from an exchange developer API secret and does not replace your signed-in browser session. Keep the debugging endpoint bound to loopback and keep the browser profile private.

`node --env-file=.env scripts/run-lbank-cycle.mjs` requires `LBANK_ENABLE_LIVE=1`, creates the runtime directory and imports the cycle runner. Startup verifies no positions/open orders, refreshes balance, validates the supported universe, and warms instrument rules before receiving signals. It grants submission/cancellation/leverage actions for that run; the older authorization-file micro-test is a different entry point. Never use the example file as a claim that the strategy is safe or profitable.

Optionally set `LBANK_DIRECT_ORDERS=1` so order submissions leave directly from Node with a signing session refreshed from the signed-in browser; `LBANK_DIRECT_H2=1` additionally routes them over node:http2 with Chrome-derived TLS options, client-hint and fetch-metadata headers, and a persistent pre-warmed connection. Queries keep using the browser either way. Test each mode with small orders and watch for new rejection codes or session invalidation before relying on it.

A `lbank-live.pause` file in the runtime directory blocks **startup only**; creating it is not a runtime emergency close. A `live-rotation.request` file requests a refresh. Do not force-kill the only process managing an open position. Changing a strategy file does not reload the running process: deploy/restart only after verifying flat exposure and no open orders.

## Dashboard and recordings

The live runner also records public data for every compatible Binance/LBank USDT perpetual pair in the matched catalog. Each one-second batch stores the latest Binance best bid/ask and aggregate trade and the latest LBank best bid/ask received during that batch. Batches are written to hourly gzip JSONL files under `market-capture/` in the runtime directory. Pairs outside the trading universe are capture-only. The heartbeat reports the subscribed pair count, recorded samples, and samples dropped due to write backpressure.

Start `node --env-file=.env src/dashboard/dashboard.mjs` and open `http://127.0.0.1:8793/`. Set `DASHBOARD_JOURNAL_DIR` to the runtime directory. The server binds to loopback and reads journals. Set `DASHBOARD_ALLOW_LBANK_START=1` and configure the runner credentials locally to enable its Start, Stop, and Restart controls. The existing Bitunix archive endpoints and statistics are preserved.

Orders are grouped by signal into one row and one shared detail panel. Each attempt includes its actual submitted limit, fill/cancel status, timings, and its own recording. A cancel ACK awaiting audit is explicitly distinct from a final cancellation.

Record every received Binance aggregate-trade update and changed LBank depth snapshot from **1 s before to 1.5 s after** the initial decision or retry decision. This is all data received on these streams, not every individual exchange match. The default price view distributes observations through time, adds extrema and LBank changes, and marks baseline/signal/sent/ACK events; raw records remain expandable. Repeated prices are carried forward with quote ages and are never presented as fresh observations. Fully identical LBank depth payloads can be suppressed. Old recordings cannot be retroactively extended.

Cycle telemetry records predicted and observed next public updates, dispatch lead, wait, and target error. ACK means acceptance; millisecond fill observations are not necessarily millisecond executions. A trade-history timestamp known only to the second is labeled accordingly. Read-only diagnostic logs are excluded from trading-session selection, and cold dashboard startup reads enough history to retain orders before large health entries.

## Verification

`npm test` runs the existing venue tests and the cycle regression suite. The latter exercises cutoff-only signals, causal baselines, fixed 200 ms timing, original-baseline retries, LBank-anchored limits, retained gap/tick constraints, and cancel-ACK/background-audit behavior. Tests are offline and do not submit orders. They establish code behavior, not exchange matching semantics or profitability.
