# Cross-Exchange Gap Trader

Node.js strategy runners and local dashboards for Binance → LBank and Binance → Bitbase, with separate Bitunix tooling and historical LBank cycle research.

The live gap runners evaluate the first qualifying Binance move and send a price-capped IOC order when the execution venue still offers sufficient edge. See the [current strategy and risk rules](docs/live-strategy.md) for entry sizing, exit policies, BTC/ETH/SOL scheduling and the order timeline.

## Setup

Use Node.js 22.18 or later. The project has no runtime npm dependencies.

First, copy `.env.example` to `.env` (`Copy-Item .env.example .env` in PowerShell, or `cp .env.example .env` on macOS/Linux). Set `CDP_PORT` in `.env` to your Chrome debugging port.

~~~sh
npm test
npm run dashboard
npm run dashboard:bitbase
~~~

The [LBank dashboard](http://127.0.0.1:8793/) shows runner controls, active or idle state, available balance, jump threshold, and major-entry count and leverage. The [Bitbase dashboard](http://127.0.0.1:8794/) uses the same order details layout with its own runner and journal.

For live use, connect a signed-in Chrome session through the configured loopback Chrome debugging port. Copy `.env.example` to `.env` and set `CDP_PORT` to your browser debugging port. The example includes the shared browser signing value and enables dashboard launch controls. `npm run dashboard` loads `.env` automatically when present. Starting the dashboard does not start trading; use its Start control when ready. Account authentication still comes from your signed-in browser session.

~~~sh
node --env-file=.env src/dashboard/dashboard.mjs 8793
~~~

The LBank launcher uses `journals/lbank-cycle/` by default. Set `LBANK_RUNTIME_DIR` to use a different directory. The Bitbase runner stores events in `journals/bitbase/`. Run one execution process per account.

## Saved research data

Download the [sanitized trading-data snapshot (ZIP, 7.31 MB)](data/trading-data-2026-11-19.zip), captured **2026-11-19 at 05:21 UTC**. It contains **341 data files totaling 60.35 MB uncompressed**, plus an internal README and checksum manifest: 28 trading/diagnostic journals, 191 price windows, reference data, 114 earlier Binance CSV extracts, focused price excerpts and the LBank cadence probe. The expanded dataset includes earlier extracts in addition to the roughly 46 MB main runtime dataset.

The archive preserves signals, order events, quote paths, timings, sizes and recorded outcomes. Account balance/identity and authorization fields are redacted; venue order/client/fill IDs are pseudonymized consistently. Raw private originals are not included. See the [data guide](data/README.md) and [per-file SHA-256 manifest](data/trading-data-2026-11-19-manifest.json).

This is a historical snapshot, not a live feed or complete exchange history. Files span different strategy revisions, overlapping extracts can duplicate trades, historical Binance API timestamps are not live bot receipt timestamps, and price windows may omit identical LBank books. Use the included guide before drawing latency, cadence or profitability conclusions.

## Documentation

| Guide | Contents |
|---|---|
| [LBank cycle runner and historical notes](docs/lbank-cycle.md) | Setup, fixed baseline, pricing formulas, cycle timing, cancel ACK retries, exits, rotation, recordings, tests and limitations |
| [Findings and research backlog](docs/findings-and-research.md) | Measured book cadence and pauses, interpretation limits, strategy rationale, unresolved matching-clock hypothesis and prioritized experiments |
| [LBank adapter](docs/lbank.md) | Public paper simulator and older guarded live micro-test |
| [Bitunix strategy](docs/strategy.md) | Existing Bitunix gap execution, scheduled entries and accounting |
| [Setup](docs/setup.md) | Node, browser transport and optional OpenClaw/DeepSeek setup |
| [Adapters](docs/adapters.md) | Feed/broker contracts and extending the framework |
| [Latency](docs/latency.md) | Timing definitions, transport and reproducible measurements |

The deterministic execution path does not call an LLM. OpenClaw and DeepSeek are optional operational tools, not dependencies of the strategy. A visible cross-exchange gap is not proof of available liquidity or profitability.
