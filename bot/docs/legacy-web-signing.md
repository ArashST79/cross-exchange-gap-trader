# Legacy web signing configuration

The shared browser signing value is included in `.env.example` as `LBANK_WEB_SIGNING_KEY_B64`. Copy the example to `.env`, then set `CDP_PORT` to the debugging port of your signed-in LBank browser. `npm run dashboard` automatically loads `.env` when present.

This value signs browser requests; account authentication is read separately from the signed-in browser session. Keep account tokens, API secrets and browser profiles local. The dashboard launch flag enables controls but does not automatically start trading.
