# Cross-Exchange Gap Trader

Node.js strategy runners and a local execution dashboard for Binance → LBank and Binance → Bitunix. This branch includes the current LBank cycle strategy, grouped order attempts, millisecond price recordings, and the existing Bitunix tools.

**Current LBank behavior:** measure Binance against the price known at the start of an LBank book cycle; evaluate at the predicted next public update minus 200 ms; require an 80 bps directional move and an executable gap of at least 30 bps. After an unfilled attempt, retry eligibility stays anchored to the **first cycle’s Binance baseline**. Limit prices are recalculated from the **latest LBank bid/ask**, with a concession capped at half the measured move and at least 30 bps of gap retained.

The ~500 ms rhythm is an observed public book publication cadence, **not a verified matching-engine schedule**. A cancel acknowledgement is not final cancellation, and the live retry policy intentionally permits the next attempt after an accepted cancel ACK while final reconciliation continues. Late fills can overlap. See [the full policy and limitations](docs/lbank-cycle.md).

## Requirements

- Node.js 22.18+ with built-in WebSocket support; no runtime npm dependencies.
- For public monitoring/paper mode: network access to the configured exchanges.
- For LBank live mode: your own signed-in LBank browser session, loopback Chrome debugging connection, and locally configured browser signing material. Account credentials, browser profiles, private approvals and account balances are excluded. The owner-requested [legacy web signing reference](docs/legacy-web-signing.md) is published separately; current compatibility is unverified. A sanitized historical research dataset is available below.

## Start with offline checks

~~~sh
npm test
npm run monitor -- 60
npm run paper:lbank -- 60
npm run dashboard
~~~

Dashboard: [http://127.0.0.1:18793/](http://127.0.0.1:18793/). In **Orders & fills**, one row represents a signal; its shared details show all attempts, their price recordings, dispatch/cancel timing and final outcomes. The newer Bitunix archived position timelines and statistics remain available.

## Current LBank cycle runner

Read [LBank cycle setup and exact rules](docs/lbank-cycle.md) before enabling live orders. The older guarded micro-test remains separate under `npm run lbank:check` / `npm run lbank:probe`.

Copy `.env.example` to a private `.env`, provide signing material from your authorized deployment, and set `LBANK_ENABLE_LIVE=1` only when ready to enable real order submission and leverage setup. Loading the example unchanged does not enable live execution.

~~~sh
node --env-file=.env scripts/run-lbank-cycle.mjs
~~~

In another terminal, point the dashboard at the same runtime directory:

~~~sh
node --env-file=.env src/dashboard/dashboard.mjs
~~~

The launcher stores generated files under `journals/lbank-cycle/` by default, leaving source files separate. `LBANK_RUNTIME_DIR` overrides that location; set `DASHBOARD_JOURNAL_DIR` to the same directory. Do not launch two execution processes against the same account. The lock is per runtime directory, not a cross-machine account lock.

## Saved research data

Download the [sanitized trading-data snapshot (ZIP, 7.31 MB)](data/trading-data-2026-11-19.zip), captured **2026-11-19 at 05:21 UTC**. It contains **341 data files totaling 60.35 MB uncompressed**, plus an internal README and checksum manifest: 28 trading/diagnostic journals, 191 price windows, reference data, 114 earlier Binance CSV extracts, focused price excerpts and the LBank cadence probe. The expanded dataset includes earlier extracts in addition to the roughly 46 MB main runtime dataset.

The archive preserves signals, order events, quote paths, timings, sizes and recorded outcomes. Account balance/identity and authorization fields are redacted; venue order/client/fill IDs are pseudonymized consistently. Raw private originals are not included. See the [data guide](data/README.md) and [per-file SHA-256 manifest](data/trading-data-2026-11-19-manifest.json).

This is a historical snapshot, not a live feed or complete exchange history. Files span different strategy revisions, overlapping extracts can duplicate trades, historical Binance API timestamps are not live bot receipt timestamps, and price windows may omit identical LBank books. Use the included guide before drawing latency, cadence or profitability conclusions.

## Documentation

| Guide | Contents |
|---|---|
| [Current LBank cycle strategy](docs/lbank-cycle.md) | Setup, fixed baseline, pricing formulas, cycle timing, cancel ACK retries, exits, rotation, recordings, tests and limitations |
| [Legacy web signing configuration](docs/legacy-web-signing.md) | Previous adapter value for migration, provenance limits and verification steps |
| [Findings and research backlog](docs/findings-and-research.md) | Measured book cadence and pauses, interpretation limits, strategy rationale, unresolved matching-clock hypothesis and prioritized experiments |
| [LBank adapter](docs/lbank.md) | Public paper simulator and older guarded live micro-test |
| [Bitunix strategy](docs/strategy.md) | Existing Bitunix gap execution, scheduled entries and accounting |
| [Setup](docs/setup.md) | Node, browser transport and optional OpenClaw/DeepSeek setup |
| [Adapters](docs/adapters.md) | Feed/broker contracts and extending the framework |
| [Latency](docs/latency.md) | Timing definitions, transport and reproducible measurements |

The deterministic execution path does not call an LLM. OpenClaw and DeepSeek are optional operational tools, not dependencies of the strategy. A visible cross-exchange gap is not proof of available liquidity or profitability.
