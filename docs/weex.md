# Weex venue

Everything needed to run the Weex side on its own server. Bitbase is untouched and
unrelated — this branch exists so Weex can run somewhere with a clean network.

## Why it is built this way

Weex hides its API behind two obstacles, both solved by driving the signed-in page
over CDP instead of holding API keys:

- **Signing.** Every call carries `X-SIG = md5("weex" + ts + vs + terminalType +
  appVersion + terminalCode)` plus a session `U-TOKEN`. Neither is secret: both are
  read off any request the page makes, so the adapter re-signs inside the page.
  `attest()` harvests them, and a fetch failure forces a fresh harvest.
- **Market data.** The public socket only accepts a browser connection (a Node client
  gets 521 from their edge) and needs the session `vs`, so the page owns that socket
  and Node drains a book buffer over CDP.

## Requirements

- Node 22+
- Chrome started with `--remote-debugging-port=18800` (Bitbase uses the same port)
- A logged-in Weex tab on `https://www.weex.com/futures/...`

## Setup

### Open Chrome on the Windows desktop for sign-in

1. Pull the `weex` branch (or download and extract its ZIP). Install Google Chrome.
2. Double-click **`START-WEEX-WINDOWS.bat`** in the project folder. The Windows
   bootstrap finds Node.js or prepares a local, checksum-verified Node runtime.
3. A **visible** dedicated Chrome window opens at `https://www.weex.com/futures/`,
   with CDP listening on **127.0.0.1:18800**. Sign in to WEEX in that window.
   If necessary, select a futures contract after the page loads.
4. Keep that Chrome window open. The launcher only opens/activates a WEEX tab;
   it does not place orders, set leverage, or start the live runner.
5. To create a reusable desktop icon, run
   `powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/install-weex-desktop.ps1`.
   Thereafter double-click **WEEX Chrome Sign In** on the desktop.

The profile is saved under `chrome-profile/` in this WEEX checkout and is ignored
by Git. Keep it private: it contains the signed-in browser session. Do not use your
ordinary Chrome profile or commit a profile, tokens, or cookies to GitHub.

**Next time:** run the same shortcut or batch file. It reuses a running CDP browser,
activates an existing WEEX futures tab, or creates one. Other venue tabs are not
reloaded or closed. If the port is occupied by a non-CDP service, setup stops and
asks you to choose another port rather than killing anything.

For an already installed Node.js 22.18+, the equivalent command is:

```powershell
node scripts/start-weex.mjs
```

Optional settings are environment variables `CHROME_PATH`,
`WEEX_CHROME_PROFILE_DIR`, and `WEEX_CDP_PORT`. Use the same `WEEX_CDP_PORT` when
starting the dashboard. For example, to use a different port in PowerShell:

```powershell
$env:WEEX_CDP_PORT = '18810'
node scripts/start-weex.mjs
# Sign in in the Chrome window, then run the dashboard in this same shell.
```

**Troubleshooting:** `ECONNREFUSED 127.0.0.1:18800` means the CDP browser is not
running, even if an ordinary Chrome window is open. Run the WEEX launcher.
`weex_trade_tab_missing` means that browser needs a WEEX futures tab. If CDP never
opens, close only the dedicated WEEX Chrome window and rerun its launcher. A
Windows or endpoint policy may prohibit remote debugging; such a policy must be
resolved by the machine administrator, not bypassed by setup.

### Prepare the dashboard after signing in

WEEX now uses the same dashboard template, styles, charts, filters, order tables
and trade-detail components as LBank and Bitbase. Its data comes from the WEEX
runner and journal. The Binance jump threshold is editable; limit-price weighting
is disabled because WEEX currently submits market entries. LBank-only account
experiment and major-entry controls are not offered as WEEX trading controls.

On Windows, double-click **START-WEEX-DASHBOARD-WINDOWS.bat**, or use the command
below. The dashboard starts with live trading off. Keep its terminal open.

```bash
npm install
```

Log in to Weex in that Chrome profile, open any futures page, then:

```bash
node src/weex/dashboard.mjs          # http://127.0.0.1:8795
```

If an older dashboard is still listening on 8795, stop its live runner first and
use `node src/weex/dashboard.mjs --port=8797`, then open
`http://127.0.0.1:8797/`. Both versions use the same live-runner lock; do not try to
start two trading runners. The shared dashboard includes Start, Stop, Restart live
and Restart project. Restarts drain the active trade and check flatness first.

New orders in this updated runner retain measured submission latency and signal
metadata. Bounded price recordings are saved under `journals/weex/price-windows/`
for the trade-detail price chart. Older journals remain readable; measurements or
price windows that were never recorded are shown as unavailable.

The dashboard starts with **live trading off**. Check the connected account and
balance, then press **Start** when you want it to trade. Restarting the dashboard
requires pressing Start again. `scripts/weex-run.mjs` is a separate auto-live
runner, and `scripts/weex-smoke.mjs` places a real micro order; neither is part of
the Chrome sign-in launcher.

`WEEX_CDP_PORT` overrides the debugger port. `WEEX_DASHBOARD_PORT` overrides the page
port.

## What runs

- `feed.mjs` — depth books through the page's socket, pooled because the server stops
  honouring subscriptions past ~100 channels per socket.
- `paper-runner.mjs` — the same jump detector and gap rule as Bitbase. Entries fire on
  the Binance jump alone; the venue gap is recorded but not required (`gateOnGap`).
- `live-runner.mjs` — sizes from the margin requirement, sets leverage per contract,
  market (IOC/taker) entry, timed close, verifies flat afterwards.
- `adapter.mjs` — signing, orders, positions, catalogue, fees.
- `contracts.mjs` — symbol to contract-id map, seeded and learned from the catalogue.
- `bridge.mjs` — a localhost RPC bridge to the page. **Inert on https pages**: Chrome
  blocks `ws://`/`http://` to localhost from a secure origin. It buys ~33 ms when it
  works; the CDP hop it replaces is cheap anyway.
- `dashboard.mjs` — status, start/stop, threshold, signals and trades.

## Numbers measured on this venue

| what | value |
|---|---|
| CDP evaluate round trip | 33 ms |
| signed API call | 600–900 ms |
| signal → venue ack | ~977 ms |
| gap after a Binance jump | max 44 bps, median **−12 bps** |
| taker fee | 0.08% (16 bps round trip) |
| max leverage | 400x on BTC, 10–75x typical on alts |

**Expect sparse trades.** The venue's book tracks Binance closely, so the gap the
strategy needs is usually gone by the time an order would arrive. The 100 bps detector
threshold is carried over from Bitbase and is almost certainly too high here.

## Known gaps

- Entry sizing uses the leverage confirmed by WEEX, capped by the contract's
  leverage tier. A requested 50x does not mean every contract permits 50x.
  Unconfirmed leverage updates skip the entry instead of being cached as ready.
  Background leverage preparation is sequential and pauses when account data is
  stale; it does not send a six-request burst.

- "Live runner" describes its armed state, not a guarantee that the private API
  is healthy. The updated runner blocks new entries after 15 seconds without a
  successful account refresh and the dashboard labels that pause explicitly.
  Existing exits continue to be managed. A browser preflight returning HTTP 521
  with `PreflightMissingAllowOriginHeader` means private requests cannot complete;
  price books alone do not prove account/order connectivity. This can affect the
  website's own private requests as well. Do not disable browser CORS/security to
  hide the error or treat a cached balance as a fresh account check.

- Their edge fails CORS preflight in bursts (`OPTIONS` → 521, no `max-age`), which
  shows up as `Failed to fetch`. Transient errors are retried three times and no longer
  halt the runner.
- The private order socket (`wss://ws-gateway2.weex.com/api/v1/private/ws`) refuses
  every handshake tried — token, uuid, both hosts, with and without a login frame.
  Cracking it is the only remaining way to cut latency below ~0.9 s.
- Contract ids come from `getContractMetaData`; the map is cached in
  `journals/weex/contracts.json` and thrown out with the journal if it is deleted.

## Tests

```bash
node src/weex/contracts.test.mjs
node src/weex/live-runner.test.mjs
node scripts/weex-smoke.mjs        # live: one micro round trip
```
