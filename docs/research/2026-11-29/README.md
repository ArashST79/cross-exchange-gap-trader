# Entry selection and Opportunity Hunter experiments

Research date: 2026-11-29. These are test policies, not validated profit forecasts or protection against exchange restrictions. No live account settings were changed by publishing this work.

## Findings

The full exports contain 2,986 orders and 2,347 entries. Four own accounts have usable pre-send context for 831 explicitly non-random entry attempts, of which 166 filled and only eight partially filled. Other accounts without private timing logs are not used for feature-based comparisons.

The comparison below uses the same 416 later-half candidate attempts. It filters historical outcomes while retaining original sizes, fills and exits. It is **not** a market replay or a counterfactual portfolio simulation: skipping one position can change later opportunities, balances and eligibility. Thresholds were explored on this dataset, so the later-half comparison is not untouched validation.

- A, Broad Control, 12 entry attempts/hour: 331 attempts, 64 fills, $1,906.19 historical closed net.
- B, minimum $30,000 displayed liquidity inside the proposed limit, same cap: 131 attempts, 54 fills, $1,736.59 net. 60.4% fewer attempts and 91.1% of A's net retained.
- C, chronological fill-ranking selection, same cap: 139 attempts, 58 fills, $1,811.50 net. 58.0% fewer attempts and 95.0% of A's net retained.
- Uncapped comparison: 416 attempts, 79 fills, $2,138.71 net. Do not confuse this denominator with A.

Net here means matched closed-trade price P&L after trading fees, not settled withdrawals or all funding/cash flows. Results are not normalized for account size. Performance differs by account; neither B nor C won everywhere.

### Interpretation

1. Absolute liquidity is a useful candidate filter independent of account margin. The $30,000 threshold is exploratory, not universal.
2. The size/depth association does not establish that larger orders receive lower matching priority. IOC can partially fill. There are too few partial fills here to resolve this empirically.
3. Other-trader exports had lower fill rate overall (201/897 versus own 451/1450). Fill rate alone is not the objective; profitable executable opportunities per attempt matter.
4. Explicit random entries produced approximately -$128.48 across 82 closed positions. There is no demonstrated benefit from filler trades. All experiment modes disable them.
5. Coin lists and time-of-day filters did not transfer consistently. We do not hard-code an allegedly profitable coin list or promise preferred hours outperform.
6. Fixed +1/+2-second profit estimates are limited by sparse fresh books and whole-second export timestamps. Displayed quotes are not guaranteed executable fills.
7. Withdrawal records and inactivity do not identify exact restriction onset. User-reported eventual restrictions are not causal evidence that one policy avoids them. No restriction-survival claim is made.
8. A fresh experiment is needed. Keep signal, pricing, sizing and exits the same across selection arms, and compare identical candidate streams in shadow first.

The supplied model is trained on all 831 rows for **future shadow evaluation only**. Historical C used previous-day training and a size/depth <=10% fallback until 150 prior observations existed; it did not use this all-data model. Features: size/depth, notional, remaining gap, spread, both quote ages, limit aggressiveness. The model predicts any fill, not profit. Missing features reject. No automatic retraining is implemented.

## Dashboard assignment

Use the shared LBank dashboard's **Account experiment** panel. Choose independently:

- Trading mode A / B / C.
- Opportunity Hunter variation 1 / 2 / 3 / 4.
- Enable experimental modes, save while the runner is stopped, then start through the existing controls.

A and B can send entries when enabled. C is explicitly **recording only**: it evaluates proposed entries and journals scores but cannot send new entries. Existing exposure management remains enabled. Publishing or saving does not start trading.

Assignments are stored in `experiment-profile.json` in that account's `LBANK_RUNTIME_DIR`. Use a separate runtime directory for each account. Do not reuse a runtime while switching browser identities: this feature does not authenticate or bind a venue account UID. Default is disabled; existing manual hours and behavior stay in effect until explicitly enabled.

When enabled, Hunter replaces manual daily hours; the API rejects conflicting manual-hour changes. Profile changes require a stopped dashboard-managed runner. Variation changes after a plan exists are allowed only on the next UTC day, preventing a same-day time-budget reset. Run each runtime with one dashboard/runner owner; external processes must not edit its files concurrently.

## Trading implementation

A adds no liquidity filter. B requires at least $30,000 of displayed order-book notional at or better than the final re-priced limit. Buy: asks <= limit; sell: bids >= limit. It does not widen the limit, require the entire order to fit, or reject partial fills. The current runner supports contract multiplier 1 only; missing/unusable depth is rejected by B/C. Current signal, limit, quantity and exit behavior otherwise stays intact.

All enabled modes disable queued/random major entries and impose a persistent 12-per-rolling-hour entry reservation limit. It counts each locally authorized send before transport, including eventual venue rejection; a subsequent freshness check can abandon a reserved entry, so this conservative counter may exceed actual network sends. Exits, cancels and reconciliation are exempt. Unknown exposure continues to use existing reconciliation/halt rules.

Before submission, mode decisions are journaled; state is durably saved and the quotes/signal age checked again. If persistence took too long or a quote changed, the entry is abandoned instead of sending stale prices. Measure this added disk latency on each VPS before treating the research results as achievable.

## Opportunity Hunter scheduling

All variations use the same adaptive logic with different UTC preferences:

- 1 Asia: 00:00–08:00.
- 2 Europe: 06:00–14:00.
- 3 Americas: 12:00–20:00.
- 4 Pacific: 18:00–02:00, crossing midnight.

Names indicate preferences, not exchange-server locations or known profitable hours.

Each UTC day has 48 half-hour blocks. Sixteen preferred blocks provide eight hours; eight fallback blocks spread through the remaining day provide four additional hours. Starting from the preference start, fallback blocks begin 8 hours later and repeat every two hours, with a variation-specific 0/30/60/90-minute offset. They never overlap that variation's preferred blocks.

At the first evaluation of each block, count qualifying candidate observations over the preceding five minutes. Require at least three observations across two coins to wake; after an active block, two across two coins suffice. A coin contributes at most once per 30 seconds. Observations must come from the existing jump detector, pass the proposed-limit quote checks, have both quote ages <=500 ms, at least $30,000 depth within that proposed limit and at least 32 bps remaining edge (an illustrative 12 bps round-trip fee allowance plus 20 bps buffer). This is a proposed heuristic, **not a calibrated profitability estimate**; it omits uncertain later exit slippage and doesn't assert price convergence.

A strong optional block replaces one future, unprocessed fallback block. If none remains, it can be an extension, limited to eight extra blocks/four hours. No past decision is changed. No order is held while waiting for a block; candidates are freshly re-evaluated normally.

Decisions and budgets persist in `experiment-profile-state.json`. A 30-second heartbeat evaluates boundaries; a signal can also evaluate the current block. Decisions remain fixed for that block. Market collection and signal observation continue during rest. Observations warm up again after restart, but the day's decisions and reservations do not reset. Missing data never wakes an optional block.

**12 planned hours is not a guarantee of 12 actual hours.** Starting mid-day, downtime, late boundary evaluation, unknown account state and safety stops can reduce eligibility. Missed time is not retroactively credited or made up by exceeding 16 planned hours. A 16-hour cap is on scheduled eligibility, not on recording or position management.

There is no cross-VPS coordinator in this version. Preferences and fallback phases differ, but overlap is not minimized globally and duplicate signals are not assigned between accounts. A future coordinator needs a reliable shared account registry and exclusive signal claims; no claim of that functionality is made here.

## Logs and evaluation

`experiment_entry_decision` contains profile, pre-send features, score/filter decision and signal ID. `feed_health` adds profile, schedule plan, block reasons and persistence error. Existing signal journals include candidates rejected for schedule inactivity. Private state/log files are ignored by Git.

Evaluate profit per attempt, filled notional, fill-time edge, rejection/unknown rates and added send latency. Report account/coin/day breakdowns as well as pooled totals. Use fixed prospective test periods; do not tune using tomorrow's outcome or choose only winning accounts. Restriction timing requires confirmed events and cannot be inferred from a quiet log alone.

The repository currently uses IOC gap entries with a 40% move toward Binance and has evolved since the historical dataset. These profiles deliberately do not silently restore the earlier strategy. The historical dollar totals therefore are not forecasts for this code version.
