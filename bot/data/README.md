# Saved trading data snapshot — 2026-11-19

This archive contains 341 sanitized data files plus this guide and a checksum manifest. Snapshot time: 2026-11-19 05:21 UTC. Data files total 60,352,900 bytes before compression; the included journals contain sessions beginning November 18. This is a frozen snapshot, not a live feed or a complete exchange/account history.

## Contents

- journals/: 28 trading and diagnostic JSONL journals, including order lifecycle, signals, quote snapshots, ACK/cancel/fill observations, feed health, mover scans and shadow comparisons. Each nonempty line is a JSON object. Different sessions can use different strategy revisions; do not pool results as if the strategy were unchanged.
- price-windows/: 191 saved JSON windows around signal/attempt decisions, with received Binance observations, changed LBank books and event markers. Some older windows use shorter capture tails. Repeated identical LBank books may be suppressed. These are not continuous millisecond price feeds.
- reference/: saved universe validation, scheduling state and final run summary. These describe the historical snapshot, not current live state.
- historical-binance-extracts/: 114 CSV files generated for earlier order windows. Columns include UTC, epoch milliseconds, price, quantity, aggregate trade IDs and maker side. These were historical Binance API extracts, not proof of the bot's live receipt time. Some ranges overlap and can duplicate trades; deduplicate by symbol and aggregateTradeId.
- historical-price-excerpts/: five earlier focused BREV/MMT excerpts and source notes. They overlap other material and are retained for context.
- research/: the four-symbol read-only LBank feed probe used in the findings document.
- manifest.json: snapshot time, file count, redaction count, uncompressed sizes and SHA-256 checksums for every data file. The manifest and this guide are not included in the 341-file count.

## Privacy transformations

Credentials, authorization/approval information, account identity fields, account balances and local administrator paths are redacted where present. Venue order IDs, client order IDs and fill IDs are replaced with deterministic SHA-256-derived labels so links can still be followed across records. Signal IDs and public market trade IDs are retained. Trade sizes, margin allocations, prices, timing, outcomes and any recorded P&L remain available for the requested research publication. Raw private originals remain on the source machine; this archive is not an account-restoration or reconciliation export for use against the exchange.

## Reading time and results

UTC and epoch timestamps are retained. Local receipt time, exchange event time, dispatch, ACK and observed fill time are distinct; clock domains must not be mixed. Some venue execution timestamps have only second precision. ACK is not a fill and accepted cancellation is not final cancellation. Missing observations do not imply unchanged prices. A displayed 500 ms rhythm is an observed publication estimate, not a verified matching clock. Failed/empty sessions and diagnostic records are included; data presence does not mean a trade opened.

See the repository's docs/lbank-cycle.md for the latest published implementation and docs/findings-and-research.md for measurements and outstanding investigations. Not every historical file was produced by that latest implementation. No out-of-sample profitability conclusion is established by this dataset.
