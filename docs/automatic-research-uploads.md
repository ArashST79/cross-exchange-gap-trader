# Automatic LBank–Binance research uploads

The LBank live runner starts its research worker automatically. Configure storage first, update the checkout,
run `npm ci`, then start the bot normally. No Cloudflare login is required on a VPS.
Existing running processes must use the updated version before they can upload.
Installing this change does not start a trading session.

## Destination and access

Private Cloudflare R2 bucket: `lbank-binance-research`.
Before updating any existing installation, provision the worker's configuration
outside the checkout under `~/.config/cross-exchange-gap-trader/research-storage.json`
for the account running the bot. You can also set `RESEARCH_STORAGE_CONFIG` to
an absolute file path. Restrict file permissions to the service account.
Use the fields in `config/research-storage.example.json`. Supply a separate
bucket-scoped key for each installation through your secure provisioning process.
Never commit a populated configuration. Earlier commits contain a shared key.
Rotate it in Cloudflare once each installation can upload with a replacement.
Check the last successful upload on each machine after restarting its recorder.
Exchange session tokens, cookies, headers and signing keys are not uploaded.

R2 is usage-billed; this does not reserve or impose a 20 GB limit. No automatic
remote retention/deletion policy is configured. The uploader removes only its own
local pending copies after successful upload; original journals are preserved.

## Bitbase uploads

Bitbase archives new live entry journals and the same one-second-before to one-second-after price windows shown in its dashboard. It stores them in the configured bucket under `v1/venues/bitbase/accounts/<account-id>/installations/<id>/sessions/<session>/`, with separate `journal/` and `market-windows/` folders. Each session reads the Bitbase futures account ID at startup. Stop the runner before changing accounts, then start a new session. Sessions whose account ID cannot be read use `unattributed`.

The Bitbase dashboard shows queue and upload status. Existing local journals and price-window files stay local. The worker persists new batches to its retry queue. If the runner or worker crashes before a batch reaches that queue, the original records remain in the local Bitbase journal and price-window files.

## What is collected for LBank

- Every completed line of the runner's durable order journal: submissions, responses,
  fills/reconciliation, cancellation, rejections, exit decisions, timing, settings
  events and margin observations that the runner already emits.
- Signal diagnostics otherwise omitted from the durable journal, including recorded
  eligibility decisions and available quote snapshots.
- Around each emitted signal, random-entry plan and order submission attempt:
  one second before through three seconds after the event, containing accepted
  Binance aggregate trades, Binance best bid/ask and LBank bid/ask plus depth.
  A preceding quote is included separately when available. Overlapping windows are
  intentionally kept, with trigger/order identifiers for later deduplication.
- Session metadata and an account registry entry. `RESEARCH_ACCOUNT_LABEL` optionally
  supplies a human-readable account name. No label is required.

Each row keeps local receipt time and exchange time as separate fields. The uploader
never invents intermediate ticks or treats a quote as a guaranteed fill.

This is **not** an exchange history exporter: old orders, spot transfers, deposits,
withdrawals, funding payments, and actions outside this bot are not automatically
fetched. Existing manually imported account datasets remain separate. This version
does not backfill unregistered old journals whose account ownership is unknown.

## Account attribution

The runner reads `ex-uid` once at session start without passing authentication
material to the recorder. The account registry is visible, not covert tracking.
Stop/restart the runner when switching accounts. In-place account changes during
one running session are not detected by this recorder and must not be made.
If UID lookup fails, data goes to `unattributed`; no guess is made from file dates.

Layout:

    v1/accounts/<uid>/account.json.gz
    v1/accounts/<uid>/installations/<id>/sessions/<session>/session.json.gz
    v1/accounts/<uid>/installations/<id>/sessions/<session>/journal/*.json.gz
    v1/accounts/<uid>/installations/<id>/sessions/<session>/diagnostics/*.json.gz
    v1/accounts/<uid>/installations/<id>/sessions/<session>/market-windows/*.json.gz

Objects are gzip-compressed JSON with schemaVersion 1 and SHA-256 metadata.
Journal chunks include source byte offsets. A stable installation ID survives
runner restarts. Copying a whole runtime also copies this ID: use distinct runtime
folders for different installations.

## Timing, missing data and failure behavior

No upload, compression or research disk write is awaited by the order-send path.
The main thread schedules windows and later copies retained market data to a worker.
That work is not zero CPU overhead; it occurs after the event window, not as a new
trading filter. Trading rules are unchanged.

Research diagnostics are buffered for up to one second. Windows are assembled
about three seconds after the trigger from the existing 12-second Market buffers.
These buffers cap each feed at 8192 rows and only contain updates accepted by the
runner. This is millisecond-timestamped event data, not proof of every exchange tick.
Invalidations, empty streams, preceding-quote availability and early shutdown are
explicit. An abrupt crash may lose unfinished windows and buffered diagnostics;
the durable order journal can still be recovered on the next runner start.

At most 128 pending windows, 2000 buffered diagnostic rows and 64 in-flight worker
messages are allowed. Overflow is counted in later diagnostic batches, never used
to reject an order. A worker failure is logged; it does not stop trading. Restart
the runner to restore a failed worker. Do not read “worker reporting” as proof of
complete market coverage.

The worker polls journals/uploads every 10 seconds, compresses objects and stores
pending uploads on disk before advancing journal cursors. Failed uploads remain
pending and retry while the worker runs or on the next runner start. A successful
PUT followed by a crash may repeat the same key; content is idempotent. A torn final
journal line waits for completion. Records over 2 MB are reported instead of skipped.
Pending files can grow during a prolonged outage; monitor disk space. Stopping the
bot allows up to 25 seconds to flush; unsent queued files remain for next start.

## Status and verification

The dashboard shows queue count, last successful upload, account UID and stale
status. `npm run research:status` prints the same local status.
`npm run research:probe` writes a tiny clearly marked verification object and reads
it back to compare SHA-256. It never sends an exchange order.

Local state is under `<LBANK_RUNTIME_DIR>/research-upload/` (default
`journals/lbank-cycle/research-upload/`). Preserve this directory and the journals
when moving a runtime. `RESEARCH_UPLOAD_ENABLED=0` disables the recorder entirely.
`RESEARCH_STORAGE_CONFIG` can override the configuration file for testing.

Cloudflare's official S3 setup reference:
https://developers.cloudflare.com/r2/examples/aws/aws-sdk-js-v3/
