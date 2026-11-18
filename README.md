# Cross-Exchange Gap Trader

A Node.js framework for detecting fast moves on a reference exchange and testing whether a second exchange still offers an executable price gap. The shared code covers signal detection, quote validation, paper execution, order reconciliation, and a dashboard that reads journals from any venue.

The repository ships working public-feed configurations for Binance → Bitunix and Binance → LBank. Bitunix includes an authenticated GTC runner with timed cancellation. LBank includes its paper simulator, browser transport, broker, and guarded live runner. A custom venue can plug into the same public-feed runner and dashboard. Live execution on a new venue requires a broker adapter that understands its order and recovery semantics.

Start with [OpenClaw and DeepSeek Flash setup](docs/setup.md). The deterministic runner can also run on its own. OpenClaw can help operate or inspect the project. Model inference stays outside order dispatch.

```sh
npm test
npm run monitor -- 60
npm run paper:lbank -- 60
npm run dashboard
```

| Guide | What it covers |
|---|---|
| [Setup](docs/setup.md) | OpenClaw, DeepSeek Flash, Node.js, monitoring, the browser session, live startup and stop |
| [Strategy](docs/strategy.md) | Shared approach, then the exact Bitunix signal, sizing, entry, exit, and accounting rules |
| [LBank](docs/lbank.md) | Saved universe, paper simulation, and the bundled guarded execution adapter |
| [Add an exchange and reuse the dashboard](docs/adapters.md) | Feed and broker contracts, local journal format, and a working adapter example |
| [Latency and measurement](docs/latency.md) | What was measured, warm browser transport, feed freshness, failed fills, and how to reproduce the measurements |

Monitoring and paper commands use public market data. A favorable reference price measures a relative entry price. A single-venue position remains exposed to price movement until it closes, and the strategy has no demonstrated positive expected return.
