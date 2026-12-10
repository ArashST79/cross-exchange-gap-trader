# Automation

The automation layer on top of the trading bot (in [`../bot`](../bot)):
one Linux controller VPS provisions, bootstraps, monitors and retires LBank bot
VPSes on Kamatera. Each bot VPS runs one copy of the bot's LBank cycle runner
with its own Chrome profile and account, stops automatically when its profit
target is hit, and is destroyed only after the runner has verified a flat
account. The bot's manual flow (`START-WINDOWS.bat`, dashboard Start button) is
replaced here by controller commands and agent-driven automation.

This folder is self-contained: it ships the bot code to each VPS from
`../bot`, so run its commands from the repository root (the controller resolves
`../bot` and `runtime/` relative to this folder).

## Layout

| File | Runs on | Purpose |
| --- | --- | --- |
| `automation/controller.mjs` | controller VPS | CLI: verify / create / bootstrap / status / halt / terminate / awaitCode / deliverCode |
| `automation/kamatera.mjs` | controller VPS | Kamatera API client (JSON Bearer API + proven form path for scripted creates) |
| `automation/fleet-state.mjs` | controller VPS | per-bot lifecycle state, JSONL event log + snapshot |
| `automation/remote.mjs` | controller VPS | remote transport into bot VPSes (SSH only, Ed25519, EncodedCommand) + first-boot bootstrap generator |
| `automation/agent-bundle.mjs` | controller VPS | reads agent source for pushing (`botAgentSource()`) |
| `automation/agent-source.mjs` | bot VPS as `C:/gapbot/agent.mjs` | loopback HTTP agent: start-runner, halt-drain, status, login-state, fill-verification |
| `automation/mail.mjs` | controller VPS | mailbox pool: allocate bot↔mailbox binding, poll IMAP, extract verification code |
| `automation/mail-imap.mjs` | controller VPS | minimal IMAP client (built-in modules only) |
| `automation/funding.mjs` | controller VPS | mother→child funding over BSC/BEP20, deposit-address/await/transfer/drain |
| `automation/mailboxes.json` | controller VPS | the mailbox pool (credentials; chmod 600, never commit real values) |

## Controller VPS (live)

The controller itself runs on a permanent Kamatera Linux VPS (TASK C, Dec 2026):

- name `lbank-controller`, server id `f45fc677-b132-44b6-a0dd-b670952708e6`
- IPv4 `45.130.166.94`, Ubuntu 24.04, Node v22, project at `/opt/lbot`, secrets
  in `/opt/lbot/.env` (chmod 600)
- billing: **hourly** (~$0.058/h ≈ $42/mo); acceptable while the pipeline is
  being proven — revisit a committed monthly plan later
- created via the proven form path with an SSH pubkey installed for root;
  SSH access survives reboot (verified live)
- its SSH key is kept outside the repo copy as well (`automation/lbank-controller*`
  locally) — never terminate this server: it is the fleet's control plane and
  holds `runtime/bots/*` per-bot private keys

## Runner integration (base script additions, in `src/run-lbank-cycle.mjs`)

- `LBANK_PROFIT_TARGET_USDT=100` arms a drain when the account balance rises that
  far above the session's starting balance (`profit_target_armed` journal event,
  first successful margin refresh). On the next `flat_verified` the refreshed
  balance is compared and `profit_target_reached` flips `operatorDrain`, exactly
  like a dashboard Drain press: entries stop, existing exposure is closed, the
  account is re-verified flat, and only then does the process exit with a
  summary containing `startingBalance`, `balance`, `profitTargetUsdt`,
  `profitUsdt` and `success`.
- Halt-through-agent: the agent spawns the runner with an IPC channel (same
  shape as the dashboard's `startLbankRunner`) and sends the existing `drain`
  message. No new stop semantics were invented.
## Environment (controller `.env`)

```
KAMATERA_API_CLIENT_ID=...
KAMATERA_API_SECRET=...
LBANK_WEB_SIGNING_KEY_B64=...        # shared signing config, same as bot .env
FLEET_CONTROLLER_IP=45.130.166.94    # this controller; scopes bot TCP 22 to it
FLEET_SSH_USER=root
FLEET_PROFIT_TARGET_USDT=100
FLEET_DC_SEQUENCE=AS-TY              # Tokyo zone, verified via config generator
FLEET_CPU=4B                         # 4 vCPU General Purpose
FLEET_RAM_MB=10240                   # 10 GB
FLEET_DISK_GB=40                     # 40 GB SSD
```

Tokyo (`AS-TY`) is the fleet default because latency to Binance/LBank drives the
strategy; the zone and the Windows Server 2025 Standard image
(`AS-TY:6000C291dfa2b90f207cd1b4e578043a`) were verified against Kamatera's
config generator. The create call still re-verifies the zone against the API and
fails loudly (`kamatera_datacenter_invalid`) if it is wrong.

## Operator flow

```sh
node automation/controller.mjs verify               # read-only: zone/image/spec check
node automation/controller.mjs create               # provisions one hourly Windows VPS (first-boot SSH bootstrap baked in)
node automation/controller.mjs bootstrap <botId>    # pushes agent + .env, allocates mailbox
node automation/controller.mjs status
node automation/controller.mjs awaitCode <botId> [min]    # polls the bot's mailbox over IMAP for the verification code
node automation/controller.mjs deliverCode <botId> <code> # pushes a manually extracted code to the agent
node automation/controller.mjs halt <botId>         # drain via agent; verifies flat
node automation/controller.mjs terminate <botId>    # destroy; only from draining/done/failed
```

## Remote transport (proven, Task 3 closed)

SSH only, Ed25519 key-only, PowerShell over `-EncodedCommand`:

- **First boot**: `cloudcli server create ... --script-file bootstrap.ps1` —
  Kamatera writes the script to `C:\Windows\Temp\startupScript.ps1` and executes
  it on first boot. Proven live: SSH reachable ~11 min after create with zero
  manual guest access; sshd survives reboot (`REBOOT_PERSISTED=yes`). Raw
  multiline PowerShell fails here — everything travels as one base64
  EncodedCommand line (the raw form's here-string quoting was mangled by the
  script writer). The bootstrap payload is generated at create time by
  `automation/remote.mjs` → `bootstrap(publicKey)`. The static `automation/bootstrap.ps1`
  is the artifact used in the fresh-boot proof.
- Known Windows OpenSSH gotchas baked into the generator: explicit
  admin+SYSTEM ACLs (with `(OI)(CI)` inheritance) on `ProgramData/ssh` and its
  `logs` dir, key-only auth config in `sshd_config`, inbound TCP 22 firewall rule.
- After first boot the controller drives the guest over SSH: `run(script)`
  (PowerShell stdout), `ready()` poll, `push()` file streaming via base64+stdin,
  plus agent actions `halt-drain`, `status`, `fill-verification`.
- Firewall note: when `FLEET_CONTROLLER_IP` is set, the create-time bootstrap
  scopes inbound TCP 22 to that IP (`-RemoteAddress` on the firewall rule).
  During development without a controller it stays open to any source.

## Funding automation (mother → child wallets, BSC/BEP20)

`automation/funding.mjs` moves funds through the fleet without any manual wallet
work. One **mother wallet** holds the operating reserve (key on the controller
only, `MOTHER_PRIVATE_KEY` in `.env`); each LBank account is a **child** funded
through its own fresh LBank BEP20 deposit address (BSC, chainId 56, ~15
confirmations, minQty 0.0001 USDT).

Live-proven API paths (all called from the signed-in tab via the agent transport):

- deposit address: `POST /lbk-api/coin-wallet-center/wallet/address/deposit/firstQuery`
  with `{assetCode: 'usdt', assetFlag: 'bep20(bsc)'}` → addressList → BEP20 address
- spot→futures: `POST /lbk-api/contract-asset-center/transfer`
  `{asset: 'USDT', amount, type: '1', openAccount: 'true'}` (type `'2'` is
  futures→spot)
- futures account: `GET /lbk-api/coin-wallet-center/asset/account/getFutureAccount`
- spot assets: `GET /lbk-api/coin-wallet-center/customer/asset/condition/all?...`

The mother→child transfer is a plain EIP-155 BNB transaction built and signed on
the controller (no npm deps — keccak-256 and secp256k1 are inline, validated
against the EIP-155 reference vector). On-chain confirmation is watched via
`eth_getTransactionReceipt`; the venue credit is confirmed by polling the child
spot balance through the SSH transport.

```sh
node automation/funding.mjs status                       # mother balance + per-bot funding state
node automation/funding.mjs deposit-address <botId>      # fetch + persist the child's BEP20 deposit address
node automation/funding.mjs fund <botId> <bnbAmount>     # sign + broadcast mother → child
node automation/funding.mjs await-deposit <botId> [min]  # wait for tx receipt + venue credit
node automation/funding.mjs transfer <botId> <usdt>      # child spot → futures (arms the runner)
node automation/funding.mjs drain <botId>                # child futures → spot (full balance)
```

Secrets: `MOTHER_PRIVATE_KEY` (controller `.env` only, never printed, never
committed) and optional `BSC_RPC_URL` (default `https://bsc-dataseed.binance.org`).
Every funded bot records its deposit address, tx hash and amounts in fleet state,
so the mother↔child mapping survives controller restarts.

Withdrawal (child → mother) is the one step still manual or to be wired next:
the wallet-center withdraw endpoint requires a signed request shape that has not
been probed live yet; `drain` already completes futures→spot and reports the
spot balance ready to withdraw.

## Mail handling (mailbox pool — current plan)

Accounts burn out after 2–3 hours, so signups must be automatable. The starting
stack is a pool of manually created Gmail mailboxes (no custom domain, no
catch-all — that is the later upgrade path when the pool runs dry). The
controller polls each mailbox over IMAP and ships verification codes to the
bot's agent; agents never hold mail credentials.

### One-time setup per mailbox (~20 min total for 10)

1. Create the Gmail account (hand-created, human-shaped; these are consumed —
   one mailbox funds one LBank account, never reused after a signup).
2. On the account: enable 2FA, then generate an **App Password**. That string
   is the IMAP credential; it is entered once into `mailboxes.json` and never
   used interactively again.
3. Add an entry to `automation/mailboxes.json`:

```
[ { "email": "fleetbot07@gmail.com", "imapPassword": "xxxxxxxxxxxxxxxx" },
  { "email": "fleetbot08@gmail.com", "imapPassword": "yyyyyyyyyyyyyyyy" } ]
```

Set the file's permissions to owner-only (`chmod 600`). The file lives on the
controller only and is never committed with real values.

### How the controller uses it

- `allocate(botId)` draws an unused mailbox from the pool and binds it to the
  bot in fleet state (one bot ↔ one mailbox for life; the mapping is what makes
  account recovery possible later).
- `awaitVerification(mailbox)` opens an IMAP session (`imap.gmail.com:993`,
  app-password auth), watches for LBank's verification message to that
  address, and extracts the code or link (configurable patterns — LBank's
  format is discovered at first live signup).
- The extracted code is pushed to the bot's agent via the transport
  (`POST /fill-verification {code}`), and the agent completes the signup in
  the bot VPS's own Chrome. No human touches a verification flow after setup.
- All transitions (allocated, code seen, code delivered, signup completed) are
  machine-readable JSON events in fleet state.

### Scaling past the first 10

When the pool is spent, either create more mailboxes (the pool is just a JSON
file) or upgrade to an owned domain with catch-all routing (one credential,
infinite aliases) — the mail module treats both as the same "signup identity
pool" interface, so swapping is config, not code.

### Verification

```sh
node automation/mail.mjs selftest [mailboxIndex]   # opens a live IMAP session to the pool entry
node automation/mail.mjs allocate <botId>          # binds an unused mailbox to a bot
node automation/mail.mjs await <botId> [minutes]   # polls IMAP until a verification code/link arrives
```

`selftest` proves connectivity with the app password before any live signup;
`await` confirms extraction end-to-end (send a test mail to the address).

## Safety rules encoded here

- Termination is refused unless the bot state is `draining`, `done` or `failed`;
  the runner itself refuses to exit until `broker.account()` returns flat with
  zero open orders (final verification in the runner's summary path).
- Hourly billing only — bots are created, run, and destroyed.
- Image IDs are resolved at runtime from `GET /server/options/images/{dc}`; a
  missing Windows image fails loudly instead of booting the wrong OS.
- Every IP ever issued per datacenter is recorded; `create` passes them as
  `excludeIps` so a reused IP fails loudly and the operator rotates zones.
- Bot agent listens on loopback only; the controller reaches it through the
  remote transport (SSH), never a public port.
