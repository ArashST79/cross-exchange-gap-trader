# Findings and research backlog

Research notes as of 2026-11-19 UTC. This records what motivated the current implementation, what the saved measurements actually support, and what still needs testing. It is not a claim of profitability. Private raw journals, account data and recordings are deliberately not published with these notes.

## Measured: LBank public books have an approximate rhythm

A saved read-only WebSocket probe ran from **2026-11-18 21:19:16.972 to 21:20:17.042 UTC**. It measured successive received book-message intervals, including messages whose best prices did not change. No book messages were rejected by the probe's validation in these four subscriptions.

| Pair | Accepted book messages | Median interval | 95th percentile | Maximum interval |
|---|---:|---:|---:|---:|
| PIPPINUSDT | 92 | 506 ms | 1,024 ms | 1,052 ms |
| MMTUSDT | 104 | 504 ms | 1,007 ms | 1,023 ms |
| BTCUSDT | 121 | 502 ms | 516 ms | 582 ms |
| BREVUSDT | 103 | 505 ms | 1,007 ms | 1,052 ms |

Interpretation: approximately 500 ms is a useful scheduling estimate; intervals around one second occurred on some symbols. **The observed maximum of 1,052 ms is not a guaranteed upper bound.** It is about 2.1 nominal cycles, not evidence that the exchange can never pause longer. These receipt intervals alone do not distinguish server publication gaps, network delivery delay or local processing delay.

In that probe, PIPPINUSDT's exchange-to-receipt lag had a 5 ms median, 11 ms 95th percentile and 17 ms maximum. That supports distinguishing publication cadence from transit delay in that particular sample; clocks and timestamp semantics still matter.

A separate review matched **28 recorded post-dispatch cycle observations** to their dispatch anchors. The largest anchor-to-next-observed-update interval was **541.770 ms**, on SENTUSDT at 2026-11-19 04:05:00.352–04:05:00.894 UTC. None of those 28 exceeded two estimated cycles. This is a small, order-conditioned sample, not a continuous feed availability study.

## What we learned about interpreting recordings

- A new timestamped book message is a new observation even if the best bid and ask are unchanged. A price-change-only display can make a received update look missing.
- The price-window recorder suppresses fully identical LBank depth payloads. Its displayed gaps therefore cannot establish that no messages arrived. Use raw message telemetry for cadence studies.
- Binance aggregate trades, individual trades and book tickers are different streams. An aggregate-trade observation cannot recover every individual match or prove the exact path between observations. A book trigger is worth comparing, but we have not established a fixed latency saving or better net returns from it.
- Local receipt, exchange event time, signal evaluation, dispatch, request start, ACK, fill observation and cancellation are separate events. ACK is not a fill, and fill observation time is not necessarily execution time. Some trade-history timestamps have only second precision.
- More subscribed coins do not by themselves prove higher latency. Assess event-loop delay, processing queues, quote ages and signal-to-ACK under comparable loads. No controlled before/after latency conclusion is recorded here.
- Binance and LBank prices need not coincide. Spread, contract basis and persistent venue differences can affect the apparent gap. The strategy uses executable sides and prices the limit from LBank's own current book.

## Strategy decisions prompted by those observations

The current policy is specified in [the cycle guide](lbank-cycle.md); the following explains the rationale rather than introducing extra rules.

- Replace fixed short-window jump tests with a Binance move measured from the first LBank cycle baseline, evaluated near the next estimated publication. The current threshold is 80 bps.
- Schedule the initial decision 200 ms before the estimated next public update. This is a configured lead, not a measured guarantee that ACK precedes that update.
- Revalidate from cached fresh quotes immediately before submission, so a retracement can invalidate entry and a continuing move can change the submitted limit without an extra REST round trip.
- Anchor limits to the latest LBank book, allow at most half the cumulative Binance move as concession, and retain at least 30 bps executable gap. This addresses the concern that an old limit may become hard to fill during a fast move; improved fills or profit still need measurement.
- Group retries under one signal. Keep the original Binance baseline for subsequent eligibility and cumulative move calculations, while refreshing the LBank pricing anchor.
- Permit another eligible attempt after an accepted cancel ACK while final reconciliation continues. This is an intentional speed/exposure tradeoff, not proof the earlier order cannot fill.
- Record distributed price snapshots plus raw observations and event markers around each attempt, so visual summaries do not hide the surrounding path. Current capture is one second before to 1.5 seconds after the decision, subject to what the process actually received.

Historical multi-window jump rules and earlier Binance-anchored limit rules are not the current policy. The cycle guide is authoritative for current implementation details.

## Unproven: publication clock versus matching clock

Our working hypothesis was that submitting before an expected LBank public update could improve the chance of participating before the displayed market moves. **We have not established that LBank matches orders only on public updates.** A public snapshot can be delayed, coalesced or unchanged while matching occurs independently. Nor does a later visible price move prove that an earlier order was eligible to fill: queue position, available depth, order arrival and cancellation timing matter.

Do not turn the approximate 500 ms observation into a guaranteed execution clock. The median estimator currently learns intervals from 400–650 ms; skipped/delayed intervals outside that band are not used to lengthen its period. Predictions can therefore be wrong during a pause.

## Investigations to do next

| Priority | Question | Evidence to collect / comparison |
|---|---|---|
| 1 | Can book pauses exceed two cycles, and why? | Record every raw book receipt and exchange timestamp continuously, including identical payloads, subscription state, reconnects and event-loop lag. Report per-symbol interval buckets, p50/p95/p99/max and counts above 1, 1.5 and 2 seconds. Exclude startup/reconnect boundaries from ordinary cadence statistics but report outages separately. |
| 1 | Does public update phase actually help execution? | Compare order arrival proxies, ACK, private fills and cancellations against public update phase. Seek executions between publications. Only perform live comparisons within an explicitly approved experiment; observational timing alone does not establish causation. |
| 1 | Is 200 ms the right lead? | Measure dispatch-to-ACK p50/p95/p99 and target error by symbol/session. Compare candidate leads on fill probability, slippage, fees and realized net P&L, including adverse selection. Do not optimize ACK speed alone. |
| 1 | Are provisional cancel retries creating exposure overlap? | Track accepted cancel ACK to final status, late/partial fills, aggregate exposure and recovery outcome for every attempt. Report cancel-request-to-ACK separately from cancel-request-to-final-confirmation. |
| 2 | Are jump and gap thresholds economically useful? | Compare candidate moves, retained gaps, rejection reasons, submitted orders, fills and net outcomes. Include all eligible opportunities, not only completed trades, and account for fees and missed fills. |
| 2 | Would book-based Binance signals improve on aggregate trades? | Capture both streams simultaneously and compare causal trigger times, quote ages, transient moves and executable outcomes using the same definitions. No fixed 100 ms saving is assumed. |
| 2 | Does monitoring more coins hurt latency? | Compare stable workloads at different subscription counts. Record event-loop delay, handler duration, quote staleness, queue pressure and signal-to-dispatch/ACK percentiles. Separate network/account delays from local processing. |
| 2 | Are venue price differences persistent? | Measure synchronized executable bid/ask gaps by symbol, quote age and market regime; distinguish normal basis from short-lived divergence before considering calibration. |
| 2 | Do mover rotations improve opportunity quality? | Log each 20-minute scan, selected/unselected candidates, actual subscription changes, flat-exposure delays, warm-up time and later opportunity/fill/net-return rates. Do not equate larger mover lists with better returns. |
| 2 | Which exit policy performs better? | Compare timer-only and normal exits with entry conditions, fees, duration, favorable/adverse excursions and close reasons. Keep scheduled random major-pair trades separate from signal-driven positions. |
| 3 | Are dashboard records complete and interpretable? | Reconcile journal order IDs against venue history, label timestamp precision and sampled/carried-forward prices, retain attempt grouping and scroll position, and distinguish ACK, provisional cancel and final fill/cancel states. |

## Evidence discipline

For future results, record the UTC interval, code commit, configuration, symbols, sample size, clock source, missing-data policy and exact metric definition. Publish sanitized aggregate results with enough methodology to reproduce them; keep account credentials and raw private order/account payloads outside Git. Label each conclusion as measured, inferred, configured or untested. Offline tests verify implementation behavior, not matching semantics or trading performance.
