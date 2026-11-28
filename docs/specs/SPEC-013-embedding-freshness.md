# SPEC-013 — Embedding Freshness and Reindexing

## Contract

Memory and chunk embeddings are derived data. Semantic search uses them only if profile, content, revision/generation, `ready` status, and active model fingerprint all match. PostgreSQL lexical search remains available when the provider is offline or the embedding is not up to date.

Every modification to a memory invalidates its embedding in the same transaction. The publisher verifies the revision and content SHA-256 before publishing; for chunks it verifies document generation, SHA-256, and text. A late response can be discarded without making the stale vector visible.

## Model Identity

Ollama exposes the model list via `GET /api/tags`. Sapiens uses the model digest returned by that API as the fingerprint, refreshing it every 30 seconds. If the model is not present or the endpoint is unreachable, the embedding is not declared valid and the lexical path remains available. For providers without a native fingerprint, the local fallback is the configured identity `provider:model`; these adapters must expose a content fingerprint to detect weights replaced without a name change.

## Backfill

`POST /v1/maintenance/reindex` requires a `memory:approve:<scope>` grant and queues a deduplicated job per scope with HTTP 202 response. The worker resumes memories and chunks in batches, re-reads the text already stored in PostgreSQL, and neither re-acquires nor reloads the originals. Failures are retryable; a new request also reopens a terminal job. The worker publishes each vector with its fence and completes the job only when no outdated items remain.

## Migration and Limits

`006_embedding-freshness.sql` does not assume pre-existing vectors are up to date: it marks them `pending` and makes them ineligible until backfill. Invalidation does not delete texts or document originals. The endpoint accepts only authorized scopes and does not expose text in the job payload.

## Acceptance Checks

- Edit with provider offline: the old vector does not participate in search; FTS/ILIKE continues to find the current text.
- Repeatable backfill: memory and chunk embeddings return to `ready`; chunk text comes from the database.
- Stale async response: fenced update rejected if revision, generation, or hash changed.
- Weight replacement under the same Ollama tag: changed digest makes the previous vector ineligible and includes it in backfill.

## Operational Status

Verified on PostgreSQL 17 with pgvector in an isolated environment. Not deployed; vectors already present on the host will be regenerated when the code and migration are distributed and reindex is triggered by an authorized grant.
