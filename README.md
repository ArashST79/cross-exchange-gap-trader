# Cross-Exchange Gap Trader

Node.js strategy runners and a local execution dashboard for Binance → LBank and Binance → Bitunix. This branch includes the current LBank cycle strategy, grouped order attempts, millisecond price recordings, and the existing Bitunix tools.

**Current LBank behavior:** measure Binance against the price known at the start of an LBank book cycle; evaluate at the predicted next public update minus 200 ms; require an 80 bps directional move and an executable gap of at least 30 bps. After an unfilled attempt, retry eligibility stays anchored to the **first cycle’s Binance baseline**. Limit prices are recalculated from the **latest LBank bid/ask**, with a concession capped at half the measured move and at least 30 bps of gap retained.

The ~500 ms rhythm is an observed public book publication cadence, **not a verified matching-engine schedule**. A cancel acknowledgement is not final cancellation, and the live retry policy intentionally permits the next attempt after an accepted cancel ACK while final reconciliation continues. Late fills can overlap. See [the full policy and limitations](docs/lbank-cycle.md).

## Requirements

- Node.js 22.18+ with built-in WebSocket support; no runtime npm dependencies.
- For public monitoring/paper mode: network access to the configured exchanges.
- For LBank live mode: your own signed-in LBank browser session, loopback Chrome debugging connection, and locally configured browser signing material. No credentials, signing keys, browser profiles, approvals, trading journals, account balances, or captured order data are included.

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

## Documentation

| Guide | Contents |
|---|---|
| [Current LBank cycle strategy](docs/lbank-cycle.md) | Setup, fixed baseline, pricing formulas, cycle timing, cancel ACK retries, exits, rotation, recordings, tests and limitations |
| [Findings and research backlog](docs/findings-and-research.md) | Measured book cadence and pauses, interpretation limits, strategy rationale, unresolved matching-clock hypothesis and prioritized experiments |
| [LBank adapter](docs/lbank.md) | Public paper simulator and older guarded live micro-test |
| [Bitunix strategy](docs/strategy.md) | Existing Bitunix gap execution, scheduled entries and accounting |
| [Setup](docs/setup.md) | Node, browser transport and optional OpenClaw/DeepSeek setup |
| [Adapters](docs/adapters.md) | Feed/broker contracts and extending the framework |
| [Latency](docs/latency.md) | Timing definitions, transport and reproducible measurements |

The deterministic execution path does not call an LLM. OpenClaw and DeepSeek are optional operational tools, not dependencies of the strategy. A visible cross-exchange gap is not proof of available liquidity or profitability.
