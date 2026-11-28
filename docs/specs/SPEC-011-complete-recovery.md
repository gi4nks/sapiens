# SPEC-011 — Complete Recovery (F01)

**Status:** Implemented and verified in isolated environment · 2026-11-23. **Not deployed; timer not installed.**

## Original Criteria to Preserve

1. A failed dump exits with an error and does not promote/replace the last verified backup.
2. An isolated restore resolves all originals/hashes and preserves memories, provenance, and audit of the saved set.
3. Schedule, freshness, measured RPO/RTO, and restore drill result are inspectable without secrets.

Transfer checksum alone or `pg_restore --list` alone does not prove the second criterion. The database and originals constitute a logical unit.

## Implemented Snapshot Component

`src/recovery/snapshot.ts` acquires the **session-exclusive barrier before BEGIN**, then opens a repeatable-read/read-only transaction and exports the PostgreSQL snapshot. It records migrations, extensions, exact counts as decimal strings, and all document references; it copies and verifies originals into a private directory with a versioned Zod manifest.

After copying originals, it releases the barrier, allowing new writers/cleanups. However, it keeps the exporting transaction open until the caller confirms `pg_dump --snapshot` completion. The private copy remains independent of subsequent deletions. Close/error remove only the generated private directory and release the connection/lock.

This follows PostgreSQL 17 contracts: [exported snapshots](https://www.postgresql.org/docs/17/functions-admin.html#FUNCTIONS-SNAPSHOT-SYNCHRONIZATION), [SET TRANSACTION SNAPSHOT](https://www.postgresql.org/docs/17/sql-set-transaction.html), [pg_dump --snapshot](https://www.postgresql.org/docs/17/app-pgdump.html). The exporting transaction must remain open when the dump imports the snapshot.

`src/recovery-snapshot.ts` is the internal keeper controlled over stdin: `dump-complete` closes the DB snapshot, `archive-complete` allows final cleanup. Stdout exposes only snapshot ID and temporary path, never database URLs or content. EOF, timeout, and signals abort coordination. Not yet wired to the encrypted archive producer/receiver.

## Available Verifications

Real PostgreSQL tests import the exported snapshot and prove that new writes do not enter the saved view. They verify that subsequent deletion of the original does not alter the copy, and that missing originals block the operation without leaving staging or barrier. Build/type-check pass. These tests do not yet include pg_dump/GPG/archive/full restore.

## Work Still Required

- Fail-closed producer with pipefail and explicit checks for dump, encryption, and archive, without exposing plaintext dumps on the transfer host.
- Versioned encrypted artifact with dump, originals, hash/manifest, and component verification before promotion.
- Receiver compatibility with older archives, explicit retention, and installable timer configuration; no implicit production installation.
- Restore only onto an explicitly chosen and empty target, verifying catalog, counts, hashes, provenance/audit, and originals; use synthetic keys in fixtures.
- Real private key only on the owner's workstation; producer holds only the public recipient. No secrets requested in chat.
- Run a real PostgreSQL + GPG + isolated filesystem drill and measure timings, distinguishing that test from undeployed live scheduling/transport.

## Producer, Restore, and Scheduling Implemented — 2026-11-23 Update

The producer is now wired to the keeper. `deploy/backup.sh` uses `set -euo pipefail`, runs `pg_dump --snapshot`, and encrypts the dump directly from the pipe. The tar bundle contains `manifest.json`, `bundle.json`, `originals/`, and `db.dump.gpg`; the outer bundle is also encrypted to the public recipient. The manifest records SHA-256 of each table's contents, ordered by `row_to_json` representation in UTC timezone and C collation. The seal includes hashes of the manifest and the encrypted dump. Originals are indexed in the archive by hash of the blob key, with a separate content hash.

The keeper stays open until the end of the dump and retains copies until archival completes. Errors abort the pipeline, close the keeper, and do not update `backup-last-success.json`. `backup-last-attempt.json` records phase and outcome without provider messages or content. `--output <new-path>` allows local encrypted delivery without SSH and refuses overwrite. The receiver accepts older `.dump.gpg` and new `.tar.gpg`; new uploads keep 14 daily and 8 weekly bundles and do not delete legacy archives. Receiver and local publication use atomic hard link without replacement.

### Producer Configuration

- Required: `SAPIENS_BACKUP_GPG_HOME` (public keyring), `SAPIENS_BACKUP_RECIPIENT`, `SAPIENS_DB_CONTAINER`.
- `SAPIENS_BACKUP_API_CONTAINER=sapiens-api`, `SAPIENS_BACKUP_DATABASE=sapiens`, `SAPIENS_BACKUP_DB_USER=sapiens_owner`.
- `SAPIENS_BACKUP_STATUS_DIR=<checkout>/logs`.
- For SSH transport: `SAPIENS_BACKUP_IDENTITY_FILE`, `SAPIENS_BACKUP_KNOWN_HOSTS_FILE`, `SAPIENS_BACKUP_TARGET`, `SAPIENS_BACKUP_HOST_KEY_ALIAS`.
- Recipient/SSH/DB container variables may be read from the checkout's protected `.env`; the other options above are explicit environment variables.

`deploy/sapiens-backup@.service` and `.timer` are installable templates, **not installed**. The operator configures `/etc/sapiens/backup.env` with `SAPIENS_SOURCE_DIR` and the variables above; the instance user must have access to containers and public/SSH keys. Daily timer at 03:30 UTC, random delay up to 5 minutes, catch-up on missed runs. Installing/enabling requires a separate operational action.

### Explicit Restore on Empty Targets

```sh
python3 scripts/restore-recovery.py /path/bundle.tar.gpg \
  --gpg-home /private/owner-keyring \
  --database-container isolated-postgres \
  --database sapiens_restore --user restore_admin \
  --confirm-restore sapiens_restore \
  --blob-dir /private/empty-originals \
  --report /private/new-restore-result.json
```

Requires Python 3, GPG, Docker CLI, and `psql`/`pg_restore` in the compatible PostgreSQL container. The chosen role must be able to create schemas/types/extensions; `--no-owner --no-privileges` avoids importing ownership/grants from the old host. Operational grants of the new host must be provisioned separately. The target database must be dedicated and idle during the test. Do not point the command at production databases.

Restore verifies hashes before SQL mutation, rejects links, traversal, duplicate names, and unexpected files in the tar, and enforces a 10 GiB limit (explicit `--max-bytes` to change it). It decrypts the archive into private local staging: space is needed for the tar and plaintext originals on the owner workstation, removed on normal exit. The inner dump streams directly to `pg_restore --single-transaction --exit-on-error`. It verifies all tables, counts, and row hashes, then publishes and verifies originals. The new report is private and does not replace existing files. A failure leaves the target for inspection: no automatic deletion of the database or originals.

### Inspection and Evidence

```sh
python3 scripts/recovery-status.py --status-dir /path/logs \
  --restore-report /path/restore-result.json \
  --timer-unit sapiens-backup@operator.timer
npm run test:recovery-validation
npm run test:recovery-drill
```

Inspection exposes last attempt/success, age, drill, and systemd status only when queried. In the absence of evidence it returns `unknown`/`not_inspected`, never a fabricated schedule. RPO 24h and RTO 4h remain **targets**. `snapshotAgeSeconds` measures the age of the set at drill completion, not a guaranteed production RPO.

The real drill with PostgreSQL 17, GPG, and synthetic keys restored 10 tables and 2 originals in **1.532959 s**, snapshot age **2.110875 s**. Artifact hash: `db0f4de12ec9e9b2c58dcf78f695a8882683a560205879b3f65d627b50f9093c`. A `pg_dump` fixture that emits partial data and exits with code 23 produces no archive, does not modify last success, and leaves no keeper staging. The runner uses unique containers/networks, no host ports or persistent volumes, and cleans up only its own resources. It does not prove timer/SSH or recovery of real production data.

The final drill also verifies a key without a private component, altered archive, non-empty originals directory, and non-empty database: all rejected without modifying the empty control target. It compares SQL document references against the manifest. The receiver preserves the real bundle with identical checksum; status inspection distinguishes last failed attempt, last success, and absent timer. `systemd-analyze verify` exits 0 for the templates; it emits warnings on pre-existing host units unrelated to the change. Five Python validation tests pass. No test proves an installed timer or real SSH transport: they have not been configured.

### Deletion Overlay F16

`deletion_operations` stores minimal tombstones in PostgreSQL: target UUID, scope, actor, timestamps, and status, never the deleted content. Before restoring an earlier bundle, export the current view with a client authorized for `memory:delete`/`document:delete` for each affected scope:

```sh
npm run deletions:export -- --output /private/off-host/sapiens-deletions-2026-11-24.json
python3 scripts/restore-recovery.py /private/older-bundle.tar.gpg \
  --gpg-home /private/owner-keyring --database-container isolated-postgres \
  --database sapiens_restore --user restore_admin --confirm-restore sapiens_restore \
  --blob-dir /private/empty-originals --report /private/new-restore-result.json \
  --deletion-overlay /private/off-host/sapiens-deletions-2026-11-24.json
```

The overlay file is created with mode `0600`, refuses overwrite, and contains only target type/UUID, scope, and date. Protect/encrypt it and store it outside the backup set; it neither includes nor replaces the DB+originals bundle. Restore first verifies the original bundle, applies missing migrations, deletes listed targets, clears historical locator text, creates audit/tombstone, and does not publish deleted originals (retaining blobs still referenced by other documents). The report records overlay hash/count and added migrations. The F16 drill deleted one document and one memory **after** the snapshot, then restored the bundle plus overlay: 2 records applied, 1 document/1 original survived, and the two deleted targets absent. The overlay file remains a separate artifact to be copied independently; no continuous remote backup of the ledger has been configured or declared.
