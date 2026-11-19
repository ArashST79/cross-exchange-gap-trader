# LBank cycle strategy

This describes the current multi-symbol LBank implementation in `src/run-lbank-cycle.mjs`. It is separate from the older guarded BTC micro-test and the Bitunix strategy. All examples use UTC; local receipt timestamps and exchange timestamps are distinct clock domains.

See [findings and research backlog](findings-and-research.md) for the measured cadence sample, the reasoning behind these choices, and questions that remain unverified.

## Signal and fixed baseline

1. Every newly timestamped, validated LBank book message starts a cycle for that symbol, even when its best bid/ask prices are unchanged.
2. Save the latest Binance aggregate-trade price already known at that received update. This is the first cycle baseline `B0`; no future price is used. A stale/missing baseline produces no initial signal.
3. Estimate the next public update using that symbol’s recent intervals (median of up to 20 intervals in the 400–650 ms range; 500 ms fallback until warmed).
4. Evaluate at the predicted next update **minus 200 ms**. With a 500 ms cycle this measures roughly 300 ms, not a fixed trade-time window. A move that exceeded the threshold earlier but retraced before the decision is not an initial signal.
5. Compute `moveBps = (BinanceDecisionPrice / B0 - 1) × 10000`. At least +80 bps gives a long candidate; at most −80 bps gives a short candidate. The old 80/100, 120/200 and 160/300 rules are historical only in this live mode.
6. Normal exposure, quote, gap, balance and cooldown checks still apply. The runner permits one active execution/management chain across symbols, a 20 s attempt spacing and 60 s close/pair cooldowns.

The decision is scheduled at the cutoff. Journaling, local preparation, timer jitter and request delivery add delay before actual submission. Cycle-mode preparation may proceed up to 50 ms after the target; excessively late/missed cycles are skipped. The dashboard records target error; exact server arrival or matching time is not guaranteed.

## Executable gap and LBank limit pricing

A short requires `(LBankBid / BinanceAsk − 1) × 10000 ≥ 30`. A long requires `(BinanceBid / LBankAsk − 1) × 10000 ≥ 30`. These use opposite executable book sides, not the last trade or mark price.

The maximum concession is half the absolute Binance move from `B0`. The actual limit remains anchored to the newest LBank quote:

- Short: lower than/equal to the current LBank bid, but no lower than `BinanceAsk × 1.003`.
- Long: higher than/equal to the current LBank ask, but no higher than `BinanceBid / 1.003`.

Tick rounding preserves the retained gap and permitted concession; if no valid marketable tick exists the entry is skipped. Quantity is rounded down and rechecked against notional, contract multiplier, minimum order size, and venue limits. Final repricing uses cached streams rather than an extra REST request.

Example: first-cycle Binance baseline 100, current Binance 98 → a 200 bps downward move. The short can concede up to 100 bps **from the latest LBank bid**, further constrained to preserve the 30 bps gap. The original baseline stays 100 for the entire retry chain; the LBank anchor is refreshed.

## Cancellation and up to three attempts

The initial entry is an ordinary limit with cancellation emulating IOC; it is not a guaranteed-fill order or native IOC. Once the targeted next public update arrives, request cancellation with a 5 ms polling interval. If no update is observed, the fallback is predicted update +50 ms. If the order ACK/ID arrives later, cancellation must wait for that ID. The old ~800 ms entry grace does not apply to this cycle path.

**An accepted cancel ACK permits preparing the next eligible cycle without waiting for final reconciliation.** Final status, fills and account reads continue in the background. This is an explicit timing tradeoff: accepted cancellation does not prove the order is canceled or unfilled. Late/partial fills can create overlapping exposure. A detected fill or unresolved audit blocks subsequent sends; all pending audits remain owned by the controller and are settled or escalated to exposure management before the chain is released. Rejected/unknown cancellation is not permission to retry.

There are at most **three submitted attempts**, within a 15 s retry-selection budget. Each retry waits for the next usable cycle decision, compares that decision’s Binance price to **the original `B0`**, and requires at least 80 bps remaining in the original direction plus the minimum gap. It does not require a new 80 bps move from the latest cycle baseline. It does not automatically reverse direction. Every retry recalculates the concession from this total move and anchors its limit to the current LBank book.

Account/API delays or a missed decision can prevent reaching the immediately following cycle. Failed eligibility or a detected fill ends the chain. Retries share one signal ID; individual client/order IDs and actual outcomes are retained.

## Sizing, universe and exits

- 35 validated saved pairs plus up to 15 gainers and 15 losers, with scheduled majors added when needed. Supported contracts require multiplier 1. The scan ranks absolute 24-hour change weighted by quote volume, with a minimum-volume filter; the lists are not simply the top raw percentage movers.
- Refresh/rank every 20 minutes; subscription rotation waits for exposure to be flat and validates rules/leverage. Expired mover scans are not used.
- Draw 60–90% of the current margin balance at 20× sizing leverage, capped at 500 USDT margin. The legacy fallback draws 100–500 USDT if the normal lower bound exceeds the cap. Instrument limits can shrink quantity. Startup sets leverage on eligible symbols; account state remains authoritative. Refresh balance after confirmed closes; a failed balance refresh blocks fresh entries.
- Randomly assign half of regular positions to a 10–30 s timer-only exit. The draw is per position, not a fixed half of the coin list. This group bypasses stop/reverse-gap exits. Actual completion can exceed the timer because quotes, requests and reconciliation take time.
- Other regular positions retain the 5–20 minute maximum hold, 100 bps net-notional stop, and standard/late reverse-gap policy. Standard: 60 bps reverse gap after 10 s, decreasing to 15 bps after 10 min. Late: gap exit only after 10 min at 15 bps. Fees/depth affect the stop calculation. The hold clock starts from first confirmed fill observation; recovered fills may lack authoritative millisecond execution timestamps.
- Scheduled BTC/ETH/SOL entries remain independent: random time in each fixed UTC two-hour window, random pair/direction, market or marketable IOC, 10–20 minute hold and the separate stop. They do not require a jump/gap. Slot claims are persisted before submission to avoid replay on restart.

## Runtime and startup

Use Node 22.18+. No npm dependencies are required. Supply `CDP_HOST`, `CDP_PORT`, `LBANK_WEB_SIGNING_KEY_B64` and a signed-in LBank futures browser tab locally. Browser signing material is not an ordinary exchange developer API secret. The [legacy deployment value](legacy-web-signing.md) is published at the owner's request, with current validity and account portability unverified; it is not automatically loaded. Keep the debugging endpoint bound to loopback and keep the browser profile private.

`node --env-file=.env scripts/run-lbank-cycle.mjs` requires `LBANK_ENABLE_LIVE=1`, creates the runtime directory and imports the cycle runner. Startup verifies no positions/open orders, refreshes balance, validates the supported universe, and warms instrument rules before receiving signals. It grants submission/cancellation/leverage actions for that run; the older authorization-file micro-test is a different entry point. Never use the example file as a claim that the strategy is safe or profitable.

A `lbank-live.pause` file in the runtime directory blocks **startup only**; creating it is not a runtime emergency close. A `live-rotation.request` file requests a refresh. Do not force-kill the only process managing an open position. Changing a strategy file does not reload the running process: deploy/restart only after verifying flat exposure and no open orders.

## Dashboard and recordings

Start `node --env-file=.env src/dashboard/dashboard.mjs` and open `http://127.0.0.1:18793/`. Set `DASHBOARD_JOURNAL_DIR` to the runtime directory. The server binds to loopback and reads journals; it does not submit orders. The existing Bitunix archive endpoints and statistics are preserved.

Orders are grouped by signal into one row and one shared detail panel. Each attempt includes its actual submitted limit, fill/cancel status, timings, and its own recording. A cancel ACK awaiting audit is explicitly distinct from a final cancellation.

Record every received Binance aggregate-trade update and changed LBank depth snapshot from **1 s before to 1.5 s after** the initial decision or retry decision. This is all data received on these streams, not every individual exchange match. The default price view distributes observations through time, adds extrema and LBank changes, and marks baseline/signal/sent/ACK events; raw records remain expandable. Repeated prices are carried forward with quote ages and are never presented as fresh observations. Fully identical LBank depth payloads can be suppressed. Old recordings cannot be retroactively extended.

Cycle telemetry records predicted and observed next public updates, dispatch lead, wait, and target error. ACK means acceptance; millisecond fill observations are not necessarily millisecond executions. A trade-history timestamp known only to the second is labeled accordingly. Read-only diagnostic logs are excluded from trading-session selection, and cold dashboard startup reads enough history to retain orders before large health entries.

## Verification

`npm test` runs the existing venue tests and the cycle regression suite. The latter exercises cutoff-only signals, causal baselines, fixed 200 ms timing, original-baseline retries, LBank-anchored limits, retained gap/tick constraints, and cancel-ACK/background-audit behavior. Tests are offline and do not submit orders. They establish code behavior, not exchange matching semantics or profitability.
