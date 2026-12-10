# Current Binance gap strategy

Binance USD-M futures supplies the reference price. LBank and Bitbase independently evaluate their supported overlapping futures pairs and trade the execution venue in the direction of the Binance move. Each bot uses its signed-in Chrome session and keeps its own state and order journal.

## Bitbase preset

**Kharaki** uses automatic leverage, a 90% margin budget, a 10% buffer below exchange caps, continuous trading hours while live and a 1–2 second market exit. The dashboard and new trade records identify the preset by name. The jump threshold and entry price weight remain adjustable separately.

## Entry

- The first qualifying Binance move triggers evaluation immediately. Both venues default to 100 basis points within 300 ms. LBank exposes the jump threshold in its dashboard.
- A buy compares the execution venue's ask with Binance's bid. A sell compares the execution venue's bid with Binance's ask. The executable gap must be at least 30 bps. The limit defaults to 40% of the way from the execution quote to the Binance quote. Change that percentage in the dashboard with **Entry limit toward Binance (%)**. The retained gap and venue tick size constrain the limit. For LBank at 1.00 and Binance at 1.10, the unconstrained buy limit is 1.04.
- Regular gap entries use IOC limit orders. The bot reconciles the exact order, including partial fills. LBank can send a fallback cancel if an IOC unexpectedly rests. Bitbase uses private order updates and exact-order REST reconciliation.
- LBank retains its capped margin range. Bitbase uses the smaller of 90% of available margin times leverage and 90% of the lower of the symbol and leverage-tier limits. It rounds down to whole contracts and skips orders below the exchange minimum. The two percentages apply independently. A cap-limited order uses less margin, and a margin-limited order can still use the full 90% budget. There is no local USDT ceiling.
- Bitbase compares each leverage tier’s maximum order value against the margin budget times leverage and the symbol cap. The largest permitted order wins. The bot keeps the current leverage when it already achieves that size, otherwise it prefers the highest leverage among equal choices. While flat and idle, the live runner adjusts at most one setting every two seconds and verifies the result. Recently signalled pairs come first, then the largest increase in order value. Paper mode never changes venue settings.
- A signal uses the current verified leverage and its applicable limit immediately. A successful settings list with no override uses the symbol’s published initial leverage. During an adjustment that symbol is unavailable until confirmed. Stale settings, expired quotes or an unknown leverage cannot authorize an entry.

## Position management

| Policy | LBank | Bitbase |
| --- | --- | --- |
| Fast exit | Reverse gap of 60 bps from minute 1, 30 bps from minute 3, 15 bps from minute 5. Random maximum hold of 10–30 minutes. | Timed market close after 1–2 seconds. |
| Standard exit | Reverse gap of 60 bps from minute 3, 30 bps from minute 5, 15 bps from minute 10. Random maximum hold of 30–60 minutes. | Timed market close after 1–2 seconds. |
| Stop | The loss threshold uses the mean high-to-low range of ten completed Binance one-minute candles, rounded up to a 10 bps step and clamped to 100–400 bps. The fallback is 100 bps. | The timed exit replaces the volatility stop. |
| Idle periods | Toronto-time schedule with a dashboard override until the next scheduled state change. Existing orders and positions continue to be managed. | Always active when live. No scheduled breaks or post-trade cooldown. Only one trade can run at a time, and the previous trade must finish before another entry. |

LBank chooses Fast or Standard with equal probability for each regular gap position, including partial fills. The first confirmed fill observation starts the clock. The runner selects the maximum hold uniformly within the mode's range and records the deadline and stop once. The stop applies immediately and takes priority. Gap exits begin at the first tier and remain eligible at the final threshold until the deadline.

Bitbase draws one hold time from 1,000 to 2,000 ms for each full or partial fill. The timer starts at the exchange’s final order update when it falls between dispatch and local reconciliation. Otherwise it starts at acknowledgement. Bitbase verifies the position and sends a market close at the deadline or as soon as verification permits. It then checks that the position is flat. Network and exchange latency can extend the actual holding time.

LBank retains its plan through in-process recovery. Scheduled major entries retain their separate hold policy. For normal closes LBank sends a reduce-only IOC first, then a reduce-only market close of the verified remainder one second after dispatch. Stops go directly to market.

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
