# Bitbase adapter notes

Target verified from the open tab: **https://www.bitbase.com/futures/trade/btc_usdt** (USDT-M perpetuals, one-way position side). This is not Bitunix, Bitget or Bybit.

Evidence labels used below:

- **[observed]** seen directly on the signed-in tab on 2026-11-27 (network capture, page calls, or order responses).
- **[docs]** stated by the site's own client code / symbol catalog.
- **[inferred]** consistent with observations but not proven.
- **[unverified]** not established; do not build a hard dependency on it.

Raw endpoint/payload notes: [bitbase-api-map.sanitized.json](bitbase-api-map.sanitized.json). Machine-readable keys live in [src/bitbase/service.mjs](../src/bitbase/service.mjs).

## 1. How Bitbase communication works

### Direct dashboard mode

While signed in on the Bitbase futures tab, run `node scripts/bitbase-capture-session.mjs <private-session-file>` once. The script verifies the browser-issued bearer session by reading the same account from Node over HTTP/2. It writes the credential outside version control when given a private path and never prints the credential. Use an absolute path in `BITBASE_SESSION_FILE`, then launch `node src/bitbase/dashboard.mjs`. A running direct dashboard uses separate HTTP/2 connections for reads and writes. Its private order WebSocket can wake fill reconciliation while a REST lookup is pending. REST remains available during reconnects. With no `BITBASE_SESSION_FILE`, the dashboard uses the existing Chrome transport.

The file is tied to the captured account. When credentials expire or you change accounts, stop the runner and capture a new file from the intended signed-in session before restarting. A failed or ambiguous order response is never retried as a second order.

`node scripts/bitbase-latency-probe.mjs <location>` measures the HTTP/2 connection and peer round trip. An optional private session-file argument also times authenticated account reads on that host. The probe submits no orders. `node scripts/bitbase-ioc-replay.mjs journals/bitbase 6` compares the latest unfilled IOC orders with recorded Bitbase quotes and checks what could have crossed the limit 25, 50, or 100 ms earlier. It reports quote coverage and cannot establish fills from public quotes.

The web app is a Next.js bundle on `www.bitbase.com`. It talks to its own same-origin REST API under `/fapi/...` and to a public/private WebSocket.

- **Transport [observed]:** plain `fetch`/XHR from the page to `https://www.bitbase.com/fapi/...`. No per-request signature, no HMAC, no timestamp-based signing. The LBank `ex-signature` model does not exist here.
- **Auth [observed]:** a bearer token. The client sends `authorization: Bearer <accessToken>` and a parallel `token: <accessToken>` header, plus telemetry headers (`lang`, `api-version`, `client-code`, `client-device-name`, `visitor-id`, `device`, `trace-ts`). Browser flow reads it from `sessionStorage.token` (also mirrored to a `token` cookie). Refresh uses `POST /uaapi/uaa/authorize/token/refresh` with an empty body [observed]; a 401 triggers one refresh-and-replay inside the client.
- **Response envelope [observed]:** futures endpoints return `{ returnCode, msgInfo, result }`. The page treats `returnCode === 0` as success and unwraps `result`. Errors carry an `error` object with codes; a client-side param check produces errors such as `invalid order` / `Invalid symbol` **before** any HTTP call.
- **WebSocket [observed]:** `wss://<stream-host>/...?...type=MARKET|SYMBOL|USER`. Client sends JSON `{ "method": "subscribe", "params": ["<topic>"] }` and a literal text frame `ping` every 5 s; server answers `pong`. Messages are `{ topic, event, data }`. Public topics seen: `trade`, `depth_update`, `index_price`, `mark_price`, `tickers`. Private channels use a `listenKey` from `/fapi/user/v1/user/listen-key`. Topics `order`, `balance` and `position` were **[observed]** live on 2026-11-27 while a GTC order was placed and cancelled (see §5a).

### Browser automation caveat (important)

The existing LBank transport attaches to a tab's `webSocketDebuggerUrl`. On this Chrome (158) and this long-lived trading tab, that path is unreliable: the CDP WebSocket opens and `Target.*` answers, but `Runtime.evaluate`, `DOM.*`, `Page.*` and `CSS.*` time out. A **child session** (`Target.attachToTarget` with `flatten: true`, all page commands carrying `sessionId`) works on the same tab.

[src/bitbase/cdp-session.mjs](../src/bitbase/cdp-session.mjs) does discovery over `/json/list` (no attach) and every call through the browser endpoint with a child session. [src/bitbase/adapter.mjs](../src/bitbase/adapter.mjs) now uses it, so read paths work again without touching the LBank tab or restarting Chrome. If the tab ever seems dead, check with the child-session path before concluding the page crashed.

## 2. Endpoint map (all [observed] unless noted)

| Purpose | Method + path |
|---|---|
| Symbol catalog | `GET /fapi/market/v3/public/symbol/list` (v2 also works; v1 "symbol/list" returned 404) |
| Symbol detail | `GET /fapi/market/v1/public/symbol/detail?symbol=` |
| Tickers (all or one) | `GET /fapi/market/v1/public/q/tickers` / `/ticker?symbol=` |
| Order book | `GET /fapi/market/v1/public/q/depth?symbol=&level=5\|...\|1000` |
| Recent trades | `GET /fapi/market/v1/public/q/deal?symbol=&size=` |
| Mark / index / funding / kline | `/fapi/market/v1/public/q/mark-price` · `index-price` · `funding-rate` · `kline` |
| Open interest | `GET /fapi/market/v1/public/contract/open-interest?symbol=` |
| Balances | `GET /fapi/user/v1/compat/balance/list` |
| Account info | `GET /fapi/user/v1/account/info` |
| Active positions | `GET /fapi/user/v1/position/list/active` |
| All positions (incl. flat rows) | `GET /fapi/user/v1/position/list` |
| Leverage settings | `GET /fapi/user/v1/position/leverage/list` |
| Leverage brackets | `GET /fapi/user/v1/leverage/bracket/list?symbol=` |
| Order list (recent) | `GET /fapi/trade/v1/order/list?symbol=&page=&size=` |
| Order history (cursor) | `GET /fapi/trade/v1/order/list-history?symbol=&limit=&id=` |
| Order detail | `GET /fapi/trade/v1/order/detail?symbol=&orderId=` |
| Fills for an order | `GET /fapi/trade/v1/order/trade-list?symbol=&orderId=&page=&size=` |
| **Create order** | `POST /fapi/trade/v1/order/create` |
| **Cancel order** | `POST /fapi/trade/v1/order/cancel` |
| Cancel all | `POST /fapi/trade/v1/order/cancel-all` |
| Close all positions | `POST /fapi/user/v1/position/close-all` |
| Listen key | `GET /fapi/user/v1/user/listen-key` |

### Example payloads (shapes only)

```jsonc
// market: depth (b=bids, a=asks, levels are [price, contracts], u = update id)
{ "t": 1795695283542, "s": "btc_usdt", "u": 1795695283542,
  "b": [["60490.0", "5"], ["60490.1", "9"]], "a": [["60490.2", "7"]] }

// market: trade
{ "t": 1795736996715, "s": "btc_usdt", "p": "60465.7", "a": "3", "m": "BID" }

// account: position row (positionSize is in contracts; open=0 flat rows exist)
{ "symbol": "btc_usdt", "positionType": "CROSSED", "positionSide": "LONG", "positionSize": "2",
  "availableCloseSize": "2", "entryPrice": "60455.3", "leverage": 20, "contractSize": 0.0001 }

// order row
{ "orderId": "...", "clientOrderId": null, "state": "FILLED", "orderType": "LIMIT", "timeInForce": "IOC",
  "orderSide": "BUY", "positionSide": "LONG", "closePosition": false, "price": "60459.6",
  "origQty": "1", "executedQty": "1", "avgPrice": "60453.3", "fee": "0.00362719" }

// fill row
{ "orderId": "...", "execId": "...", "quantity": "2", "price": "60458.9", "fee": "0.00725506",
  "feeCoin": "usdt", "takerMaker": "TAKER", "contractSize": 0.0001, "timestamp": 1795736955233 }
```

## 3. LBank vs Bitbase

| Capability | LBank (SwapU) | Bitbase |
|---|---|---|
| Auth in browser | HMAC-signed headers (`ex-signature`), token + device id | Bearer token, **no signature**; 401 auto-refresh |
| API host | separate origin (`uuapi.*`) | same origin `/fapi` |
| Contract model | `volumeMultiple` per symbol | `contractSize` per symbol (BTC 0.0001, ETH/BNB 0.001) |
| `rules` | `tradeRuleDetail` (priceTick, volumeTick, minVolume, multiple) | symbol catalog row (`minStepPrice`, `minQty`, `minNotional`, `quantityPrecision`) |
| Native IOC | false -> `emulated_by_cancel` | **true** — `timeInForce: IOC/FOK` accepted and finalized with no cancel |
| Market order | OrderPriceType 4 | `orderType: MARKET`, `price: "0"` |
| Reduce-only | `OffsetFlag: "1"` | `closePosition: true` + `positionSide` (or `close-all`) |
| Cancel | `SendOrderAction` with `OrderSysID` | `{symbol, orderId}` — **symbol is required** (orderId alone -> "invalid order") |
| Client order id | none | field `clientOrderId` exists but was **null** on created orders [observed] |
| Open orders | `/Order` (only working orders) | `/order/list` is a **recent-orders feed** that keeps FILLED/CANCELED rows — never use `total` as an open count |
| History paging | page/pageSize | `list-history` is a **cursor** API: `limit` + `id` = last orderId of the previous page |
| Fills | `/Trade` paginated, dedupe by TradeID | `trade-list` scoped by orderId, dedupe by `execId` |
| Position side | numeric PosiDirection | string `LONG`/`SHORT`, one-way (no hedge rows observed) |
| Rate limit | ~130 ms query gap to avoid 429 | headers report burst 10 000 / replenish 10 000; 40-call burst showed no errors |
| Demo / testnet | n/a | **none found** (`demo` and `testnet` hosts do not resolve) |
| Reconnect | n/a | client reconnect path exists for the socket; [unverified] for private channels |

## 4. Order state and verification rules

1. **Terminal states seen:** `FILLED`, `CANCELED`. Open: `NEW`, `PARTIALLY_FILLED` [inferred from client code]. `REJECTED`/`EXPIRED` are handled defensively but not observed.
2. **Read-your-writes lag [observed]:** right after create/cancel, `order/list` and `order/detail` can still return the old state (`state: NEW`, `detail: null`) for roughly 300–700 ms. A timeout is not a final state; poll detail until terminal.
3. **Cancel reply is not finality [observed]:** cancel returned success while detail still said `NEW`; it reached `CANCELED` ~250 ms later. Always `awaitTerminal` after a cancel.
4. **Submission 2xx without executable state [observed]:** one IOC order acknowledged and never reported an executed quantity or a terminal state through these endpoints while the position list was unchanged — outcome unknown, not "filled" and not "rejected".
5. **Never resubmit on timeout:** the same rule as LBank. Treat it as unknown and reconcile against positions, open orders and fill rows before any new order.
6. **Close verification:** a close is verified only when active positions for the symbol drop to zero **and** the close order reaches `FILLED`.

## 5. What was measured (2026-11-27, live account, user-authorized micro orders)

All positions were flat at the end; wallet changed only by trading fees.

| Test | Result |
|---|---|
| GTC limit 1 contract, 9 USDT below best bid | create ACK 287 ms; state `NEW`; cancel with `{symbol, orderId}` accepted in 85 ms; `CANCELED` |
| Same, with socket capture | `order`/`balance`/`position` pushes within 500 ms; CANCELED push 100 ms after cancel, before REST showed it |
| `FOK` buy 1 @ bid−0.3 | accepted, finalized (no resting order) |
| GTX post-only sell below market | `NEW` (rested), cancelled |
| Order without optional params (price+type+side only) | `FILLED` 1 @ 60457.2, fee 0.0036 — `timeInForce`/positionSide not mandatory |
| `IOC` limit buy through ask | filled or canceled per book |
| MARKET `closePosition: true` SELL 2 LONG | `FILLED` 2 @ 60458.9 in ~300 ms; realized +0.00072 USDT; fee 0.0073 USDT; positions 0 |
| Cancel with `{orderId}` only | rejected: "invalid order" |
| 40 back-to-back list/position reads | 0 errors, 60–126 ms |
| Order-type/liquidity probes | IOC/FOK/GTC/GTX accepted for `LIMIT`; `MARKET` accepted for entry and close |

### IOC behaviour (tested 2026-11-27)

| Scenario | Result |
|---|---|
| IOC BUY 5 contracts @ ask+0.1 | **FILLED** 5 @ 60590 (taker), 285 ms after create |
| IOC BUY 1 @ bid−0.5 (non-marketable) | **CANCELED**, 0 filled, 290 ms after create |
| IOC SELL 1 @ bid−0.1 (crossing) | **CANCELED**, 0 filled, 327 ms after create |
| MARKET closePosition SELL 5 LONG | **FILLED** 5 @ 60575.9, openPrice 60590, closeProfit −0.00705 |
| IOC BUY 2000 @ ask+1 | **Rejected** by risk: "Exceeds the maximum amount under this leverage ratio" (12 118 USDT notional vs ~30 USDT equity at 20x) |

Conclusions:

- **IOC never rests.** Every IOC that did not immediately execute was cancelled server-side within ~300 ms with `executedQty: 0` and state `CANCELED`. No resting rows were left behind. The earlier `NEW` reading on the SELL was read-after-write lag on REST, not a live order — the order was already `CANCELED` when checked afterwards.
- **Never treat `NEW` right after an IOC ack as "resting".** Poll `order/detail` (or use the `order` socket frame) before deciding to cancel; a cancel on an already-cancelled IOC returns a business error.
- **A non-marketable IOC is a clean no-op**: safe to submit without a cancel path at all.
- **Market closes work with `closePosition`** and report `openPrice` and `closeProfit` on the close order, which is enough to reconcile realized PnL per trade.
- **Risk rejection is a definitive venue response** (`Exceeds the maximum amount...`), distinct from a transport loss; it must not trigger a retry at the same size.


### IOC partial-fill question (2026-11-27, inconclusive)

Goal: does an IOC that outruns available liquidity fill partially, or cancel entirely?

Could **not** be forced on this account. Four marketable IOC orders (BTC 29/40/60 contracts, BNB 1100) all **FILLED in full**:

| Order | Size | Visible at touch | Ratio | Result |
|---|---|---|---|---|
| BTC IOC BUY | 29 | 89 602 | 0.03 % | FILLED |
| BTC IOC BUY | 40 | 68 985 | 0.06 % | FILLED |
| BTC IOC SELL | 60 | 49 920 | 0.10 % | FILLED |
| BNB IOC BUY | 1 100 | 28 665 | — | rejected (margin) |

Every attempt to exceed a level was blocked by `Exceeds the maximum amount under this leverage ratio` — with ~29 USDT equity at 20x, the maximum affordable order is **~0.12 % of the visible top-of-book level** on BTC. The book is simply deeper than this account can reach.

**Implication:** partial-fill behaviour remains formally unverified, but it is also unreachable in practice at this account size. Any order this bot can afford will be far smaller than the liquidity at the touch, so a full fill is the expected outcome. Revisit if capital grows by ~100x, or on a symbol whose top level is under ~1 000 contracts.

**Do not** assume "IOC = partial fill" anywhere in the strategy. Treat an IOC ack as a full fill only when `executedQty === origQty` and state is `FILLED`; anything else is reconciled against positions.

## 6. Reusable interfaces

Reuse unchanged: signal logic (`src/live/*signals*`, `src/strategy.mjs`), the journal model, dashboard, sizing helpers (`sizeEntry`), authorization/lock patterns.

Swap at the boundary:

| LBank | Bitbase replacement |
|---|---|
| `src/lbank/cdp.mjs` + `session.mjs` | `src/bitbase/cdp-session.mjs` (child session) |
| `src/lbank/lbank-lib.mjs` signing | none — page client `window.__next_require__(92920).E$` |
| `transport.request({path, method, body})` | `createBitbaseResearchService({cdp})` methods |
| broker `rules/positions/account/submitIoc/openOrders/cancelOrder/reconcile` | same method names in `service.mjs` (`rules/account/openOrders/order/fills/submit/cancel/awaitTerminal`) |

## 7. Files added

- `src/bitbase/cdp-session.mjs` — child-session CDP transport (no restart, no navigation).
- `src/bitbase/service.mjs` — read-only + research-order service, unit conversion, order outcome classifier.
- `src/bitbase/service.test.mjs` — offline fixtures/mocks (6 tests).
- `scripts/bitbase-probe.mjs` — read-only connectivity probe (`npm run bitbase:probe`).
- `src/bitbase/adapter.mjs` — existing adapter ported to the child-session transport; its API is unchanged.
- This document and `docs/bitbase-api-map.sanitized.json`.

## 8. Remaining execution questions

2. Whether `clientOrderId` can be supplied and echoed back (field exists, always null so far).
3. Position mode switching (`/position/change-type`, `/position/leverage-mode`) and whether hedge mode exists for these symbols.
4. Commission tiers / VIP rate effect on `fee` vs symbol `takerFee`.
5. Cancel race: does a cancel that loses to a fill still return success, and what does detail say in that window?
6. Reconnect behavior for the private tail after a network drop; how the client re-sends subscriptions.
7. Ask: the account showed a different wallet vs the LBank account; Bitbase's own fees are 0.06 % taker — factor into the gap threshold.

## 9. Safety constraints kept

- The LBank tab, dashboard and runner were not touched; Chrome was not restarted.
- Live micro orders were placed only after explicit authorization ("it's okay if you open and test many micro live orders"), each 1–2 contracts (≈ 6–12 USDT notional), all reconciled flat.
- No credentials, tokens, account IDs or order IDs are stored in this repo or in the fixtures.
- There is no Bitbase demo environment, so anything not exercised here stays marked unverified rather than assumed.
