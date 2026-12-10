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

```bash
npm install
```

Log in to Weex in that Chrome profile, open any futures page, then:

```bash
node src/weex/dashboard.mjs          # http://127.0.0.1:8795
```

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
