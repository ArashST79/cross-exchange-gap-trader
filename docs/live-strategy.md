# Current Binance gap strategy

Binance USD-M futures supplies the reference price. LBank and Bitbase independently evaluate their supported overlapping futures pairs and trade the execution venue in the direction of the Binance move. Each bot uses its signed-in Chrome session and keeps its own state and order journal.

## Entry

- The first qualifying Binance move triggers evaluation immediately. Both venues default to 100 basis points within 300 ms. LBank exposes the jump threshold in its dashboard.
- A buy compares the execution venue's ask with Binance's bid. A sell compares the execution venue's bid with Binance's ask. The executable gap must be at least 30 bps. The limit defaults to 40% of the way from the execution quote to the Binance quote. On LBank, change that percentage in the dashboard with **Entry limit toward Binance (%)**. The limit and is constrained by the retained gap and venue tick size. For LBank at 1.00 and Binance at 1.10, the unconstrained buy limit is 1.04.
- Regular gap entries use IOC limit orders. The bot reconciles the exact order, including partial fills. LBank can send a fallback cancel if an IOC unexpectedly rests. Bitbase uses private order updates and exact-order REST reconciliation.
- Both venues size against available margin, with a randomized 60–90% target subject to the strategy cap and venue contract rules. LBank normally sizes regular entries at 20× subject to venue limits. Bitbase reads the contract's configured leverage.

## Position management

| Policy | LBank | Bitbase |
| --- | --- | --- |
| Fast exit | No gap exit before 1 minute; 60 bps from 1 minute, 30 bps from 3 minutes, 15 bps from 5 minutes. Random maximum hold of 10–30 minutes. | Reverse gap of 15 bps after 10 seconds, or a 60-second hold limit |
| Standard exit | No gap exit before 3 minutes; 60 bps from 3 minutes, 30 bps from 5 minutes, 15 bps from 10 minutes. Random maximum hold of 30–60 minutes. | Fast exit only |
| Stop | Reduce-only market exit. The loss threshold uses the mean high-to-low range of ten completed Binance one-minute candles, rounded up to a 10 bps step and clamped to 100–400 bps. The fallback is 100 bps. | 100 bps stop under the fast policy. The runner uses the venue's market close and verifies the position. |
| Idle periods | Toronto-time schedule with a dashboard override until the next scheduled state change. Existing orders and positions continue to be managed. | Dashboard-managed live control |

For regular LBank gap positions, Fast and Standard are selected with equal probability. The maximum hold is drawn uniformly once per position and retained through in-process recovery; the clock starts at the first confirmed fill observation. Gap checks continue after the final tier until the deadline. The stop applies immediately, even before the first gap tier, and takes priority over both gaps and the deadline when a usable quote is available. The watch-level loss annotation never suppresses these exits. Scheduled major entries retain their separate hold policy.

Normal closes send a reduce-only IOC first, then a reduce-only market close of the verified remainder one second after dispatch. Stops go directly to market. As before, evaluating an exit requires a usable LBank quote; a feed outage can delay the decision.

LBank applies randomized cooldowns after attempts and verified closes. Its position reconciliation can identify a verified manual close and record it in the dashboard.

## Changing trading mode and schedule while running

Before using **Restart** or **Restart Project** on an active LBank runner, verify in LBank that the account has no positions or open orders. For a normal restart, the runner finishes its current work and the replacement uses the operator's flat check instead of running a separate flat check at shutdown and startup. If the runner has an unresolved order or exposure, its existing reconciliation still applies. A fresh **Start** and a normal **Stop** still verify account state with LBank.

The dashboard's **Apply live** control can switch trading modes A/B/C, change Hunter variations 1–4, and enable or disable experimental scheduling while the runner is ready. Disabling experiments restores the saved manual hours; those hours can then be edited live. Applying settings does not restart the runner or close a position. Existing positions retain their selected exit plans, and orders already dispatched continue to be reconciled.

New entries pause briefly while the profile and Hunter state are saved. An entry prepared under a different profile revision is rejected before submission. The rolling experimental order cap, spent Hunter blocks, and recent opportunity observations are preserved, including across disable/enable changes. A persistence failure blocks new entries and reports an error; exit management continues.

**Reset Hunter usage** rebuilds today's schedule for the selected Hunter variation and evaluates the current block immediately. Use it while Hunter is enabled and the runner is ready. The reset keeps the rolling order cap, recent opportunities, and existing exit plans.

## BTC, ETH and SOL entries

Accepted regular gap orders advance the major-entry counter. Reaching the target queues a major entry after a random delay of two to four minutes, subject to the runner's entry guards. LBank defaults to 10 regular orders. Its dashboard changes that target; LBank retains the venue's existing contract leverage and uses a 20× sizing assumption. Bitbase uses a target of 20. The scheduled Bitbase entry uses a price-capped resting limit with explicit cancellation and reconciliation.

## Order timeline

The dashboard shows order outcomes and skip reasons when recorded, plus dispatch, acknowledgement, fill price and fill time when available from the venue. The captured-gap estimate uses the average verified fill price and the Binance price observed at order acknowledgement. Acknowledgement timing and exchange-reported fill timing are recorded separately. The journal and captured price windows provide the underlying evidence.
