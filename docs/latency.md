# Latency and verification

Measure each stage with its own clock and name.

| Stage | Definition |
|---|---|
| Binance event → Node dispatch | Binance WebSocket event time to the local final order recheck |
| Local signal → browser fetch | Local signal receipt to Chrome starting its fetch, using the same host's wall clock |
| Browser HTTP round trip | Browser fetch start through reading the response body |
| Dispatch → fill observed | Time until the client can see a deal or verify fill information |
| Venue execution time | Time the matching engine executes the order |

Bitunix deal history in the observed web session recorded whole-second times. An HTTP response and a local WebSocket or polling receipt do not establish the execution millisecond. For a historical timing range, align the venue's reported second with Binance's aggregated trades and state the range and clock assumptions. If Binance traded on both sides of the fill within that window, the sign of the gap at execution can be ambiguous. [Binance aggregate trades](https://developers.binance.com/docs/derivatives/usds-margined-futures/market-data/rest-api/Compressed-Aggregate-Trades-List)

## Observed during development

These are historical measurements from one host and session, not an exchange benchmark or a performance guarantee.

- Across an early sample of 78 IOC submissions, median local signal-to-dispatch was about 7 ms and median HTTP acknowledgment about 82 ms. Four filled. The low fill rate showed why fast transport alone was insufficient.
- On three sampled pairs, Bitunix public depth channels typically updated at roughly 300–320 ms intervals. An order could be sent quickly using an already aging book.
- A small public REST comparison on BREVUSDT showed the REST snapshot matched the next WebSocket frame 18 times, with a median lead of 102 ms in those cases. This does not identify the matching-engine book at order arrival. Adding a serial REST check would itself add request time.
- After warming session headers, a read-only probe measured about 8.6 ms median from Node to Chrome starting its request. This was a browser bridge measurement. No post-change live fill-speed improvement was established by this probe.

## Optimizations in the runner

- Persistent browser CDP connection with session headers prepared on startup account reads. Completion clears CDP timeout handles and the live client does not retain unsolicited browser events.
- With `LBANK_DIRECT_ORDERS=1` order submissions leave from Node instead of the browser; with `LBANK_DIRECT_H2=1` they travel over node:http2 with Chrome-derived TLS suites/curves/signature algorithms, Chrome SETTINGS and a persistent pre-warmed connection, plus client-hint (`sec-ch-ua*`) and fetch-metadata (`sec-fetch-*`) headers read from the signed-in page itself. Queries still use the browser. Node/OpenSSL cannot clone Chrome's exact ClientHello extension order or GREASE, so the handshake remains distinguishable at deep fingerprint level; validate venue acceptance with small orders before relying on the path. The measured dispatch→ACK split is recorded unchanged through the same timing fields.
- Asynchronous ranking in a separate worker, independent feed connections per watchlist group, bounded in-memory market history and a separate dashboard process.
- The final gap check runs just before dispatch. A skipped candidate spends neither venue-request pacing nor the 19.7–20.3 second order-attempt cooldown. The journal records the requested GTC cancel delay, the actual time to send the cancellation, and the venue response.
- Record timing checkpoints and skip reasons in the structured JSONL journal. Market messages are retained briefly in memory. The journal records signals, order lifecycle events and heartbeat counters. It is not a raw tick archive.

## Reproduce an entry-timing investigation

Run the read-only observer against an active live journal filename. It keeps a short rolling public Bitunix depth buffer, samples public REST depth around candidates, and writes a separate trace. It does not need trading credentials or place orders.

```sh
node src/bitunix/check-entry-latency.mjs bitunix-live-YYYY-MM-DDThh-mm-ss-sssZ.jsonl 600
```

For each attempted order, compare the last public book before dispatch, public updates inside the acknowledgment window, the first update after acknowledgment, and the public REST snapshot when available. Check both price and quantity at the limit. Public depth can disagree with what was available to the matching engine at the precise instant of matching. [Bitunix depth stream](https://www.bitunix.com/api-docs/futures/websocket/public/depth%20channel.html) · [Bitunix public REST depth](https://www.bitunix.com/api-docs/futures/market/get_depth.html)
