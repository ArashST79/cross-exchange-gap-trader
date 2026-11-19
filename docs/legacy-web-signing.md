# Legacy LBank web signing configuration

Published at the deployment owner's explicit request on 2026-11-19 for migration reference. This exact value was found hardcoded in the previous deployment's browser adapter; its original derivation, current validity and applicability across accounts have not been established.

To reproduce that adapter configuration, set this in the new machine's local `.env`:

```env
LBANK_WEB_SIGNING_KEY_B64=MjNiZWM0Zjg0ODkxMDk2ZTExMjgxMmMzMmM3YzMxYjM=
```

The adapter Base64-decodes this value and uses the result in its HMAC request-signing calculation. Base64 is encoding, not encryption. This is not an exchange developer API key or a browser login token. Publishing it does not establish that LBank intends it to be public or that it is a universal web-client constant. Treat this published value as disclosed, not as a confidential credential.

The adapter separately reads the account token, account identity and device information from the connected browser tab. A new device/account must use its own authorized signed-in session; do not migrate the old account's cookies or login token.

Keep `LBANK_ENABLE_LIVE=0` during setup. Verify the current official futures page's request destination, signing implementation and response format, then perform read-only account checks before enabling submission. Neither compatibility nor access to any account follows from possessing this value alone. If it fails, investigate the current signing mechanism rather than guessing a replacement value.

The sample environment remains blank for this setting, and there is no automatic code fallback. No strategy or live process is changed by this documentation.
