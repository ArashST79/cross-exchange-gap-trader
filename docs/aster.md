# Aster — Binance jump strategy

This venue uses the shared LBank/Bitbase execution dashboard and Aster's official
V3 futures API. It does not need a CDP trading browser or browser session tokens.
A normal Chrome window is used only for the account's Pro API setup.

## Strategy

- Binance USDT perpetual trade prints trigger a 100 bps move within 300 ms, with
  one confirmation, matching the selected WEEX/Bitbase preset.
- Fresh Aster and Binance top-of-book quotes are required. A positive intervenue
  gap is rechecked after contract preparation. At the IOC limit, the retained gap must exceed the quoted round-trip taker fees; otherwise the signal is skipped.
- Entry is a price-capped LIMIT order with IOC time in force. There is one managed position at a time.
- Quantity uses 90% of available USDT including taker fees, decimal limit-lot
  filters, and 90% of the contract's confirmed notional cap. Requested leverage
  is up to 50x, capped by venue tiers and confirmed before sizing.
- A contract prepared too late for a fresh signal waits for the next signal.
- After the entry fill is verified, a randomly selected 1–2 second deadline
  triggers a market close. One-way closes use reduce-only; hedge closes specify
  the matching position side. The account must then verify flat.
- Stale account data blocks new entries. An order request with an unknown outcome
  is queried by its unique client order ID, never blindly resubmitted. An
  unresolved trade halts the runner and prevents a blind restart.

These are execution rules, not a promise that a signal will fill profitably.

## Windows setup

1. Install Chrome. Run `npm ci` in this checkout to install the pinned Node
   dependencies (Node.js 22.18 or newer).
2. Run `powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/install-aster-desktop.ps1`.
3. Open **Aster Sign In** on the desktop, or visit
   https://www.asterdex.com/en/api-wallet. Connect your own wallet or email
   account and authorize a dedicated Pro API Agent Wallet yourself.
4. Open **Aster Dashboard**, or double-click **START-ASTER-WINDOWS.bat**. Open
   http://127.0.0.1:8798/ and keep the dashboard terminal open. If a dashboard is
   already running on that port, use it rather than opening a second copy.
5. In the local setup form enter the Agent address and Agent private key. The
   main account address is optional for registered Agents that support Agent-only
   authentication; it can also be supplied explicitly. The application verifies
   that the key matches the supplied Agent address. Never use the main wallet key.
6. Check the displayed available balance, account status, and selected threshold.
   Press **Start** to enable live trading. Setup and process startup alone do not
   enable trading.

The Windows bootstrap prepares a checksum-verified Node runtime if needed.
Dependencies still need `npm ci` once; they are not silently downloaded during
account sign-in. On other platforms:

```sh
npm ci
npm run dashboard:aster
```

`ASTER_DASHBOARD_PORT` changes the local port. `npm run aster:check` performs a
public connectivity test and, when configured, signed account reads. It never
places an order, changes leverage, or creates an API Agent.

## Local credentials and recordings

- Credentials: `runtime/aster-agent.local.json` (ignored by Git). The HTTP API
  never returns the saved key. The setup form clears its key field after saving.
- Trading journal and lock: `journals/aster/<agent-address>/`. Start refuses open
  positions, live orders, missing permissions, or unresolved previous intents.
- Price windows: `journals/aster/price-windows/`. These are bounded samples of
  locally received prices around attempts, with exchange timestamps retained.
- Controls: Start, Stop, Restart live, Restart project, and live Binance jump
  threshold. IOC price weighting is fixed at 40% toward Binance. LBank-only
  experimental schedules and Fee Mode are not Aster controls.
- This integration currently records locally. R2 upload is not configured by
  merely connecting an Aster Agent.

To replace an Agent, stop the runner and save the new configuration locally.
Revocation, Agent permission approval, and any deposit are completed on Aster by
its account owner. Aster may reject private requests until its account access
requirements have been met; such an error is displayed without enabling trading.

## Verification and limitations

```sh
node --test
npm run aster:check
```

Offline tests cover exact EIP-712 signing, unique microsecond nonces, available
margin, decimal quantity filters, unknown order outcomes, hedge/one-way closes,
stale-data guards, dashboard origin checks and local credential redaction. Public
feed tests and account checks do not establish a successful live fill. No
artificial live micro order is sent by the setup commands.

Official references:
- https://github.com/asterdex/api-docs
- https://asterdex.github.io/aster-api-website/asterCode/authentication/
- https://www.asterdex.com/en/api-wallet

## Explicit micro test

The account owner can request a real test round trip with:

```sh
node scripts/aster-micro.mjs             # read-only plan
node scripts/aster-micro.mjs --execute   # real entry and close
```

Stop the strategy first. The test acquires the same Agent lock, requires a flat
account, chooses the smallest suitable ETH/BNB/ASTER lot above the venue minimum,
and refuses more than 10 USDT notional or 10% of available margin. It confirms the
entry fill, sends the matching market close, and verifies no remaining positions
or open orders. Unknown outcomes are never blindly replayed. The shared journal
labels these orders **Micro test**, separately from Binance-jump strategy entries.
The verification report is local at `runtime/aster-micro-verification.json`.

## IOC entries and request budget

Strategy entries use LIMIT + IOC with the price 40% from the fresh Aster touch toward the Binance opposite touch. Buy limits round down and sell limits round up to the exchange tick. Unfilled quantity cancels; partial fills close only the actual executed quantity after the existing 1–2 second hold. Exits remain reduce-only market orders in one-way mode, or matching position-side market orders in hedge mode.

Account polling is coalesced and cached for 4.5 seconds, keeping its original observation time. Position mode is cached for 60 seconds. Startup and post-trade flat checks force a new account read. New entries pause at reported weight 1800 to reserve room for closes, and HTTP 429/418 causes an account polling cooldown. Unknown order results are queried by their client ID and never blindly replayed.

After stopping the runner, `node scripts/aster-reconcile.mjs` reads the last unresolved entry and its recorded close from the exchange. `--record` appends recovery only when both terminal outcomes match and the account is flat; it sends no orders.

Sizing also reserves margin for an adverse entry-to-mark-price difference, using fresh Aster websocket mark prices. Mark data older than three seconds pauses new entries. This changes the initial calculated quantity; rejected orders are not automatically resubmitted or repeatedly shrunk.

The direct HTTP client keeps up to four connections warm for 60 seconds with pipelining disabled. This avoids repeatedly opening TCP/TLS connections between five-second account checks. It does not retry order submissions. A three-sample public-endpoint probe showed warm requests around 12–20 ms versus 22–23 ms after default idle connection expiry; this is a transport measurement, not a claim about order acknowledgement latency.
