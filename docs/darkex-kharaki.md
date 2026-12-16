# Darkex Kharaki setup and CDP communication

Use the **darkex-kharaki** branch. The bot watches Binance futures for price jumps and submits orders to Darkex through a dedicated, signed-in Chrome tab. Launching the dashboard does not start trading. The live runner uses real funds, requests **20× cross margin** and can allocate **up to 90% of available margin** to an entry. An accepted order can fill before its cancellation reaches the exchange.

[Install](#install) · [Check the connection](#check-the-connection) · [Run and stop](#run-and-stop) · [How CDP works](#how-cdp-works) · [Troubleshooting](#troubleshooting)

## Install

1. Install [Google Chrome](https://www.google.com/chrome/) and [Node.js](https://nodejs.org/en/download) 22.18 or newer. Node 24 is a good choice. The Darkex launcher and runner use Node built-ins. The full repository test suite also needs the dependencies installed by `npm ci`.
2. [Download the branch ZIP](https://github.com/ArashST79/cross-exchange-gap-trader/archive/refs/heads/darkex-kharaki.zip), extract it into a writable folder and open the folder containing `package.json`. Alternatively, use Git in PowerShell.

```powershell
git clone --branch darkex-kharaki --single-branch https://github.com/ArashST79/cross-exchange-gap-trader.git darkex-kharaki
Set-Location .\darkex-kharaki
node --version
```

3. Double-click **START-DARKEX.cmd** on Windows or run the command below from the project root. `START-WINDOWS.bat` is the LBank launcher.

```powershell
node scripts/start-darkex.mjs
```

4. In the dedicated Chrome window, sign in to Darkex yourself. Keep exactly one tab open at **[https://www.darkex.com/en/futures/ETHUSDT](https://www.darkex.com/en/futures/ETHUSDT)**. Return there if login redirects you. Leave that URL unchanged throughout the session. One control tab serves all symbols. Open other tabs for charting.
5. The [local dashboard](http://127.0.0.1:8796/) should show **Start live Darkex bot**. Leave it stopped while checking the connection. No LBank setup, exported cookies, wallet keys or shared browser profile are required.

### Local settings

| Setting | Default | Purpose |
| --- | --- | --- |
| `DARKEX_CDP_PORT` | `18802` | Chrome DevTools Protocol on `127.0.0.1` |
| `DARKEX_DASHBOARD_PORT` | `8796` | Dashboard and runner status on `127.0.0.1` |
| `CHROME_PATH` | Detected | Optional path to the Chrome executable |
| `runtime/darkex-chrome-profile/` | Created on first launch | Separate, persistent browser profile |
| `config/darkex-jump-threshold.json` | `60` | Binance jump threshold in basis points, read at startup |
| `journals/darkex/` | Created locally | Monitor and live session logs |

For a custom installation, set environment variables **in the same PowerShell window** before starting the launcher and checks. The Darkex launcher reads the process environment directly. Use distinct free ports. Keep using the chosen ports until the bot and dedicated Chrome have stopped.

```powershell
$env:CHROME_PATH = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
$env:DARKEX_CDP_PORT = '18802'
$env:DARKEX_DASHBOARD_PORT = '8796'
node scripts/start-darkex.mjs
```

## Check the connection

Run these commands from the project root. They do not place orders or modify saved leverage.

```powershell
node scripts/darkex-cdp-preflight.mjs
node scripts/darkex-cdp-preflight.mjs ETHUSDT BTCUSDT
node src/darkex/live.mjs --check 15
```

- Preflight checks the actual Chrome transport, the signed-in account and the selected contracts. Look for `accountRead`, `flat`, `funded` and `settingsOK` set to true. A successful CDP connection can still report a blocked contract.
- The second command illustrates how to check specific symbols using the same ETHUSDT control tab. Choose symbols available on Darkex.
- The last command shares the live runner's exclusive lock. It requires a funded account with no positions or open orders. It discovers shared contracts, warms the background cache, then monitors for 15 seconds. Warmup can add roughly 30 seconds. Look for `ready`, `total`, `entryLeverage` and counts under `blocked`. Wait for the process to finish before starting live.
- For a **public-feed-only** check without Chrome or a funded account, run `node src/run-exchange.mjs ./src/darkex/public-adapter.mjs 30 monitor`. This writes to `journals/` and tests a separate market-data path.

The live runner requires the **saved Darkex leverage**, order leverage and sizing leverage to agree at 20×. Each contract must also have a valid tier that supports 20×. Review saved leverage on Darkex before changing it, since it can affect subsequent manual orders. The launcher and live runner never change it automatically. Darkex lists per-symbol leverage separately in its [trading API documentation](https://www.darkex.com/en/page/api-docs).

## Run and stop

1. Check that the dashboard is for Darkex, the exchange account is correct and no other runner uses it. Leave Chrome open. Use one checkout and one runner per account.
2. **Only for live trading**, click **Start live Darkex bot**, review the message, then **Confirm live start**. Wait for the readiness sweep and first heartbeat. The dashboard starts a continuous session.
3. Inspect the Orders view or run `node scripts/darkex-status.mjs`. The latter reads the controller and local live journals without contacting the exchange. A current heartbeat with `waiting` means the runner is listening. Look for a new `order_dispatch`, then an `order_ack` and the final outcome. A heartbeat alone does not establish that an order was sent.
4. Click **Stop** and keep Chrome and the dashboard process open until **Darkex session ended**. The runner stops taking entries, reconciles the current operation and releases the lock after a clean exit. Closing the dashboard tab does not stop the bot.
5. For updates, stop cleanly first, then use `git pull --ff-only` in your branch checkout. Restart the dashboard process to load changed assets. If an old dashboard still owns the port, verify it is idle before closing its process. Relaunch **START-DARKEX.cmd**.

### What the live runner does

The default signal is a 60 bps (0.60%) Binance move within 300 ms with one confirmation. The entry limit preserves a 30 bps minimum edge relative to the reference price, rounded to the contract tick. The limit cannot guarantee a fill. Contract limits, margin and tier caps can reduce the order size.

The runner requests IOC and immediately sends a cancel on receiving an order ID. It checks history and any remaining open order, and can repeat a cancellation if needed. A timeout does **not** trigger a second entry. After a confirmed fill, the normal exit targets a market close after a 1–2 second hold and verifies that the position is flat. Actual execution time can be longer.

| Journal evidence | Meaning |
| --- | --- |
| `signal_skipped` | The runner skipped this signal. Inspect `reason`. |
| `order_dispatch` | Local dispatch began. A browser guard may still log `order_abandoned`. |
| `order_ack` with `accepted` | Acknowledged entry. Check the fill record separately. |
| `order_ack` with `rejected` | Read the sanitized code and message when available. |
| `order_unfilled_confirmed` | No fill, with exposure checked. |
| `order_fill` and `flat_verified` | Check the open and close phases and final account state. |
| `execution_halted`, `ack_unknown` or `summary.unresolved` | Inspect open orders, positions and order history before any restart. Never replay an uncertain order. |

`signalToSubmitMs` measures local time from signal to dispatch. `submitToAckMs` measures the time from dispatch to the response at the client. It includes Chrome and network time. Cancellation and terminal observation have separate timings. These figures do not measure exchange matching time.

## How CDP works

```text
Binance market streams ───► Node signal detector ◄─── Darkex public books
                                    │
                              cached checks
                                    │
                         browser WebSocket (local)
                                    │
                         attached ETHUSDT target ───► Darkex
                                    │
                        response and reconciliation
                                    │
                       local journal ───► dashboard
```

1. [Chrome launcher](../scripts/start-darkex-chrome.mjs) starts Chrome on loopback with a separate `--user-data-dir`. Chrome requires a non-default directory for these debugging switches on recent versions. See [Chrome's remote debugging change](https://developer.chrome.com/blog/remote-debugging-port). The launcher also passes `--disable-renderer-backgrounding`, `--disable-background-timer-throttling` and `--disable-backgrounding-occluded-windows` to reduce background scheduling delays. Verify responsiveness when moving the tab out of view.
2. [Venue discovery](../src/darkex/venue.mjs) reads `GET /json/list` and requires exactly one page matching the full ETHUSDT URL. The [CDP transport](../src/bitbase/cdp-session.mjs) gets the **browser** WebSocket URL from `GET /json/version`.
3. Node opens that browser socket and sends [Target.attachToTarget](https://chromedevtools.github.io/devtools-protocol/tot/Target/#method-attachToTarget) with the page ID and `flatten: true`. Chrome returns a child session ID. Page commands use that ID. A separate numeric request ID matches each reply to its request.
4. [Runtime.evaluate](https://chromedevtools.github.io/devtools-protocol/tot/Runtime/#method-evaluate) runs the adapter inside the signed-in tab with `awaitPromise` and `returnByValue`. The page uses Darkex's web client. The bot depends on that client's module layout and validates expected constants. A site change can require an adapter update.
5. [Readiness](../src/darkex/readiness.mjs) refreshes account, open-order and tier data in the background. [Execution](../src/darkex/execution.mjs) checks the cache and deadline locally, then sends one evaluation for the entry. No extra leverage change or tier lookup runs between the signal and submission. A six-second transport timeout leaves the outcome uncertain and starts reconciliation.

Treat CDP access as control of the signed-in browser. Keep it on loopback. Never expose the port through a firewall rule, proxy or tunnel. Keep the profile, WebSocket URLs, cookies, account details, logs and network captures private. The launcher stores browser state under the ignored `runtime/` directory.

### Read-only diagnostics

These PowerShell commands show the browser version, the number of matching tabs and the dashboard state without displaying the WebSocket address. The example uses the default ports.

```powershell
$chrome = 'http://127.0.0.1:18802'
(Invoke-RestMethod "$chrome/json/version").Browser
$pages = Invoke-RestMethod "$chrome/json/list"
@($pages | Where-Object { $_.type -eq 'page' -and $_.url -ceq 'https://www.darkex.com/en/futures/ETHUSDT' }).Count
Invoke-RestMethod 'http://127.0.0.1:8796/api/darkex-runner' |
  Select-Object venue, cdpPort, status, canStart, canStop
```

A matching count of **1** confirms target discovery. Use preflight to verify the account connection separately.

## Troubleshooting

| Symptom | Action |
| --- | --- |
| Connection refused or wrong browser | Verify the port and profile. After the runner has stopped, close the dedicated Chrome instance and relaunch via `START-DARKEX.cmd` so Chrome reads the startup flags. |
| Missing or duplicate target | Keep one exact ETHUSDT URL. Check locale, trailing slash and query string. Sign in again if redirected. |
| Dashboard shows LBank or a CDP port mismatch | Check the URL and running dashboard. Use an unused dashboard port for this checkout, keeping a single runner for the account. |
| `saved_leverage_not_20x` | Check that symbol's saved leverage on Darkex. A 20× order field alone may still be rejected. Recheck after the background refresh. |
| `leverage_20x_unsupported` or `tiers_missing` | The pair stays blocked until a valid 20× tier is available. The list of eligible markets can change. |
| `global_pending` just after an order | Readiness was invalidated for a fresh account snapshot. Check the next heartbeat. Persistent failures warrant checking login, account exposure and network status. |
| Lock present or previous session missing a clean summary | Check the dashboard, runner processes, latest journal, exchange positions and open orders. Keep the runner stopped if anything is unresolved. Never remove an active lock or use a second checkout to bypass it. Once a crash is confirmed, all runners are gone and exposure is reconciled, archive the stale `runtime/darkex-micro-18802.lock` and rerun the read-only checks. Also check for an intentional `runtime/darkex-stop` marker. |
| Slow background tab or lost acknowledgment | Leave the control tab open and the machine awake. Check the dedicated profile and flags. Compare dispatch, response and cancellation times. After a disconnect, reconcile on Darkex before reconnecting or retrying. |
| Web client changed or repeated check failures | Stop live trading. Inspect `runtime/darkex-dashboard-8796.log` and the latest journal locally. Recheck the venue adapter against the current site before restarting. |

The optional `darkex-browser-probe.mjs` reloads the page. Keep it away from a running session. The separate `darkex-micro.mjs` tool can place **real orders** in live mode and is unnecessary for setup.

### Offline developer checks

```powershell
node --test src/darkex/*.test.mjs
npm ci
npm test
```

The Darkex tests use fixtures for CDP, leverage checks, rejected orders, cancellations, lost replies and shutdown. A test pass does not verify a live login or guarantee a fill.
