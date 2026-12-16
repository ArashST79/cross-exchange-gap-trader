# Cross-Exchange Gap Trader

Node.js strategy runners and local dashboards for Binance → LBank and Binance → Bitbase, with separate Bitunix tooling and historical LBank cycle research.

This is the **base trading script**: one bot VPS (or your own machine), one Chrome session, one LBank account, started and stopped by hand. For the automation layer that provisions and retires fleets of such bot VPSes — controller, Kamatera API, mailbox pool, profit-target halts — see [fleet/README.md](fleet/README.md).

The live gap runners evaluate the first qualifying Binance move and send a price-capped IOC order when the execution venue still offers sufficient edge. See the [current strategy and risk rules](docs/live-strategy.md) for entry sizing, exit policies, BTC/ETH/SOL scheduling and the order timeline.

## LBank Kharaki2

Set `LBANK_PRESET=kharaki2` in the bot’s local `.env` and restart the project. Check the dashboard for **Kharaki2** before starting. This opt-in preset uses a signed-in Classic futures account. Existing presets keep their own behavior.

The first positive, verified available USDT balance while flat becomes the fixed starting balance. The dashboard shows the phase, starting balance and next threshold.

1. **Fee Mode** starts first. Each market entry randomly chooses long or short. TRXUSDT has a 50% selection weight. SOLUSDT, BTCUSDT and ETHUSDT each have a one-sixth weight. Orders use 70–90% of available margin at verified 50× within the exchange limits. If sizing or leverage cannot be verified, the runner skips that attempt. It targets a reduce-only market exit after 3–5 minutes and waits at least 60 seconds after closing before another fee entry.
2. At or below **50% of the starting balance**, the runner restores 20× and uses Kharaki gap trades. The two-loss lock applies only to gap trades. Fee trades leave gap streaks unchanged.
3. At or above **100% of the starting balance**, it returns to Fee Mode. The same thresholds apply for every subsequent cycle.

The thresholds are evaluated while flat. They do not force intratrade exits or guarantee a particular balance. A deposit or withdrawal can change the phase. The runner saves the starting balance, phase, cooldown, leverage restoration and risk-control block per account under `kharaki2-<account-hash>.json` in the runtime directory. A restart resumes the saved cycle. By default cycles repeat indefinitely. For exactly two cycles set
`LBANK_KHARAKI2_FOUR_STAGE=1` and provision the account state before starting
with the verified positive `base`, `stage: 1`, `complete: false`, `phase: "fee"`,
`nextAt: 0`, `restore: null` and `blocked: false`. The runner refuses a missing
plan in this configuration. The second Gap recovery saves completion and drains.
A completed plan cannot resume trading on restart. Stop requests, LBank risk control, insufficient funds and configured external stops still apply.

On automation installations, explicit Kharaki2 selection takes precedence over the older two-cycle `fee-recovery.json` plan. The saved plan stays unchanged.

## LBank Kharaki preset

This branch defaults to Kharaki for the LBank cycle runner and dashboard. Use a signed-in **Classic (V2) futures** account. To select the preset explicitly, set `LBANK_PRESET=kharaki` in the project’s local `.env`. Stop the runner, then use **Restart project** to reload the dashboard configuration. On a fresh installation, use the launcher below. Confirm **Kharaki** appears on the dashboard before pressing **Start**. Set `LBANK_PRESET=default` and repeat the restart to return to the standard strategy.

Kharaki monitors gaps around the clock and sends IOC entries. It uses fixed **20×** leverage and sizes each entry against **90% of available margin** and **90% of the verified contract and tier limits**, rounded down to the quantity step. Contracts without verified 20× support are skipped. It targets a reduce-only market close after **1–2 seconds** for full and partial fills. Exchange acknowledgement, reconciliation and execution can delay the actual close. Hunter schedules and random BTC/ETH/SOL entries are disabled in this preset.

**Two consecutive losses on a pair block new Kharaki entries for that pair by default.** Each pair has its own streak. The runner counts closed positions using entry and exit fills after trading fees. A win or break-even resets the streak. Unfilled orders and trades on other pairs leave it unchanged. While fills are incomplete the pair stays on hold. Reduce-only exits remain available.

Locks have no automatic expiry. The runner stores them per account in `pair-loss-locks-<account-hash>.json` under the local LBank runtime directory (normally `journals/lbank-cycle/`). They survive restarts on the same installation. A fresh installation starts with no pair history.

## Quick start on Windows

If you are moving an LBank account to another server, first [identify its trading engine and check runner compatibility](docs/lbank-engines.md).

Install Google Chrome first, then:

1. Download this project from GitHub (**Code → Download ZIP**) and extract it, or pull the latest changes in your existing checkout.
2. Open the project folder and double-click **`START-WINDOWS.bat`**.
3. Log into LBank in the Chrome window opened by setup. Setup waits for your login.
4. The dashboard opens with its **Start** button enabled. **Press Start yourself when you want the live bot to trade.**

Setup automatically handles Node.js, `.env`, Chrome's listening port, and the dashboard connection. **Setup never starts trading automatically.** First-time setup requires an internet connection; no manual Node installation or npm install is needed.

**Next time:** double-click **`START-WINDOWS.bat`** again. It reuses your saved browser login until LBank expires it. Keep that Chrome window open while using the bot.

## Setup details and other platforms

### Choose daily trading hours

Open **Daily trading schedule** in the LBank dashboard and click any numbered hour to switch it between active and idle. Green hours allow new entries. A partially active hour is marked separately, and clicking it makes the entire hour active. Hours follow the selected timezone, including daylight-saving changes.

Changes save immediately while the bot is stopped or ready and clear temporary Active/Idle overrides. Both gap and major entries follow the saved schedule. Existing orders and open positions continue to be managed during idle hours. **Active now**, **Idle now**, and **Follow schedule** still provide temporary overrides.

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

The [LBank dashboard](http://127.0.0.1:8793/) shows runner controls, active or idle state, available balance, jump threshold, and major-entry count. LBank orders use the leverage already set on each contract. The [Bitbase dashboard](http://127.0.0.1:8794/) uses the same order details layout with its own runner and journal.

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
| [Bitbase adapter](docs/bitbase.md) | Browser transport, verified order semantics, LBank comparison, read-only probe and open questions |
| [Bitunix strategy](docs/strategy.md) | Existing Bitunix gap execution, scheduled entries and accounting |
| [Setup](docs/setup.md) | Node, browser transport and optional OpenClaw/DeepSeek setup |
| [Adapters](docs/adapters.md) | Feed/broker contracts and extending the framework |
| [Latency](docs/latency.md) | Timing definitions, transport and reproducible measurements |

The deterministic execution path does not call an LLM. OpenClaw and DeepSeek are optional operational tools, not dependencies of the strategy. A visible cross-exchange gap is not proof of available liquidity or profitability.

### Automatic research storage

LBank sessions now archive order journals, signal diagnostics and event-time market
windows to the configured private R2 bucket automatically. See
[automatic research uploads](docs/automatic-research-uploads.md) for setup, coverage,
account attribution, queue recovery and dashboard status.

### Chrome profiles and Kharaki balances

Use one Classic futures tab on the runner's configured Chrome debugging port. Drain the runner and verify the original account is flat with no open orders before replacing the profile. Sign in to the intended account, verify the port and futures tab, and start a fresh runner. A live runner stays bound to the account it started with.

The Classic runner uses the lower of LBank's available and real available USDT. During a brief transport outage a matching full or abbreviated order-panel reading may bridge up to 30 seconds from the last verified API reading. Explicit errors, ambiguous labels and unverified post-close balances block new entries. The journal records the margin source and discrepancies. All successful refreshes evaluate the target, including idle and retry reads.

For a deployment that continues an existing profit target, a local runtime file named `resume-margin-<account-hash>.json` can preserve the original `start` and `profitTargetUsdt` for that account. It applies while the configured profit target matches. Archive this file when intentionally beginning a new target on that same account.

### Two-cycle Fee Mode and Kharaki plan

The fleet launcher (`scripts/run-lbank-cycle.mjs`) optionally reads
`fee-recovery.json` from the cycle journal directory. Provision it only on a
flat, funded account. Set `account` to the SHA-256 hex digest of the Classic
account ID, `initial` to the USDT baseline and `stage` to 0. Keep this file
across restarts. Stages 0 and 2 use standard Fee Mode until available margin
is at or below half the baseline. Stages 1 and 3 use Kharaki until it reaches
or exceeds the original baseline. Stage 4 is terminal. These are observed
thresholds after trading, not guaranteed execution prices or returns.

Each switch requires a clean exit with no positions or orders and a fresh
API balance. An operator drain stops the sequence. LBank 20003 blocks new
entries for the run. Review restrictions and exposure before any restart.
