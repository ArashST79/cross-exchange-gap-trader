# Cross-Exchange Gap Trader

Node.js strategy runners and local dashboards for Binance → LBank and Binance → Bitbase, with separate Bitunix tooling and historical LBank cycle research.

The live gap runners evaluate the first qualifying Binance move and send a price-capped IOC order when the execution venue still offers sufficient edge. See the [current strategy and risk rules](docs/live-strategy.md) for entry sizing, exit policies, BTC/ETH/SOL scheduling and the order timeline.

## Quick start on Windows

Install Google Chrome first, then:

1. Download this project from GitHub (**Code → Download ZIP**) and extract it, or pull the latest changes in your existing checkout.
2. Open the project folder and double-click **`START-WINDOWS.bat`**.
3. Log into LBank in the Chrome window opened by setup. Setup waits for your login.
4. The dashboard opens with its **Start** button enabled. **Press Start yourself when you want the live bot to trade.**

Setup automatically handles Node.js, `.env`, Chrome's listening port, and the dashboard connection. **Setup never starts trading automatically.** First-time setup requires an internet connection; no manual Node installation or npm install is needed.

**Next time:** double-click **`START-WINDOWS.bat`** again. It reuses your saved browser login until LBank expires it. Keep that Chrome window open while using the bot.

## Setup details and other platforms

### Choose daily trading hours

Open **Daily trading schedule** in the LBank dashboard. Choose the timezone, add ranges with **From**, **To**, and **Mode**, then click **Save schedule & follow**.

| Mode | New-entry pattern, starting at the range's beginning |
| --- | --- |
| Active | 2 hours active, then 1 hour inactive, repeating |
| Semi-active | 1 hour active, then 2 hours inactive, repeating |
| Inactive | No new entries throughout the range |

For example, **09:00–18:00 Semi-active** allows new entries only at **09:00–10:00, 12:00–13:00, and 15:00–16:00**: hours 1, 4 and 7 of that range. The green preview shows the exact entry windows before you save.

Ranges may start at any minute and cross midnight. Equal start and end means a full 24 hours. Ranges cannot overlap; uncovered times are inactive. Each range restarts its own cycle, following the selected local clock, including daylight-saving changes. Existing Toronto hours remain unchanged until you save.

You can save while the bot is stopped or ready. Saving persists the schedule, clears temporary Active/Idle overrides, and applies it to a ready runner after acknowledgement. It does **not** start trading. Both gap and major entries follow the schedule; existing orders and open positions continue to be managed during inactive hours. **Active now**, **Idle now**, and **Follow schedule** still provide temporary overrides. If a schedule has no upcoming change, a manual override expires after 24 hours.

Saved hours live in `journals/lbank-cycle/entry-hours-schedule.json` (or your configured runtime directory) and survive restarts. To load this feature into an already-running older version, first use the dashboard's **Stop** control and wait for it to finish, then relaunch the updated dashboard. Do not launch a second bot for the same account.

### Runtime and manual setup

The project uses Node.js 22.18 or later and has no runtime npm dependencies.

**Easy start on Windows:** install Google Chrome, extract the downloaded ZIP, then double-click **`START-WINDOWS.bat`**. The launcher uses an installed Node.js or downloads a project-local Node.js 24 from nodejs.org and verifies its published SHA-256 checksum. No administrator access or manual Node installation is needed. First-time setup requires an internet connection.

With Node.js 22.18 or newer installed, you can also run this from a terminal on Windows, macOS or Linux:

~~~sh
npm start
~~~

The launcher creates or fills in `.env`, opens a dedicated Chrome profile with a local debugging port, waits for you to log into LBank, then opens the dashboard with the **Start** button enabled. **Only your manual Start click launches the live bot.** No orders are placed by setup. Existing `.env` values such as the browser port are preserved; setup enables dashboard controls, disables automatic live execution, and binds browser discovery to loopback.

Run the same launcher next time. The dedicated Chrome profile remembers your login until LBank expires it. The launcher reuses a reachable debugging browser and its own running dashboard; it does not stop or restart a running bot. Keep the dedicated Chrome window open while using the bot. Chrome and the dashboard remain running after the setup window closes.

Defaults: Chrome debugging port **18800**, dashboard **8793**. If another dashboard occupies 8793, setup chooses a free port through 8803 and opens the correct URL. Optional `.env` settings: `CHROME_PATH`, `CHROME_PROFILE_DIR`, `CDP_PORT`, and `DASHBOARD_PORT`. An explicitly configured occupied port produces an error instead of stopping another process. Dashboard logs are in `runtime/dashboard.log`. No npm install is needed.

For manual setup, copy `.env.example` to `.env` (`Copy-Item .env.example .env` in PowerShell, or `cp .env.example .env` on macOS/Linux). Set `CDP_PORT` in `.env` to your Chrome debugging port.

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

## Entry-mode and Opportunity Hunter experiments

The LBank dashboard now has independent trading-mode (A/B/C) and Opportunity Hunter (1–4) selectors. Experiments are disabled by default. Save while stopped, then start normally. Mode C is recording-only; A/B retain existing trading safeguards. See [research findings, settings, and limitations](docs/research/2026-11-29/README.md) before enabling. Publishing these settings does not deploy them to a VPS.
