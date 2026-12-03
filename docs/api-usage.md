# API Usage Guide

All `/v1/*` routes require `Authorization: Bearer <token>` authentication. The `/live`, `/ready`, `/openapi.json`, and `/admin` (data-free UI shell) endpoints are public and do not expose personal data.

The complete machine-readable specification is always available at:

```sh
curl -fsS http://127.0.0.1:8787/openapi.json
```

## Grants and Scopes

Each token is associated with a `client` and a list of per-scope capabilities:

| Capability | Authorized Operations |
|---|---|
| `memory:read:<scope>` | `GET /v1/memories`, `GET /v1/memories/{id}`, `GET /v1/memories/{id}/versions`, `GET /v1/stats`, `GET /v1/facts/canonical`, `POST /v1/memories/search`, `POST /v1/context` |
| `memory:write:<scope>` | `POST /v1/memories`, `PATCH /v1/memories/{id}` |
| `memory:infer:<scope>` | `POST /v1/memories/extract` |
| `memory:approve:<scope>` | `POST /v1/memories/{id}/confirm`, `POST /v1/memories/{id}/reject`, `PUT /v1/facts/canonical/{factKey}`, `POST /v1/maintenance/expire`, `POST /v1/maintenance/reindex` |
| `memory:approve:<scope>` + `document:manage:<scope>` | Pack management: `PUT/DELETE /v1/knowledge-packs` for all configured scopes |
| `memory:read:<scope>` + `document:read:<scope>` | `POST /v1/knowledge-packs/{id}/resolve`, only with grants for every scope in the pack |
| `memory:delete:<scope>` | `DELETE /v1/memories/{id}`, `DELETE /v1/facts/canonical/{factKey}` |
| `memory:export:<scope>` | `GET /v1/export?scope=<scope>` |

Creating a local connector:

```sh
npm run connector:create -- consumer \
  memory:read:personal,memory:write:personal,memory:infer:personal,memory:approve:personal,memory:delete:personal,memory:export:personal
```

## Memory Lifecycle

### 1. Proposing a Memory (`POST /v1/memories`)

Every memory starts in the `proposed` state. You can optionally specify `validFrom` and `validUntil` (ISO 8601 UTC) to control the temporal validity window (useful for `short` and `medium` horizons).

```sh
curl -sS -X POST http://127.0.0.1:8787/v1/memories \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "content": "Prefers concise technical answers in English.",
    "kind": "preference",
    "horizon": "long",
    "scope": "personal",
    "topic": "communication-style",
    "confidence": 0.9,
    "source": {
      "type": "user_input",
      "reference": "manual-setup"
    }
  }'
```

### 2. Extracting Proposals from Text (`POST /v1/memories/extract`)

Sends explicitly selected text to the configured inference provider (`INFERENCE_BASE_URL`). Extracted candidates are always saved as `proposed`. If the provider is not configured or does not respond, the endpoint returns `503 inference_unavailable` without impacting other APIs.

```sh
curl -sS -X POST http://127.0.0.1:8787/v1/memories/extract \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "text": "This week I am working on the Sapiens documentation.",
    "scope": "personal",
    "source": {
      "type": "conversation",
      "reference": "session-12"
    }
  }'
```

### 3. Confirming or Rejecting (`POST /v1/memories/{id}/confirm` | `/reject`)

Only memories in the `confirmed` state are returned by `/v1/memories/search` and `/v1/context`.

```sh
curl -sS -X POST "http://127.0.0.1:8787/v1/memories/$MEMORY_ID/confirm" \
  -H "Authorization: Bearer $TOKEN"
```

### 4. Search and Context (`POST /v1/memories/search` and `POST /v1/context`)

Both endpoints enforce:
- isolation by token-authorized scopes;
- `status = 'confirmed'` filter;
- temporal validity filter (`valid_from <= now()` and `valid_until IS NULL OR valid_until > now()`).

Search accepts an optional `scope` to restrict recall to a granted scope. `mode: "recent"` directly selects confirmed and temporally valid records, without embeddings. `fallback: "recent"` explicitly enables the same recent recall when the query finds no results; the default is `"none"`. Context accepts the same `fallback`, always within its own scope and with a maximum of five items. Responses include `fallbackUsed` and `recallMode`; no fallback uses the administrative list. The `sourceIds` format continues to identify the returned memories.

```sh
curl -sS -X POST http://127.0.0.1:8787/v1/context \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "query": "answers",
    "scope": "personal",
    "purpose": "assistant-reply",
    "limit": 5
  }'
```

### Curated Book/Project Knowledge Packs (F28)

The owner defines the scopes and a UTF-8 limit; the pack stores the recipe and external identity, not copied content. Management grants are required on all memory and document scopes. The consumer needs read grants on all scopes, even if a search returns no items. `resolve` returns memory revisions and citations with generation/hash/locator; the context line is included in full or omitted to respect `maxContextBytes`.

```sh
curl -sS -X PUT http://127.0.0.1:8787/v1/knowledge-packs \
  -H "Authorization: Bearer $OWNER_TOKEN" -H 'Content-Type: application/json' \
  -d '{"kind":"book","externalId":"homo:book-a","label":"Homo Book A","memoryScopes":["homo:book-a:memory"],"documentScopes":["homo:book-a:documents"],"maxContextBytes":12000,"memoryLimit":20,"documentLimit":8,"fallback":"none"}'

curl -sS -X POST "http://127.0.0.1:8787/v1/knowledge-packs/$PACK_ID/resolve" \
  -H "Authorization: Bearer $HOMO_TOKEN" -H 'Content-Type: application/json' \
  -d '{"query":"chapter lore and character decisions","purpose":"homo-chapter-draft"}'
```

Returned citations are verified with `GET /v1/documents/{documentId}/versions/{generation}`. For the contract and limits, see [SPEC-020](specs/SPEC-020-knowledge-packs.md). `SapiensClient` exposes `putKnowledgePack`, `resolveKnowledgePack`, and `deleteKnowledgePack`.

### Portable Owner Package (F29)

Portable export combines scoped records, memory versions, sources, policies, and document versions. Binary originals are included only with `--include-originals true`; grants and tokens are not exported. Files are canonicalized JSON with a SHA-256 digest, created without overwriting and with owner-only permissions. Import requires an explicit mapping and two steps: `preview` (read-only, `writes: 0`) and `import --apply true`. Preview reports duplicates, conflicts, non-importable states, and missing originals. Conflicts block the import before any writes.

```sh
npm run sapiens:portable -- export --memory-scopes personal,project:book-a \
  --document-scopes book-a-documents --include-originals true --include-policies true \
  --output ./owner-export.sapiens.json
npm run sapiens:portable -- preview --file ./owner-export.sapiens.json --mapping ./scope-map.json
npm run sapiens:portable -- import --file ./owner-export.sapiens.json --mapping ./scope-map.json \
  --manifest ./import-operation.json --apply true
```

The JSON mapping contains `memoryScopes` and `documentScopes`, each mapping source scopes to target scopes. The manifest binds package digest and mapping, records source/target IDs, and advances after each record. After an interruption, re-run the same command with the same files. Recreated memories remain `proposed`, except originally confirmed records, which require the owner `memory:approve` grant; re-ingested document originals produce new generations/chunks. Historical revisions remain in the package but are not retroactively inserted into the target history. See [SPEC-021](specs/SPEC-021-portable-owner-packages.md).

### 5. Correction, Export, and Deletion

- **Correction** (`PATCH /v1/memories/{id}`): updates `content`, `horizon`, `topic`, `confidence`, or `validUntil` (including `null` to remove expiration), creating a new entry in `memory_versions` and an event in `memory_audit`.
- **Export** (`GET /v1/export?scope=personal`): returns all memories for the requested scope in JSON format.
- **Deletion** (`DELETE /v1/memories/{id}`, `DELETE /v1/documents/{id}`): returns a deleted-content receipt. The receipt distinguishes removal from current PostgreSQL, original cleanup, and backup retention. Retries in the same authorized scope return the same operation without recreating content.
- **Receipts and invalidations** (`GET /v1/deletions/{id}`, `GET /v1/deletions/events?after=<opaque-cursor>&limit=100`): require `memory:delete:<scope>` or `document:delete:<scope>` grant; expose ID, scope, and statuses, never deleted text. The cursor is derived from an authorized event and does not use a global cross-scope sequence. Consume events to invalidate external caches.
- **Change feed cache** (`GET /v1/changes?scope=<scope>&kind=memory|document&after=<cursor>&limit=100`): requires read/delete on the same scope and kind, contains no text. The first poll returns `409` with `snapshotCursor`; expired cursor returns `410`. In both cases, load a scoped snapshot and resume from the cursor. Events are replayable: apply them idempotently. On `401`/`403`, stop polling and clear the local cache for that scope/kind. Retention is configurable with `SAPIENS_CHANGE_FEED_RETENTION_DAYS` (default 90). Details in [SPEC-018](specs/SPEC-018-scoped-change-feed.md).
- **Restore with subsequent deletions**: export the current view with `npm run deletions:export -- --output <new-file>` using a token with delete grants for the scopes to protect. Keep the file encrypted and outside the backup set; when restoring an earlier archive, pass it to `scripts/restore-recovery.py --deletion-overlay <file>`. Historical bundles retain data until their own expiration.
- **Explicit capture and "do not remember" rules**: `POST /v1/memories/capture-preview` requires `selectionConfirmed: true`, `memory:infer` and `memory:write` grants, and returns editable candidates without persistence. Discarding the preview means dismiss; to save a candidate, edit it and submit it with `POST /v1/memories`, which remains `proposed` until owner confirmation. `/v1/memories/extract` also requires the `selectionConfirmed: true` attestation. The owner manages `content`, `topic`, or `source` rules with `POST/GET/DELETE /v1/memory-suppressions`; the `SAPIENS_SUPPRESSION_HMAC_KEY` key must be stable and guarded. For details and limits, see [SPEC-019](specs/SPEC-019-deliberate-capture.md).

### 6. Inspection, Statistics, and Web Dashboard (`/admin`)

- **Filtered list** (`GET /v1/memories`): supports `scope`, `status` (`proposed`, `confirmed`, `rejected`, `superseded`, `expired`), `horizon`, `kind`, `topic`, `q`, `limit`, and `offset`.
- **Version history** (`GET /v1/memories/{id}/versions`): returns the immutable change history (`memory_versions`) of the memory.
- **Statistics** (`GET /v1/stats`): returns counts by status, horizon, kind, scope, top topics, top clients, and expired or expiring-within-7-days memories.
- **Deterministic expiration** (`POST /v1/maintenance/expire`): transitions memories with `validUntil <= now()` to `expired` status, recording the `expire` event in `memory_audit`.
- **Embedding reindex (`POST /v1/maintenance/reindex`)**: when `EMBEDDING_MODEL` is configured, generates missing `pgvector` vectors for the active embedding profile; if `EMBEDDING_MODEL` is not set or the provider does not respond, search automatically continues in full-text mode.
- **Web Dashboard (`/admin`)**: opening `http://127.0.0.1:8787/admin` in a browser and entering your Bearer token (stored only in `sessionStorage`) lets you view statistics, filter pending proposals, inspect version history, confirm, reject, correct, mark expired, or forget memories.

### 7. Documents, Async Worker, and MCP Server

- **Documents (`/v1/documents*`)**:
  - New originals: `v2/<sha256(scope)>/<sha256(content)>` keys, with atomic publication and hash verification. Legacy references remain readable and are not automatically migrated. An original shared by other documents is not removed by deleting a single document.
  - `POST /v1/documents` (`memory:write:<scope>`): saves the original file in the blob store (`SAPIENS_BLOB_DIR`), records the document in PostgreSQL, and queues a `document_ingest` job.
  - `POST /v1/documents/{id}/ingest` (`memory:write:<scope>`): runs (or idempotently re-runs) deterministic chunking with locators and, if `EMBEDDING_MODEL` is active, generates chunk embeddings.
  - `POST /v1/documents/search` (`memory:read:*`): hybrid FTS + `pgvector` search over chunks with citations (`documentTitle`, `ordinal`, `locator`).
  - `DELETE /v1/documents/{id}` (`memory:delete:*`): removes document/chunks, cancels active ingest, and records audit and original cleanup in the same transaction. Responds `204` with `x-sapiens-cleanup-job`; the worker deletes the original only when unreferenced. Physical cleanup is pending, not already completed by the HTTP response.
- **Async worker (`npm run worker`)**: consumes `document_ingest`, `memory_expire`, and `blob_cleanup` with a 30-second lease, renewal, fencing, up to five attempts, and exponential retry. Recovers expired claims and drains active work before shutdown. See SPEC-010 for migration and storage protocol.
- **Read-only administrative inventory**: after building, `npm run blobs:inventory -- --output <new-manifest.json>` checks catalog, legacy collisions, and hashes without modifying data. Protect the manifest; it contains scope metadata but no content or tokens. Migrating originals requires a separate, authorized operation.
- **MCP Server (`npm run mcp`)**: JSON-RPC 2.0 transport over `stdio` configurable with `SAPIENS_URL` and `SAPIENS_TOKEN`; responds to `initialize`, `ping`, `tools/list`, and `tools/call`, ignores notifications, and exits on EOF. Exposes `memory_search`, `memory_get`, `memory_propose`, `memory_context`, `memory_correct`, `memory_forget`, `document_search`, and `document_forget` via REST `/v1/*`. Zod tool schemas reject undeclared properties; separate grants remain enforced by the API.
- **TS Client (`@gi4nks/sapiens/client`)**: after `npm run build`, `SapiensClient` exposes get/search/context/propose/correct/document-search/forget, validates responses with Zod, and returns `SapiensClientError`. If a mutation times out or receives a 5xx response, `outcome` is `unknown` because it might already have been committed; no automatic retry. Proposals can use `Idempotency-Key`.
- **CLI (`npm run sapiens --`)**: `search`, `context`, `get`, and `propose --file <json> --idempotency-key <key>`. Reads `SAPIENS_URL`/`SAPIENS_TOKEN` from the environment or `.env`; does not accept tokens on the command line and redacts input/error details.
- **Connector examples**: [Codex, Lens, PH, and Agy](../examples/connectors/README.md) use separate tokens and explicit scopes. The SDK package remains private and has not been published; no host connector has been configured or distributed.

## Security and Error Codes

Proposals and texts sent for extraction are deterministically filtered before persistence or LLM call: strings containing private keys, `Bearer` headers, known tokens (`sk-`, `ghp_`, etc.), or high-entropy tokens are rejected with `400 validation_failed`.

Main error codes:
- `400 validation_failed` — payload or parameters do not conform to Zod schemas (including credential filter or `validUntil <= validFrom`).
- `401 unauthorized` — missing, invalid, revoked, or expired token.
- `403 forbidden_scope` — valid token lacking the required capability for the specified scope.
- `404 not_found` — non-existent resource or outside the scopes accessible by the token.
- `503 inference_unavailable` — inference provider not configured or unreachable.
