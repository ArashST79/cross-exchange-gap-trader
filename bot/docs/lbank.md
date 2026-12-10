# Binance–LBank adapter

For the current multi-symbol cycle deployment, see [LBank cycle strategy](lbank-cycle.md). The commands and paper configuration below describe the older research/micro-test path.

The bundled adapter uses the saved 35-pair universe as input and validates current Binance and LBank contracts at startup. It preserves exact symbols and checks contract multipliers before converting sizes. The public monitor and paper simulator work without an account.

```sh
npm run monitor:lbank -- 60
npm run paper:lbank -- 60
npm run dashboard
npm run lbank:check
```

The original LBank paper configuration uses the frozen validated universe, a 150 bps Binance move over 100 ms, a 30 bps gap, and a 15 bps spread cap. It simulates two independent arrival delays, 200 and 500 ms, and records simulated fills, cancellations, transaction costs and exits in its journals. The standalone adaptive ranker is available to research applications. It does not rotate this frozen paper universe.

## Guarded browser execution

The repo includes the [broker](../src/live/lbank-broker.mjs), [browser transport](../src/lbank/lbank-lib.mjs), [live entry point](../src/run-lbank-live.mjs), durable journal and recovery code. The initial live plan is a supervised BTCUSDT micro-test. The runner checks an explicit operator authorization file, verifies current account state, and refuses to dispatch when its capability probe finds unresolved execution semantics. The plan and approval are separate. The check command is offline.

The legacy browser transport needs a loopback Chrome debugging session on the signed-in LBank tab, `CDP_PORT` if different from the local default used by the runner, and the shared signing configuration included in `.env.example` as `LBANK_WEB_SIGNING_KEY_B64`. This variable is for the browser transport's signing configuration. An ordinary LBank developer API secret is a separate credential. Keep account credentials, approvals and browser profiles local.

```sh
npm run lbank:probe
node src/run-lbank-live.mjs check --authorization ./lbank-authorization.local.json
node src/run-lbank-live.mjs run --authorization ./lbank-authorization.local.json
```

See [the authorization validator](../src/live/authorization.mjs) and [the plan](../src/live/plan.mjs) for the file schema. The historically observed blockers included native time-in-force, exact fill lookups, and close semantics. Passing offline tests does not establish venue capabilities. Use the public monitor or paper adapter while those blockers remain. This release does not include the legacy supervised runner that bypassed the capability probe.
