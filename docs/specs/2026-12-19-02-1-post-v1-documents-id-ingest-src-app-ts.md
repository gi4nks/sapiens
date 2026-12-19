# Spec: 1. `POST /v1/documents/:id/ingest` (src/app.ts) must map extraction/generation failures to proper HTTP statuses instead of 500: `DocumentExtractionError` with `document_too_large`→413, `unsupported_document_format`→415, other extraction errors→400; and `stale_document_generation` (currently thrown as plain `Error` from `ingestDocument` in src/worker.ts) →409 (mirroring the existing `document_not_found`→404 pattern; keep the `ingestDocument` throw site unchanged so the worker job classification in `processNextJob` is unaffected).

- **Date**: 2026-12-19 11:51:44 +0000
- **Branch**: flow/fix-document-ingest-error-mappin-20261219
- **Status**: Completed (3/3 tasks)

## Goal

1. `POST /v1/documents/:id/ingest` (src/app.ts) must map extraction/generation failures to proper HTTP statuses instead of 500: `DocumentExtractionError` with `document_too_large`→413, `unsupported_document_format`→415, other extraction errors→400; and `stale_document_generation` (currently thrown as plain `Error` from `ingestDocument` in src/worker.ts) →409 (mirroring the existing `document_not_found`→404 pattern; keep the `ingestDocument` throw site unchanged so the worker job classification in `processNextJob` is unaffected).

## Non-Negotiable Constraints

- Do NOT modify database schema or migrations.
- Do NOT modify `src/memory/postgres.ts` (signature already accepts the HMAC key; only the worker call site changes).
- Do NOT change the error strings thrown by `ingestDocument` (`stale_document_generation`, `document_not_found`, etc.) — worker job failure classification in `processNextJob` depends on them; map at the HTTP layer only.
- Keep the three memory horizons, provenance, and scope isolation invariants (AGENTS.md / SPEC-003, SPEC-006).
- Never log or expose secrets (HMAC key).
- TypeScript ESM; Zod contracts; surgical `edit` operations over file rewrites; no changes to `archive/`.
- Do not touch `PLAN.md`/`PROGRESS.md` outside the planning step; `flow` owns `PROGRESS.md`.
- Verification: `npm run type-check && npm run build && npm test`.

## Tasks

- [x] **T1**: Map `DocumentExtractionError` and `stale_document_generation` to HTTP statuses in the `POST /v1/documents/:id/ingest` handler: extend the existing catch block to map extraction codes 413/415/400 (reuse the status-mapping already present in the register/upload handler) and add `error.message === 'stale_document_generation'` → 409 `{ error: 'stale_document_generation' }`. Add unit tests for a mocked `ingestDocument` throwing each case (extraction error + stale generation) asserting response codes/bodies. | Files: src/app.ts, tests/documents.test.ts | Verify: `npx vitest run tests/documents.test.ts && npm run type-check`
- [x] **T2**: In `runWorkerLoop()` pass `config.SAPIENS_SUPPRESSION_HMAC_KEY` as the second argument to `new PostgresMemoryRepository(...)` to match `src/server.ts`. Add/update a unit test asserting the worker constructs the repository with the suppression key (mock/spy on the repository constructor or assert via a worker-factory seam if present; do not modify src/memory/postgres.ts). | Files: src/worker.ts, tests/worker-leases.test.ts | Verify: `npx vitest run tests/worker-leases.test.ts && npm run type-check`
- [x] **T3**: In `processNextJob()` embedding_backfill: per iteration, filter `inferenceScopes` down to scopes where `isInferenceAllowed` is true and continue with the rest (only skip a scope's items, never abort the whole job when some scopes are disallowed); wrap each `deps.embedding.embed(...)` call in try/catch so a single transient embed error skips that item, increments a recorded failure count (surface via job progress/metadata using existing repository methods only), and the loop continues to completion. Update tests in tests/worker-leases.test.ts: (a) mixed allowed/denied scopes still backfills the allowed scope's items; (b) one failing `embed` call does not fail the job and the failure is recorded; (c) all-scopes-denied still completes as today (existing test 'denied-backfill' behavior preserved). | Files: src/worker.ts, tests/worker-leases.test.ts | Verify: `npx vitest run tests/worker-leases.test.ts tests/documents.test.ts && npm run type-check && npm run build`

## Execution Log

# Progress Log

## Goal
Fix document ingest error mapping and worker embedding backfill resilience. Do NOT modify database schema or src/memory/postgres.ts. Micro-tasks: 1) In src/app.ts POST /v1/documents/:id/ingest, catch DocumentExtractionError (map document_too_large->413, unsupported_document_format->415, other->400) and stale_document_generation->409 instead of returning 500 internal_error. 2) In src/worker.ts runWorkerLoop(), pass config.SAPIENS_SUPPRESSION_HMAC_KEY to PostgresMemoryRepository to match src/server.ts. 3) In src/worker.ts processNextJob() for embedding_backfill, filter out only scopes where isInferenceAllowed returns false rather than aborting all scopes, and keep processing remaining items on a single transient embed error (recording failure count). 4) Add/update unit tests in tests/documents.test.ts and tests/worker-leases.test.ts. Verify: npm run type-check && npm run build && npm test

Next task: done

## T1 — Map `DocumentExtractionError` and `stale_document_generation` to HTTP statuses in the `POST /v1/documents/:id/ingest` handler: extend the existing catch block to map extraction codes 413/415/400 (reuse the status-mapping already present in the register/upload handler) and add `error.message === 'stale_document_generation'` → 409 `{ error: 'stale_document_generation' }`. Add unit tests for a mocked `ingestDocument` throwing each case (extraction error + stale generation) asserting response codes/bodies. [2026-12-19 11:26:23]
- **Verify**: `npx vitest run tests/documents.test.ts && npm run type-check` passed (auto-verified by `flow`).

## T2 — In `runWorkerLoop()` pass `config.SAPIENS_SUPPRESSION_HMAC_KEY` as the second argument to `new PostgresMemoryRepository(...)` to match `src/server.ts`. Add/update a unit test asserting the worker constructs the repository with the suppression key (mock/spy on the repository constructor or assert via a worker-factory seam if present; do not modify src/memory/postgres.ts). [2026-12-19 11:39:49]
- **Verify**: `npx vitest run tests/worker-leases.test.ts && npm run type-check` passed (auto-verified by `flow`).

## T3 — In `processNextJob()` embedding_backfill: per iteration, filter `inferenceScopes` down to scopes where `isInferenceAllowed` is true and continue with the rest (only skip a scope's items, never abort the whole job when some scopes are disallowed); wrap each `deps.embedding.embed(...)` call in try/catch so a single transient embed error skips that item, increments a recorded failure count (surface via job progress/metadata using existing repository methods only), and the loop continues to completion. Update tests in tests/worker-leases.test.ts: (a) mixed allowed/denied scopes still backfills the allowed scope's items; (b) one failing `embed` call does not fail the job and the failure is recorded; (c) all-scopes-denied still completes as today (existing test 'denied-backfill' behavior preserved). [2026-12-19 11:51:44]
- **Verify**: `npx vitest run tests/worker-leases.test.ts tests/documents.test.ts && npm run type-check && npm run build` passed (auto-verified by `flow`).
