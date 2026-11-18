# Binance–Bitunix Gap Trader

A Node.js futures strategy that watches Binance USDT perpetuals for fast moves and trades a lagging Bitunix book with price-capped Immediate-or-Cancel orders. It takes either side, manages one position at a time, and serves a local dashboard from journal files.

Start with [OpenClaw and DeepSeek Flash setup](docs/setup.md). The deterministic runner can also run on its own. OpenClaw can help operate or inspect the project. The order path runs entirely in Node.js and the authenticated browser transport.

```sh
npm test
npm run monitor -- 60
```

| Guide | What it covers |
|---|---|
| [Setup](docs/setup.md) | OpenClaw, DeepSeek Flash, Node.js, monitoring, the browser session, live startup and stop |
| [Strategy](docs/strategy.md) | Coin selection, exact signal and price rules, sizing, IOC fills, exits, and accounting |
| [Latency and measurement](docs/latency.md) | What was measured, warm browser transport, feed freshness, failed fills, and how to reproduce the measurements |

The default runner command uses public market data and records candidates without submitting orders. Live trading requires a separate command and an authenticated Bitunix session. A favorable Binance reference measures a relative entry price. A single-venue position remains exposed to price movement until it closes, and the strategy has no demonstrated positive expected return.
