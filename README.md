# Cross-Exchange Gap Trader

Node.js strategy runners and local dashboards for Binance → LBank and Binance → Bitbase, with separate Bitunix tooling and historical LBank cycle research.

The live gap runners evaluate the first qualifying Binance move and send a price-capped IOC order when the execution venue still offers sufficient edge. See the [current strategy and risk rules](docs/live-strategy.md) for entry sizing, exit policies, BTC/ETH/SOL scheduling and the order timeline.

## Version 1.2.0: new dashboard, account login and paper comparison

This version includes the white dashboard with blue action buttons and red Stop/Cancel controls, a new-account login workflow, three initially active hours followed by 20 active and 4 idle hours per 24-hour draw, and a separate three-hour paper comparison. The earlier shared request scheduler, account locks, saved entry restrictions and operational diagnostics are retained.

The live signal rules, position sizing, pricing formulas, stop/exit policies, cooldowns and scheduled major-trade logic are unchanged. Entry hours determine when new trades are eligible; idle windows can therefore reduce trade counts. Paper comparisons never change the live strategy. The loss-threshold experiment is **paper only**.

**Open with a new account:** double-click **`START-NEW-ACCOUNT-WINDOWS.bat`**, or run **`npm run account:login`**. The dashboard stops any runner it controls, checks that the old account has no positions or open orders, and attempts the official logout/login flow. If LBank requires a manual logout step, the dashboard tells you what to complete. Sign in, click **I have signed in — verify account**, then press **Start** when ready. No live trading starts during login or verification.

**Upgrading an existing bot:** use **Stop** and wait for management to finish and the account to be flat with no open orders. Keep the old folder as a backup. Close the old dashboard server before launching this release. Extract this version to a new folder and retain your private `.env` and runtime settings. Do not run the old and new versions together. See the [version 1.2 guide](docs/version-1.2-guide.md) for account switching, schedules, paper results and upgrade steps.

## Quick start on Windows

Install Google Chrome first, then:

1. Extract the complete project ZIP to a new folder.
2. Open the project folder and double-click **`START-WINDOWS.bat`** to keep the existing login, or **`START-NEW-ACCOUNT-WINDOWS.bat`** to switch accounts.
3. Log into LBank in the Chrome window opened by setup. Setup waits for your login.
4. The dashboard opens with its **Start** button enabled. **Press Start yourself when you want the live bot to trade.**

Setup automatically handles Node.js, `.env`, Chrome's listening port, and the dashboard connection. **Setup never starts trading automatically.** First-time setup requires an internet connection; no manual Node installation or npm install is needed.

**Next time:** double-click **`START-WINDOWS.bat`** again. It reuses your saved browser login until LBank expires it. Keep that Chrome window open while using the bot.

## Setup details and other platforms

### Randomized entry hours and the three-hour start

The default randomized plan waits for the first successful live Start. It then permits new entries for three continuous hours before beginning consecutive 24-hour cycles, each containing exactly 20 active hourly slots and 4 idle slots. The saved plan survives restarts; restarting does not create a new draw or reset the three-hour period. The dashboard displays the windows in Tokyo time.

**Active for the next 3 hours** deliberately starts a new three-hour period and subsequent plan. When the runner is stopped, the button prepares that period for the next Start instead. Idle hours stop new entries while open positions continue normal management. Manual **Idle now** takes precedence until the override expires or you choose **Follow schedule**.

### Choose an alternative daily schedule

Open **Alternative daily schedule** in the LBank dashboard. Choose the timezone, add ranges with **From**, **To**, and **Mode**, then click **Save schedule & follow**. Saving selects this schedule and turns randomized hours off.

| Mode | New-entry pattern, starting at the range's beginning |
| --- | --- |
| Active | 2 hours active, then 1 hour inactive, repeating |
| Semi-active | 1 hour active, then 2 hours inactive, repeating |
| Inactive | No new entries throughout the range |

For example, **09:00–18:00 Semi-active** allows new entries only at **09:00–10:00, 12:00–13:00, and 15:00–16:00**: hours 1, 4 and 7 of that range. The green preview shows the exact entry windows before you save.

Ranges may start at any minute and cross midnight. Equal start and end means a full 24 hours. Ranges cannot overlap; uncovered times are inactive. Each range restarts its own cycle, following the selected local clock, including daylight-saving changes. Previously saved daily hours remain available as an alternative to randomized hours.

You can save while the bot is stopped or ready. Saving persists the schedule, clears temporary Active/Idle overrides, and applies it to a ready runner after acknowledgement. It does **not** start trading. Both gap and major entries follow the schedule; existing orders and open positions continue to be managed during inactive hours. **Active now**, **Idle now**, and **Follow schedule** still provide temporary overrides. If a schedule has no upcoming change, a manual override expires after 24 hours.

Saved daily hours live in `journals/lbank-cycle/entry-hours-schedule.json`; randomized hours use `random-entry-hours.json` in the same runtime directory. Both survive restarts. To load this version into an already-running older version, first use **Stop**, wait for it to finish, close the old dashboard server, then relaunch. Do not launch a second bot for the same account.

### Compare scheduled trades on paper

In **Paper comparison**, choose the same notional budget and fee assumption for both versions, then click **Start 3-hour comparison**. Defaults are 100 USDT per trade and 0.06% on each side. Both versions receive the same public market observations; each manages its own positions. One includes scheduled major trades and the other uses gap trades only. After three hours, new simulated entries stop and remaining simulated positions finish their normal exits. The report may therefore finish later than three hours.

The dashboard shows closed-trade results after assumed trading fees and provides a trade-by-trade report. Funding and real execution latency are excluded. Missing data and incomplete runs are identified explicitly; a short paper sample does not establish future profitability. The live bot and its account are not accessed by this comparison.

The same comparison can run separately with `npm run paper:compare`. Run `npm run paper:compare -- --help` for options.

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

The [LBank dashboard](http://127.0.0.1:8793/) shows runner controls, active or idle state, recorded futures margin balance, jump threshold, and major-entry count and leverage. Futures margin balance is not the account-wide Asset Overview total. The [Bitbase dashboard](http://127.0.0.1:8794/) uses the same order details layout with its own runner and journal.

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
| [Version 1.2 guide](docs/version-1.2-guide.md) | New-account launcher, white dashboard, randomized hours, three-hour paper comparison, balances and upgrade instructions |
| [Version 1.1.1 update and upgrade guide](docs/reliability-update-2026-11-28.md) | Preserved strategy settings, request handling, account coordination, restriction review, diagnostics and upgrade steps |
| [LBank cycle runner and historical notes](docs/lbank-cycle.md) | Setup, fixed baseline, pricing formulas, cycle timing, cancel ACK retries, exits, rotation, recordings, tests and limitations |
| [Findings and research backlog](docs/findings-and-research.md) | Measured book cadence and pauses, interpretation limits, strategy rationale, unresolved matching-clock hypothesis and prioritized experiments |
| [LBank adapter](docs/lbank.md) | Public paper simulator and older guarded live micro-test |
| [Bitunix strategy](docs/strategy.md) | Existing Bitunix gap execution, scheduled entries and accounting |
| [Setup](docs/setup.md) | Node, browser transport and optional OpenClaw/DeepSeek setup |
| [Adapters](docs/adapters.md) | Feed/broker contracts and extending the framework |
| [Latency](docs/latency.md) | Timing definitions, transport and reproducible measurements |

The deterministic execution path does not call an LLM. OpenClaw and DeepSeek are optional operational tools, not dependencies of the strategy. A visible cross-exchange gap is not proof of available liquidity or profitability.
