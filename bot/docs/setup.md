# Setup and operation

## One-command LBank setup

Install Google Chrome. Extract the project ZIP, then double-click `START-WINDOWS.bat` on Windows. If Node.js is missing or too old, the Windows launcher downloads a project-local Node.js 24 from nodejs.org, verifies the published SHA-256 checksum, and uses it without an administrator install. Alternatively, with Node.js 22.18 or newer installed, run `npm start` from the project directory on Windows, macOS or Linux.

The launcher prepares `.env`, starts Chrome with a dedicated persistent profile and a loopback debugging port, waits for you to sign into LBank, starts the dashboard, and opens it with launch controls enabled. You must press **Start** yourself to launch trading. Setup never submits orders or restarts a runner.

Repeat the same command on later visits. Keep Chrome open; your login is stored in the dedicated profile. If you already configured a reachable debugging browser at `CDP_PORT`, the launcher uses it. Existing configuration is preserved except that setup sets `DASHBOARD_ALLOW_LBANK_START=1`, `LBANK_ENABLE_LIVE=0`, and `CDP_HOST=127.0.0.1`.

If Chrome is not found, install it or set `CHROME_PATH` in `.env`. For a locked dedicated profile or a missing debugging port, close that profile's Chrome window and retry. If a non-Chrome service occupies `CDP_PORT`, choose a free port in `.env`. Set `DASHBOARD_PORT` for a fixed dashboard port; otherwise setup finds a free port from 8793 through 8803. Errors from the background dashboard are logged in `runtime/dashboard.log`.

## OpenClaw with DeepSeek Flash

1. Install the official OpenClaw distribution for your operating system. Follow its Windows or platform-specific instructions, then check `openclaw --version`.
2. Install the official DeepSeek provider and run onboarding. Enter a new DeepSeek key at OpenClaw's prompt and keep it in local OpenClaw secret storage.
3. List the provider's models, select the Flash model, then check the active model and gateway. The provider catalog currently lists `deepseek/deepseek-flash` as the Flash alias.

```sh
openclaw plugins install @openclaw/deepseek-provider
openclaw onboard --auth-choice deepseek-api-key
openclaw models list --provider deepseek
openclaw models set deepseek/deepseek-flash
openclaw models status
openclaw gateway status
```

The official guides cover [OpenClaw installation](https://docs.openclaw.ai/install), [the DeepSeek provider](https://docs.openclaw.ai/providers/deepseek), and [model selection](https://docs.openclaw.ai/cli/models).

An operating prompt for OpenClaw:

> Work in this repository. Read the README and strategy guide. Run the offline tests and a 60-second monitor session first. Report feed coverage, signals, why candidates were skipped, and the latest journal path. Keep exchange credentials and browser data local. Only run the live command when I explicitly request live trading.

## Test and monitor

Use Node.js 22.18 or newer. Tests and the public market monitor require no third-party npm dependencies. The monitor writes a JSONL journal under `src/bitunix/`.

```sh
npm test
npm run monitor -- 60
npm run monitor:lbank -- 60
npm run paper:lbank -- 60
npm run dashboard
```

The [shared dashboard](adapters.md#feed-the-dashboard) opens at `http://127.0.0.1:8793/` and displays monitor, paper, and live journals. The dashboard can also control the LBank runner when live launch is configured. Port 8793 can be changed with `npm run dashboard -- 8794`. See the [LBank guide](lbank.md) for its venue-specific setup.

Click a closed Bitunix position and expand **Millisecond timeline** for its order events, nearby Binance trades, and the venue-reported entry fill second. A signed-in local Bitunix browser session lets the dashboard recover fill times when the journal lacks deal records. The dashboard caches historical timelines under the journal directory and marks older or unavailable data in the detail view.

## Browser transport and live execution

The live adapter attaches to a Bitunix tab through local Chrome DevTools Protocol (CDP). Use a dedicated Chromium profile with remote debugging bound to loopback, open the Bitunix futures page, and sign in interactively to your own account. The default CDP port is `18801`. Set `BITUNIX_CDP_PORT` to the port for your browser profile. Treat this port as equivalent to access to the signed-in session and keep it off public and shared interfaces.

OpenClaw can start a managed browser profile. Check your version's command and debugging port with the [OpenClaw browser CLI guide](https://docs.openclaw.ai/cli/browser). Without OpenClaw, a local Windows example for Chrome is:

```powershell
$chrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
& $chrome --remote-debugging-address=127.0.0.1 --remote-debugging-port=18801 "--user-data-dir=$env:LOCALAPPDATA/BitunixRunnerChrome"
$env:BITUNIX_CDP_PORT = '18801'
```

Chrome may require a non-default user data directory for remote debugging. [Chrome remote debugging guidance](https://developer.chrome.com/blog/remote-debugging-port)

The browser order adapter uses the signed-in Bitunix web application's transport. Its private request and response schemas can change. A separate optional read-only account command supports official Bitunix API-key credentials in `BITUNIX_API_KEY` and `BITUNIX_API_SECRET`. OpenClaw's DeepSeek key is unrelated to either exchange.

```sh
node src/run-bitunix.mjs --check-account
node src/run-bitunix.mjs --live ETHUSDT 0.003
node src/run-bitunix.mjs --live-all
node src/run-bitunix.mjs --stop-live
```

The ETH command waits for a qualifying setup and allows one filled entry of up to the given base quantity. The all-pair command runs continuously with one lifecycle at a time and targets 70–100% of available margin at the contract's verified leverage. Read the strategy sizing section before authorizing either live command. Startup requires a verified flat account and an exclusive process lock. The stop command blocks new entries and closes and verifies a position the runner already manages, if any. If a process stops with an unresolved result, reconcile positions, orders and deals before clearing its lock.
