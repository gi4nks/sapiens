# SPEC-018 — Scoped Incremental Change Feed

**Status:** verified in local tests and isolated PostgreSQL; not deployed · **Feature:** F26

## Scope and Limits

The feed informs an authorized client that a memory or document has changed, so it can update a derived cache. PostgreSQL remains canonical. The feed contains no text, titles, sources, hashes, blob keys, embeddings, or audit rows; it does not replace read APIs and does not grant access to the target. It uses no broker, webhooks, or persistent connections.

## Contract

`GET /v1/changes?scope=<scope>&kind=memory|document&after=<cursor>&limit=1..100`

Each event contains `scope`, `kind`, `sequence`, `cursor`, `targetId`, `action` (`upsert` or `delete`), `revision`, and `changedAt`. Sequence is monotonic only per scope/kind pair. The cursor is opaque and bound to the same pair; reusing it elsewhere or supplying a future position returns `400 validation_failed`.

- Without `after`, the `409 change_resync_required` response includes a `snapshotCursor`. The client loads a full, authorized snapshot of the same scope/kind, then resumes from the cursor. Concurrent modifications may be replayed: application must be idempotent.
- A cursor older than retention returns `410 change_cursor_expired` with a new `snapshotCursor`; rebuild the snapshot and resume from that cursor.
- A `200` page contains events in sequence order and `nextCursor`. If there are no events, the cursor remains unchanged.
- Each new poll re-authenticates the token: revocation or expiration prevents further delivery.

For memory, `memory:read:<scope>` or `memory:delete:<scope>` is required. For documents, `document:read:<scope>` or `document:delete:<scope>` is required; `memory:delete:<scope>` remains a legacy alias only for documents, consistent with pre-existing deletion. `document:write` does not grant feed reading.

## Persistence and Retention

Additive migration `018_scoped-change-feed.sql` installs counters per scope/kind, events, and transactional triggers on `memory_items` and `documents`. Insert, correction, state transition, scope move, and deletion produce the relevant events in the same transaction as the data. Embedding writes that do not change logical content do not generate events. A scope change emits `delete` in the old scope and `upsert` in the new one.

`SAPIENS_CHANGE_FEED_RETENTION_DAYS` is an integer 1–3650, default 90. The worker removes expired events in its periodic cycle; the request also updates the watermark of its own scope/kind to make expired cursor recognition immediate. If no events remain, `earliest_sequence=last_sequence+1`. Pruning locks counters in a stable order before event rows.

## Consumer Cache Coherence

The cache is derived and must not be treated as a datastore. After `upsert`, re-read the target via an authorized API and update only if the received revision is newer; after `delete`, remove the local item. A target that is no longer readable must be removed from the cache even if the notification was `upsert`. On `409`/`410`, clear scope/kind data not present in the snapshot and store the cursor returned by the bootstrap. On `401` or `403`, stop polling and immediately delete the local cache for the request's scope/kind. The consumer must also delete local data when credentials or grants are revoked; Sapiens cannot delete an offline cache.

## Verification and Rollout

Verification covers isolation between scope/kind, authorization and revocation, replay and pagination, deletions, expiration, resume after snapshot, and global pruning. The migration should only be applied with the normal versioned rollout; this feature is not deployed and no cache client has been configured.
