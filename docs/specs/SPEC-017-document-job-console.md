# SPEC-017 — Document Job Console (F20)

**Status:** Verified on isolated PostgreSQL 17; not deployed · 2026-11-24

## Scope and Boundary

The console makes asynchronous document ingestion observable and enables explicit retry and cancellation. The API enforces per-scope connector grants; the browser receives no PostgreSQL credentials and never modifies the `jobs` table directly. The `document:read:<scope>` grant reads status. `document:manage:<scope>` allows retry and cancellation for ingestion jobs in the same scope. The `document-manager` preset includes both capabilities, in addition to document upload and deletion.

## HTTP Contracts

- `GET /v1/documents/{id}/jobs` requires `document:read:<scope>` and returns at most 20 `document_ingest` jobs of the current generation. It does not return payload, blob key, or raw errors.
- `POST /v1/jobs/{id}/retry` requires `document:manage:<scope>` and `{ "expectedGeneration": n }`. It can requeue only a `failed` job, provided document and job retain the same generation and no published version already exists. It reuses the row/job ID and unchanged payload; it resets the attempt budget for the new cycle.
- `POST /v1/jobs/{id}/cancel` requires `document:manage:<scope>` and the same generation precondition. It cancels only `pending` or `running` jobs; the lease token is invalidated in the transaction.
- Out-of-scope jobs and non-existent documents are indistinguishable (`404`). Missing grant or unauthorized scope returns `403`. Non-current generation returns `409 stale_generation`; disallowed transitions return `409`.

## Status, Progress, and Actions

API status distinguishes `pending`, `running`, `retrying`, `failed`, `complete`, and `cancelled`. `retrying` is derived from `pending` with a persisted safe error. Phases include `queued`, `starting`, `reading_original`, `extracting`, `chunking`, `embedding`, `publishing`, `retry_wait`, `complete`, `failed`, and `cancelled`. The percentage is a phase indicator, not a time estimate or completion guarantee. It stays below 100 until chunks are committed; transactional job completion brings it to 100.

Error codes are stable classes, not exceptions/provider output. Presented actions are: wait for pending/running/retrying; retry for failed; no mutation for complete/cancelled. The UI uses `textContent`, stores the Bearer token only in `sessionStorage`, and sends actions exclusively to authenticated endpoints.

## Races, Generations, and Idempotency

The cancellation transaction locks the document row first and then the job, in the same order as chunk publication. If the version has already been committed, the job is reconciled to `complete` and the API reports `already_committed`. Otherwise, cancellation removes the lease: a worker already extracting cannot pass `assertJobLease` inside `replaceDocumentChunks`, so it will not publish a cancelled generation. External work already performed (e.g., OCR/embedding) cannot be interrupted mid-flight.

Retry requires the exact generation present in the job payload and on the document. It does not rewrite payload, scope, original, or generation. `replaceDocumentChunks` is already idempotent per version: if the generation commit exists, a repeat neither duplicates chunks nor replaces locators. The `retry_document_job`/`cancel_document_job` audit preserves target job, scope, generation, outcome, and previous status/attempts, never document text or tokens.

## Persistence and Configuration

Additive migration `016_document-job-operations.sql` adds phase, percentage constrained to 0–100, and start/end timestamps with an index for document ingestion. It introduces no environment variables or new services. Minimum schema required by the service: `016_document-job-operations.sql`. The worker continues to use a 30-second lease, renewal every 10 seconds, and a maximum of 5 automatic attempts; owner retry resets the counter for a new cycle.

## F20 Acceptance Criteria

1. The owner sees pending/running/retrying/failed/complete states and safe codes with consistent actions.
2. Cancellation prevents publication via fencing; if commit precedes the action, the API returns the `already_committed` status.
3. Retry does not duplicate chunks, preserves scope/generation, requires owner capability, and produces verifiable audit.

## Operational Limits

The migration is additive and the worker requires the new schema marker before claiming jobs. Behavior is local/isolation-only until deliberately deployed. No installation or live migration is implied by this specification.
