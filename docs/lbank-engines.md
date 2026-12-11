# LBank futures engines on another server

## Identify the engine for the signed-in account

Open the [BTCUSDT futures page](https://www.lbank.com/futures/btcusdt) after signing in. Wait for the redirect to finish. Repeat this check whenever you change accounts.

| Final trading page | Account engine | System label in LBank API Management |
| --- | --- | --- |
| `/futures/btcusdt` | V2 (Classic futures) | Old Trading Engine |
| `/perpetual/btcusdt` | V3 (perpetual) | New Trading Engine |

LBank assigns the engine to the account. To upgrade an existing V2 account or request V3 API trading access, contact LBank. LBank says that an upgraded account loses V2 API access. [Engine FAQ](https://www.lbank.info/apidocs/guides/faq/) · [Account migration guide](https://www.lbank.info/apidocs/guides/v2-to-v3/)

## Run V2 on the destination server

1. Stop the live runner on the source server before handing the same account to another runner. Check the exchange for positions that still need management.
2. On the destination, clone this repository or update the existing checkout with `git pull --ff-only origin main`.
3. Follow the [dashboard setup](../README.md#quick-start-on-windows), sign in to the intended account in its dedicated Chrome window, and check the final trading URL above.
4. For a V2 account, the dashboard's **Start** launches the Classic runner.

## V3 support in this release

The [V3 transport](../src/live/lbank-new-engine-transport.mjs) translates broker operations for IOC entries, reduce-only market exits, cancellation, position and wallet reads, fills, and leverage verification. It expects an authenticated client supplied by its caller. The GitHub dashboard still starts the Classic transport. A fresh clone cannot start live V3 trading by changing an environment variable or clicking **Restart project**.

For a V3 account, leave the Classic runner stopped. This release includes the order mapping. The installed Chrome session client that sends the private web requests is outside this release.

To check the published adapter offline, run `node --test src/live/lbank-new-engine-transport.test.mjs` from the repository root. The test uses simulated exchange responses.
