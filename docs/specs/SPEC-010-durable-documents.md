# SPEC-010 — Durable Document Lifecycle and Job Leases (F05)

**Status:** Local implementation and verification on isolated PostgreSQL · 2026-11-23. **Not deployed.**

## Contract

1. A successful HTTP registration publishes a verified original and commits document, audit, and a single ingestion job per ID/generation together.
2. An interrupted publication leaves a persistent cleanup intent, even if the process dies before commit or between staging and atomic link.
3. Jobs are at-least-once: separate concurrent claims, lease with fencing token, renewal, and recovery after expiration. A previous executor cannot complete or publish after reassignment.
4. Chunk publication requires the current generation of the document and, for jobs, a still-valid lease. Deletion or generation change prevents late results.
5. Deletion commits removal of records/chunks, cancellation of active jobs, and an original cleanup intent. Physical removal is asynchronous and only occurs if no references exist, including legacy aliases in other scopes.
6. Worker shutdown finishes active work before closing the pool; transient claim errors do not drop the queue.

## Storage Protocol

- New files: private staging, byte sync, atomic link without replacement, and directory/namespace sync before SQL commit. Cleanup also reconciles `.incoming` staging of the exact identity, without touching other publications.
- Publication first acquires the shared document barrier, then the session lock for physical mapping. It records cleanup in autocommit before starting the publication/registration transaction; it does not require a second connection while holding these locks.
- Inside the transaction, it executes publish, document upsert, audit, and deduplicated job `document_ingest:<id>:<generation>`. If the existing document uses a legacy key, that reference remains unchanged and the intent reconciles only the unused new v2 copy: no hidden migration.
- A rollback/crash does not cancel the already-committed intent. Cleanup acquires the same shared barrier and physical lock, verifies its own lease and all references, then removes only unreferenced files.
- Protocol constants are in `src/documents/storage-protocol.ts`. F01 will acquire the **session-exclusive barrier before starting the PostgreSQL snapshot**: during original copying, no publications or cleanups can occur. Metadata-only mutations remain handled by the DB snapshot.
- `registerDocument` is an administrative metadata helper, not the HTTP upload path. New importers must reuse the coordinated path, not write files and tables directly.

## Leases, Retries, and Generations

- Lease: 30 seconds, renewal every 10 seconds, new UUID token on every claim. Expirations use `clock_timestamp()`.
- Claim: available pending or expired running, `FOR UPDATE SKIP LOCKED`, maximum five attempts. An exhausted claim becomes failed, never staying running indefinitely.
- Completion, renewal, and error update only current token/status/expiration. A stale token cannot alter a new executor's decision.
- Retry: 60 seconds, doubling per attempt up to the limit; errors stored as allowed classes, never raw `Error.message`.
- Document: `generation` counter, initially 1. Chunk replacement locks the row and verifies generation; the full version model will be F17. Synchronous explicit ingest preserves the existing contract and applies the same generation check.
- Forget cancels pending/running document jobs, clears tokens, and preserves the new cleanup job. It cannot recreate chunks on a deleted document.

## API, MCP, and Observability

- `POST /v1/documents`: 201 with document (including generation) and jobId committed together.
- `DELETE /v1/documents/:id`: 204 after SQL deletion; `x-sapiens-cleanup-job` header for the still-pending durable cleanup. Does not claim that every byte is already deleted.
- MCP `document_forget` returns the content-free receipt; `currentStore`/`original` status transitions from pending to removed/shared when the worker finishes. `memory_forget` returns the same shape with original cleanup not applicable.
- Job console, full receipts, backup/forget policies, and client invalidations remain F20/F16/F26. They are not implied by this tranche.

## Migration and Rollout Limits

Additive migration `004_document-jobs.sql`: generation, token/expirations, deduplication, and lease index. Old running jobs without tokens become recoverable pending jobs.

Before a deploy, stop new API writers and old workers, then migrate and start API/workers with the same protocol. Old writers do not acquire the barrier: it is unsafe to declare consistent snapshots or perform a rolling rollback to those workers when `blob_cleanup` jobs exist. No steps have been executed in production.

The guarantee is at-least-once with idempotent effects and fencing, not global exactly-once between SQL and filesystem. Leases/cleanup require PostgreSQL and an available worker; the pending response remains explicit. Actual status and tests are in the F05/F24 registry.
