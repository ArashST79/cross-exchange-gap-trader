# LBank reliability update — version 1.1.1

This release applies conservative execution and account-state changes to the supplied project. It does not change the strategy to disguise automation or infer undocumented exchange risk thresholds. It has been validated offline using simulated exchange responses; it has not been deployed to a VPS, connected to a live account, or used to send orders during development.

## What changed

| Area | New behavior | Practical effect |
|---|---|---|
| Request scheduling | A shared, atomic scheduler paces reads and bounds their queue. Critical reconciliation reads have priority and reserved queue capacity. | Concurrent tasks cannot independently bypass the configured read spacing or fill every queue slot with background work. |
| Throttling | Read retries are bounded. HTTP rate limits and `Retry-After` are honored. Writes are never automatically replayed. A write refused locally before dispatch is distinguished from an uncertain network outcome. | Avoids retry bursts, duplicate submissions, and stale queued entry orders. A server cooldown can also delay management requests; priority does not bypass that cooldown. |
| Repeated reads | Concurrent identical transport reads, instrument-rule reads, and order-fill lookups are coalesced. Write start and settlement invalidate in-flight read generations. | Reduces overlapping lookups without reusing a pre-mutation in-flight read for post-mutation reconciliation. Later fill-history queries still scan all required pages; completeness is not assumed from the first page. |
| Leverage setup | Reuses one startup position snapshot. Skips a leverage write only when the venue explicitly reports both configured directions at the required value. | Avoids a verified redundant write. When either direction is unknown, the existing authorized setup write remains. Authorization and leverage limits still apply to the skip path. |
| Entry permission | An explicit restriction, authentication/access refusal, or account-identity change latches a separate persistent entry block. | Becoming flat or restarting does not clear the block. Both gap and random-major entries obey it. The local block does not prohibit protective reduce-only closes or cancellation; the exchange and transport can still refuse them. |
| Account verification | Requires successful HTTP and business responses. Missing or malformed position quantities cannot establish flatness; unresolved order quantities count as open exposure. | A bad response cannot silently authorize a new entry or clear a local restriction. |
| Account ownership | Uses the authenticated account's stable identity to acquire a cooperative lock outside the project folder. The browser identity is pinned and checked before a private request is sent. | Two updated cooperating runners cannot trade the same account through different runtime folders on the same host and shared state directory. Switching browser accounts stops requests instead of silently trading under the wrong lock. |
| Shutdown | Waits for active trade-management work before closing transport and releasing the account lock. | A deadline or stop cannot release the lock merely because an interval was cleared while its callback was still managing a trade. |
| Diagnostics and dashboard | Retains sanitized response reasons and bounded operational summaries. The dashboard displays a separate new-entry pause. | Helps compare affected and unaffected runs without guessing that account age, Japan hosting, or round-the-clock operation caused a flag. |

## Strategy behavior retained

The update does not retune gap or jump thresholds, price caps, entry sizing, leverage targets, margin fractions, exit-gap logic, stop logic, maximum holds, cooldowns, randomization, the daily schedule, or random BTC/ETH/SOL orders. Existing runtime settings must be retained when moving to the new folder.

The transport and permission changes intentionally alter behavior when requests contend, the venue throttles/refuses access, or another cooperating process already owns the account. These conditions may reduce eligible trades or add read latency. Offline tests verify program behavior, not future profitability or the exchange's undisclosed risk scoring. If the trading strategy itself is restricted by the venue, request cleanup cannot make it permitted.

During shutdown, the cycle runner keeps market feeds and account ownership while active management drains. If this run may have sent an order and final exposure remains unknown or nonflat, it reports that shutdown is waiting and keeps the lock while checking for verified flatness. This does not introduce forced liquidation or a new exit strategy. An unresolved account can therefore require operator attention before shutdown finishes.

## Upgrade an existing VPS or desktop installation

1. In the old dashboard, choose **Stop**. Let existing management finish, and verify that the account is flat and has no open orders. If the old runner reports unresolved exposure, resolve that before switching versions. Do not force-kill a process that is still managing a position just to perform this upgrade.
2. Keep the old folder as a backup and extract the new ZIP into a separate folder.
3. Copy your existing private `.env` locally. Preserve the existing runtime directory containing the saved settings and schedule. If `.env` already sets an absolute `LBANK_RUNTIME_DIR`, retain that path. Otherwise copy your existing `journals/lbank-cycle/` directory to the same relative location in the new folder, or configure its absolute path. No private credentials, browser profiles, or live account state have been added to this release ZIP.
4. Use the same OS user as before. The account-state directory is separate from `LBANK_RUNTIME_DIR`; keep its location stable across project copies and future upgrades. Stop every older runner first: older versions do not participate in the new account lock.
5. Launch using your existing command or launcher. If a dashboard from the old folder is still running, stop it after the bot has finished before launching the updated dashboard; setup deliberately reuses an existing reachable dashboard. Review the saved controls and schedule before pressing **Start**.

Node.js 22.18 or later is still required. The project still has no runtime npm dependencies. There is no required change to your VPS region, network identity, trading schedule, or trading parameters in this update.

## If new entries are paused

The pause is separate from flat/exposure recovery. Temporary throttling and ordinary order rejection do not by themselves become a persistent permission block. Explicit permission/authentication/restriction evidence does, including a browser account switch. A corrupt or mismatched local restriction file also fails closed.

With the same signed-in browser, OS user, and account-state configuration, inspect the local state:

```sh
npm run lbank:restriction -- status
```

Resolve the underlying access issue first: for example, renew an expired login or have the venue resolve an account restriction. After stopping the bot and reviewing the cause, the following command performs fresh flat/no-open-order checks and clears only this program's local entry block:

```sh
npm run lbank:restriction -- clear --reviewed
```

The clear command takes the same account lock, so it cannot run concurrently with an updated writer. It does not place orders, change leverage, or remove an exchange-side restriction. Successful account reads alone do not establish that the venue permits new orders; the explicit review is still required. Any new restriction response latches the block again.

Clear also refuses if the verification requests themselves reveal a fresh restriction or if another restriction arrives while local clearance is being persisted.

After a crash, a writer lock is not silently removed. `LBANK_BREAK_STALE_ACCOUNT_LOCK=1` enables recovery only when the recorded same-host owner process is confirmed dead; a live, foreign-host, corrupt, or unverifiable owner remains blocked. The review command has the equivalent `--break-stale-lock` option. A stale acquisition guard requires manual review with all writers stopped. Do not delete state or choose a new directory merely to bypass a block.

## Local configuration and account-lock scope

| Setting | Default | Meaning |
|---|---|---|
| `LIVE_QUERY_MIN_GAP_MS` | `130` | Local minimum spacing for reads; this is an existing configuration value, not a claimed official LBank limit or a safe number of trades. Explicit zero-gap callers no longer bypass it. |
| `LIVE_ALL_REQUEST_MIN_GAP_MS` | `0` | Optional additional minimum spacing across all requests. The default adds no fixed mutation delay. A write with no immediately available budget is refused before dispatch instead of queued for later execution. |
| `LIVE_QUERY_MAX_QUEUE` | `128` | Maximum pending read queue. A small portion is reserved for critical reads. |
| `LBANK_ACCOUNT_STATE_DIR` | OS-specific per-user directory | Optional absolute path for cooperative account locks, persistent restriction state, and operational status. All copies for the same account must use the same directory. |

On Linux the default state root is `$XDG_STATE_HOME/cross-exchange-gap-trader/lbank`, or `~/.local/state/cross-exchange-gap-trader/lbank` when `XDG_STATE_HOME` is unset. On macOS it is under `~/Library/Application Support/cross-exchange-gap-trader/lbank`; on Windows it is under `%LOCALAPPDATA%/cross-exchange-gap-trader/lbank`. Each account has a hashed subdirectory under `accounts/`.

This is a **cooperative local lock**, not a distributed exchange lock. It does not coordinate independent VPS machines, different OS users or state roots, older bot versions, manual browser trades, or other software. Arrange one writer operationally for those cases. The lock is based on account identity, not the browser's device identifier, a session token, or the project folder name.

The request scheduler coordinates transports sharing the browser library within one process. It does not establish a combined request quota across separate processes or machines.

## What the diagnostics mean

The runtime journal includes the account's pseudonymous key, sanitized venue responses, and explicit permission events. The account-state directory contains `operational-status.json`, refreshed at startup, during cycle-runner heartbeats, and at shutdown. The status command prints the available snapshot alongside the current permission state. A snapshot from a stopped run is historical, not a fresh exchange account view.

The operational snapshot includes the version and a hash of relevant source files, allowlisted settings and their hash, response categories/codes, recent request starts and peak, cancellations, duplicate fills, uncertain submissions, recent restrictions, and observed depth shortfalls. Retention is bounded; it is not a complete lifetime account ledger or an explanation of the venue's private classifier.

Recent signal performance separates gap and random-major trades where the journal supports that classification. It requires matched actual entry/exit quantities and known contract multipliers. `netBeforeFundingUsdt` is available only with complete observed USDT fees. Funding is unavailable and full `netPnlUsdt` stays null. Missing fees, conflicting fills, incomplete exits, and evicted history are marked incomplete rather than counted as zero-cost profit.

No randomized sleep schedule, identity rotation, artificial loss, concealment of related accounts, or migration to a different API was added.
