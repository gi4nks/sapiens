# SPEC-007 — Operations, Backup, and Recovery

**Status:** Implemented · 2026-11-28

## Runtime on Sapiens Host

Status verified as of 2026-11-24: API and PostgreSQL 17 with pgvector are in a dedicated Compose setup on the configured host. The API is reachable only from the private address configured in `SAPIENS_PUBLISH_HOST`; the database does not publish host ports. The data volume is persistent and separate from any other databases. Numbered migrations are serialized with an advisory lock and applied at startup. F18 changes to worker and parsers remain local and are not deployed.

Effective runtime configuration: `DATABASE_URL` or `DATABASE_URL_FILE`, `SAPIENS_HOST`, `SAPIENS_PORT`, `SAPIENS_BLOB_DIR`, `INFERENCE_BASE_URL` and `INFERENCE_MODEL` for extraction, optional `INFERENCE_API_TOKEN`, optional `EMBEDDING_BASE_URL` and `EMBEDDING_API_TOKEN`, `EMBEDDING_MODEL`, `EMBEDDING_DIMENSIONS`, `EMBEDDING_MIN_SIMILARITY`. If `EMBEDDING_BASE_URL` is missing, embedding inherits the inference endpoint and token; if explicit, the inference token is not forwarded to that host and only the optional embedding token is used. Compose passes these settings to both API and worker. Tokens belong in a secret manager/protected env vars and must not be placed in logs or preflight reports. Backup/init scripts have distinct variables listed in `.env.example` and in the scripts themselves. Secrets must reside in secret files/managers, not in the repository, image, or command line.

### Startup, Schema, and Preflight (F25)

Operational npm scripts load `.env` with `node --env-file=.env`; the documented local startup sequence is build → migrate → preflight → start. `INFERENCE_BASE_URL` is optional; without inference, the service continues with persistence and lexical search. The `/ready` endpoint requires PostgreSQL to be reachable and all present migrations applied, up to the version required by the binary. `processNextJob` checks the same condition before claiming from the queue, so a worker started before migration does not consume jobs.

`npm run preflight` emits JSON with endpoints and effective settings without usernames/passwords or full URLs, plus missing/applied migrations and independent checks for generation and embedding models (optional dependencies). The embedding probe verifies model catalog, `/api/embed` response, and expected dimension; errors are safe codes and do not include tokens. An unreachable DB or behind-head schema produces a non-zero exit code; absent or unreachable inference/embedding providers are informational. Compose does not make any provider mandatory.

## Backup and Restore

- Daily custom-format logical backup of Sapiens Postgres, encrypted with an OpenPGP public key held on Sapiens host; encrypted, transferred, and stored on inference host, separate from the Postgres volume. Blobs are not yet active and will be added when document ingestion exists. Scripts and scheduling defined; operational installation in progress.
- Initial retention: 14 daily and 8 weekly copies; target RPO 24 hours and target RTO 4 hours, to be measured in the restore drill.
- Every artifact has a checksum and `pg_restore --list` verification; the job reports failure without deleting the last valid backup.
- **Gate:** the recovery private key stays only on the owner's administrative workstation, never on Sapiens host/inference host. Before personal data, test decryption and restore into an isolated Postgres instance.
- Original documents, records, and audit are a logical unit: restore verifies checksums/relations and reports missing blobs.
- Backups encrypted and accessible separately from runtime credentials.
- Retention, RPO, and RTO above are the initial targets for this tranche.
- Restore drill in an isolated environment before the first significant personal import and periodically thereafter.
- `pgvector` can be rebuilt; keep the text inputs and metadata required for re-embedding.

## Observability

`GET /metrics` is disabled until `SAPIENS_METRICS_TOKEN` is configured; when active it uses `X-Sapiens-Metrics-Token`, constant-time comparison, and redaction of the value in request logs. It exposes only method, route-template, HTTP class, aggregate counts/latencies, rate-limit limits, inference gate active/pending capacity, and uptime. It does not include client, scope, query, content, IP, or unbounded-cardinality dimensions. `/live` reports process health; `/ready` verifies DB and migrations but does not fail if host inference is offline.

F32 verification: the effective `NODE_ENV=production` logger was captured in a child process with canaries on URL, body, Bearer, and error message; none appeared in the output. On isolated PostgreSQL, ten extraction requests from one client saturated the per-client limit; seven were rejected, a distinct client still obtained a slot, provider concurrency reached but did not exceed 2, and 40 authenticated probes kept observed pools within 8 connections. This is not a load test on the live deployment; no production settings/alerts were changed.

`SAPIENS_CHANGE_FEED_RETENTION_DAYS` bounds retention of F26 content-free events (default 90 days, range 1–3650). `SAPIENS_SUPPRESSION_HMAC_KEY` is optional until F27 rules are configured; to use them it requires at least 32 random characters and must remain stable over time. Preflight shows only whether it is present. Do not log or print the value, nor include it in ordinary unprotected backups.

Requests have a 1 MiB max body, 120 s timeout, per-IP limit (default 300/minute), authenticated per-client limit (120/minute), and a DB pool capped at 8 connections per process. The inference gate is global FIFO (2 active, up to 8 pending) and limits each client to 1 active and 2 pending; a full queue returns `503 inference_busy`, while rate-limit returns `429 rate_limited` with `Retry-After`. Configuration via `SAPIENS_RATE_LIMIT_WINDOW_MS`, `SAPIENS_RATE_LIMIT_MAX`, `SAPIENS_IP_RATE_LIMIT_MAX`, `SAPIENS_MAX_INFERENCE_CONCURRENCY`, `SAPIENS_MAX_INFERENCE_PENDING`, `SAPIENS_MAX_INFERENCE_PER_CLIENT`, and `SAPIENS_MAX_INFERENCE_PENDING_PER_CLIENT`.

Error responses do not reflect `Error.message`: the server returns stable codes and logs only `errorCode`, never error objects, SQL queries, or payloads. The worker maps unclassified errors to `job_failed`. Queue age, per-job metrics, DB/blob space, and backup freshness are not exposed on this endpoint.

## Migrations and Release

The schema includes additive forward-only migrations through `022_memory-feedback-delete-cascade.sql` (including binary ingestion, grants last-used, job console, suppression rules, knowledge packs, and search trigram indexes). The worker loads PDF.js, XML/HTML parsers, and the local English OCR model. `SAPIENS_MAX_DOCUMENT_BYTES` (default 10 MiB, maximum 50 MiB), `SAPIENS_MAX_DOCUMENT_PAGES` (default 100, maximum 500), and `SAPIENS_OCR_ENABLED` control processing. Compose passes the same limits to API and worker and limits the worker to 1 GiB and 1 CPU. OCR is per-page and does not download models at runtime. See [SPEC-014](SPEC-014-binary-document-ingestion.md) for structural ZIP limits and error classes, [SPEC-016](SPEC-016-connector-grants.md) for owner token operations, [SPEC-017](SPEC-017-document-job-console.md) for jobs, leases, and retries, and [SPEC-022](SPEC-022-release-and-ci.md) for SemVer and GitHub CI/Release workflows.

1. Verified backup.
2. Backward-compatible forward-only migration.
3. Deploy API and worker.
4. Health probes for DB, FTS, vector, API, MCP, and model.
5. Test with synthetic data and application rollback if needed.

Do not start a real import before deletion, export, backup/restore, and authorization have been tested.
