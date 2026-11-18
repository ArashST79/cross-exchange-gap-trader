# Strategy and execution rules

The common model uses two independently timestamped streams. Detect a short-window move on the reference venue, compare it with executable prices on the second venue, and measure how much of that difference survives entry and exit. Order semantics, position sizes, fees and exit thresholds belong to the execution adapter. The settings below describe the Bitunix implementation. [LBank has its own configuration](lbank.md).

## Universe and inputs

The runner starts from [the saved symbols](../src/saved-pairs.json). It checks both exchanges' current USDT perpetual listings and Bitunix contract precision, minimum size, maximum limit volume, and trading status. In continuous mode it adds up to ten positive and ten negative 24-hour movers from Binance, refreshed hourly. Ten more contracts are ranked by absolute close-to-close change over the latest ten completed one-minute intervals, refreshed every ten minutes. The sets are deduplicated. Ranking runs in a worker. The saved, daily-mover and short-window feeds use their own WebSocket connections. Membership changes wait for an idle lifecycle, and new pairs need fresh data and verified leverage before entry.

## Signal and order price

1. Use Binance futures aggregate trades. A move of at least 60 basis points in a 100 ms exchange-time window produces a buy or sell signal. A Binance aggregate-trade ID gap resets the short move window. The same pair has a two-second signal cooldown.
2. Compare the Binance last price with the executable Bitunix touch. For a buy, use the ask and calculate `10,000 × (Binance / ask − 1)`. For a sell, use the bid and calculate `10,000 × (1 − Binance / bid)`. Require at least 100 bps, valid uncrossed books, and current exchange and local receipt timestamps.
3. Require Bitunix spread at or below about one quarter of the absolute Binance move, rounded in bps and bounded by 15 and 30 bps. For entry, local age on both venues is at most 500 ms, the Binance trade may be no more than 1,000 ms old, and the Bitunix book no more than 750 ms old. Reject a signal older than 500 ms at dispatch.
4. Set the Bitunix limit halfway between Binance and the Bitunix ask for a buy or bid for a sell. Round a buy down and a sell up to the supported precision. Reject if the rounded order is no longer marketable or the displayed depth within the limit cannot cover the proposed size.
5. Recompute the plan immediately before dispatch. A skip sends no order and spends no order-attempt cooldown. A sent order starts an independently randomized 19.7–20.3 second cooldown.

A Binance last of 101.00 and a Bitunix ask of 100.00 set the GTC buy limit at 100.50. Any remainder can rest at 100.50 until cancellation. A sell has a corresponding price floor. This runner opens exposure only on Bitunix.

## Sizing and settlement

In continuous mode the runner draws a target uniformly from 70–100% of available USDT margin and multiplies it by the contract's verified leverage at or below 10×. It checks single, long, short and general leverage settings. The current configuration has no fixed USDT notional cap. It still rounds down to exchange quantity precision and respects contract sizes and visible depth. Short sizing uses the displayed bid so the proposed quantity stays within its size budget at that reference. Exchange fills, fees and available balance may differ from these estimates. After each verified close, the runner reads Bitunix's available USDT and waits for that read to succeed before allowing another entry. It draws the next margin amount from the refreshed balance.

Each dispatched GTC order gets an independent, uniform cancel timer of 700–1,300 ms. When the timer expires, the bot requests cancellation by venue order ID if the order remains unresolved. It keeps new entries blocked until it verifies the final status and cumulative executed quantity. It manages any confirmed fill, including a fill that races the cancellation. A browser command still queued at the deadline expires before fetch. The timer runs on the host, so request delays or a disconnect can let a GTC remain open longer. The runner keeps checking an unknown outcome without resubmitting the entry.

## Exit

The runner attaches a Bitunix market stop with a mark-price trigger to each entry. It calculates the 150 bps loss threshold using the worst allowed limit fill price and estimated fees of 6 bps per side. A better entry fill can make the stop trigger sooner. Once the order fills, the runner checks that Bitunix registered protection for the position. If protection remains unverified, it attempts to close the position and stops new entries. The market exit can slip. [Bitunix stop-loss documentation](https://www.bitunix.com/hub/helpcenter/article/how-to-set-up-take-profit-and-stop-loss-on-bitunix-web?id=76)

The first confirmed fill observation starts the holding clock. A software backup also triggers on an estimated loss of 150 bps including fees, using executable Bitunix depth. A position may hit the stop before the normal minimum hold. The position-scoped close uses the exact Bitunix position ID and is followed by fresh account checks. Actual transaction fees and realized P&L come from position history when available.

For a reverse-gap exit, compare bid with bid on a long and ask with ask on a short. The threshold is 60 bps through the first ten minutes and 15 bps thereafter. A random draw gives half the trades a 10-second minimum before a reverse-gap exit and the other half a ten-minute gate. The independently drawn maximum hold ranges from 5 to 20 minutes, skewed toward the longer end. A verified close starts an independently randomized 59.7–60.3 second cooldown.

## Accounting

The dispatch gap uses Bitunix's executable bid or ask, so entry spread is reflected. Retained gap substitutes the actual Bitunix entry fill price for that touch while holding the Binance dispatch reference fixed. Its basis-point figure is relative to the fill price. The percentage retained divides the signed fill-to-reference price difference by the signed touch-to-reference price difference, using the same reference in both. Fee costs, exit slippage, estimated exit-book spread and depth cost, and realized P&L are tracked separately. A high retained gap can coexist with a realized loss because the strategy holds one unhedged Bitunix position and exit prices can move.

## Scheduled Bitunix entries

The optional `node src/run-bitunix.mjs --live-all --scheduled` mode adds a second entry source to the gap runner. Both share one exclusive lifecycle. A scheduled slot waits for a flat, idle account, including the ordinary cooldowns. A pending entry or open position from either strategy blocks the other.

The runner persists one random time per fixed two-hour UTC window, saves the trade draw, and consumes the slot before order dispatch. An expired slot is skipped. A restart cannot retry a consumed slot. The draw chooses an eligible BTCUSDT, ETHUSDT or SOLUSDT contract whose Bitunix leverage settings verify at 20×. Gap entries keep their 10× ceiling. The runner reads the configured leverage and leaves account leverage settings to the operator.

The draw uses 60–90% of the latest available margin at 20×, subject to contract size limits. It chooses either direction and either a market entry or an IOC with equal probability. IOC pricing is capped at 50 bps through the fresh executable quote and requires enough visible depth at that price. The fill has a 10–20 minute hold target and a 100 bps software stop based on estimated net loss. The entry also requests a verified Bitunix mark-price stop and the runner refreshes available margin after a verified close. The dashboard shows the slot and separates scheduled entries from gap entries.
