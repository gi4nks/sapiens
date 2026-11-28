# SPEC-004 — Integration Contracts

**Status:** Initial draft

### Idempotency and Operational Receipts (F23)

`POST /v1/memories` and `POST /v1/memories/extract` optionally accept `Idempotency-Key` (8–200 visible ASCII characters). Sapiens stores only the SHA-256 of the key and normalized payload, bound to client, operation, and scope; it does not duplicate the extraction source text. The receipt instead retains the API result needed for replay, which may contain the proposed memory; it is protected by the same client/scope constraint and expires after 30 days. Replay with the same key/payload returns the already persisted result; reuse with a different operation, scope, or payload produces `409 idempotency_key_conflict`. A concurrent/incomplete request responds `202` with a polling URL. `GET /v1/operations/{id}` exposes status and outcome only to the same authenticated client and an active grant on the scope. Maintenance removes expired rows.

Extraction records each successful proposal and uses `Promise.allSettled`: any failed candidates produce `207`, `partial` status, failure count, and a queryable receipt. Per-candidate errors do not include prompts, raw output, or provider details. Omitting the header preserves the legacy contract without a ledger. `pending` means a non-terminal outcome: the client must not assume rollback or retry with a new key; it must poll the same receipt. A conclusion is not inferred from an HTTP timeout.

## Interfaces

Versioned REST (`/v1`) is the primary contract. MCP exposes narrow use cases on top of the same application layer. TypeScript SDK and CLI are API clients, not privileged lanes. No tool uses SQL or internal tables.

### v1 Operations

- `POST /v1/memories` — creates a proposed memory with content, kind, candidate horizon, source, and scope. Client identity comes from the token and not from the body.
- `POST /v1/memories/extract` — sends explicitly selected text to host inference; the server saves only typed candidates as `proposed`.
- `GET /v1/memories/{id}`; `PATCH /v1/memories/{id}` — authorized read/correction with a new version.
- `POST /v1/memories/search` — query, scope, purpose, optional horizon, limit; result with provenance and rationale.
- `POST /v1/memories/{id}/confirm` and `/reject` — explicit approval workflow.
- `POST /v1/context` — generates minimal context for a task/client; includes token budget and sources.
- `POST /v1/documents` and `POST /v1/documents/{id}/ingest` — authorized upload/import and idempotent ingest.
- `POST /v1/documents/upload?title=...&scope=...` — binary upload of PDF/DOCX/EPUB/text with byte-level format verification, bounded size, and preserved original.
- `GET /v1/documents/{id}/original` — returns the original only with `document:read:<scope>` and verified SHA-256.
- `GET /v1/documents/{id}/jobs` — exposes safe status/progress for the current generation with `document:read:<scope>`; `POST /v1/jobs/{id}/retry` and `/cancel` require `document:manage:<scope>` and the expected generation. See [SPEC-017](SPEC-017-document-job-console.md).
- `GET /v1/documents?scope=...&limit=...&cursor=...` and `GET /v1/documents/{id}` — stable cursor-paginated listing and scoped detail of parser/index/embedding, without exposing blob keys.
- `POST /v1/documents/search` — chunk retrieval with citations.
- `GET /v1/documents/{id}/versions/{generation}` — resolves the immutable citation only within an authorized scope; responds with available version, unavailable, or tombstone.
- `POST /v1/memories/{id}/sources` — links a selected source excerpt or exact-version document chunk citation; requires `memory:write:<scope>` grant and, for document sources, also `document:read:<scope>`.
- `GET/POST /v1/memory-conflicts`; `POST /v1/memory-conflicts/{id}/resolve` — inspects, opens, and resolves groups of conflicting statements under memory read/approve grants.
- `POST /v1/memory-feedback` — records retrieval feedback with query hash, without accepting raw queries or documents; requires `memory:feedback:<scope>`.
- `GET /v1/memory-feedback` — exports non-expired feedback for evaluation under `memory:read:<scope>`.
- `POST /v1/memories/{id}/review` — owner reconfirms, snoozes, or disables a `review_due_at` reminder with `If-Match` of the observed revision.
- `GET /v1/export`; `DELETE /v1/memories/{id}`; `DELETE /v1/documents/{id}` — owner rights with audit.
- `GET /v1/deletions/{id}`; `GET /v1/deletions/events` — content-free receipts and invalidations, filtered by scope deletion grants; composite opaque cursor without global sequence.
- `GET /v1/changes?scope=...&kind=memory|document&after=...&limit=...` — content-free incremental feed for an authorized scope and kind; cursor bound to both, initial snapshot/resync, and at-least-once replay. See [SPEC-018](SPEC-018-scoped-change-feed.md).
- `POST /v1/memories/{id}/confirm` and `/reject` — explicit approval workflow.
- `GET /v1/memories`, `GET /v1/memories/{id}/versions` and `GET /v1/stats` — paginated filtered list (including `proposed`), immutable version history, and aggregate stats over authorized scopes.
- `POST /v1/maintenance/expire` — audited transition to `expired` of memories with `valid_until <= now()`.
- `GET /live`, `/ready` — health without secrets or personal content.
- `GET /openapi.json` — OpenAPI 3.0.3 specification generated from runtime Zod contracts, without personal data.
- `npm run connector:create` and `npm run connector:admin` — owner CLI separate from the client contract: creation with expiry, scope preview, redacted inventory, revocation, and rotation with bounded overlap.
- `GET /admin` — lightweight HTML shell for inspection, approval, correction, and deletion behind a client-side Bearer token.

Implemented and deployed: `GET /live`, `GET /ready`, `POST /v1/memories`, `POST /v1/memories/extract`, `GET /v1/memories/{id}`, `PATCH /v1/memories/{id}`, `POST /v1/memories/search`, `POST /v1/context`, `GET /v1/export`, `DELETE /v1/memories/{id}`, `POST /v1/memories/{id}/confirm`, and `/reject`. Locally implemented as well: `GET /v1/memories`, `GET /v1/memories/{id}/versions`, `GET /v1/stats`, `POST /v1/maintenance/expire`, `POST /v1/maintenance/reindex`, `POST/GET /v1/documents`, `POST /v1/documents/{id}/ingest`, `POST /v1/documents/search`, `DELETE /v1/documents/{id}`, `GET /admin`, `GET /openapi.json`, the stdio MCP server (`src/mcp.ts`), the async worker (`src/worker.ts`), the TS client (`src/client.ts`), and the CLI (`src/client-cli.ts`). Consumer is connected for reading and proposing; SDK/CLI/MCP are verified only locally and not distributed.

Every read/search request declares `purpose`, scope, and `client_request_id`. The grant explicitly specifies scope/capability (for example `memory:read:personal`, `memory:write:project:homo`); the server filters rows in the database before ranking. Every output carries `memory_ids`, `source_refs`, `as_of`, synthetic ranking reason, and indication of unavailable data. The server enforces payload, result, and time limits.

## MCP

Initially export only narrow tools: `memory_search`, `memory_get`, `memory_propose`, `memory_context`, `document_search`, `memory_correct`, `memory_forget`, `document_forget`. Writing operations require `memory:write` grant; deletion requires a separate `memory:delete` grant and owner identity confirmation. Client `system prompt` is not a security policy.

The `stdio` transport uses one JSON-RPC 2.0 message per line. The server responds to `initialize`, `ping`, `tools/list`, and `tools/call`, does not respond to notifications, represents tool execution errors with `isError: true`, JSON-RPC errors with machine codes, and exits at end-of-input when the client closes stdin. MCP definitions derive from the same Zod schemas: additional fields are rejected before calling REST. All tools remain REST clients and use the dedicated Bearer token, never SQL.

`SapiensClient` is exported from the `@gi4nks/sapiens/client` subpath after build; search, context, memory, and document responses are validated with Zod. `SapiensClientError` exposes code, HTTP status, `outcome`, and `safeToRetry`. A timeout, network error, or 5xx response during a mutation means an **unknown** outcome: the change may have been committed. There is no automatic retry; CLI proposals require `Idempotency-Key`. The CLI supports `search`, `context`, `get`, and `propose`. The package remains private in the repository and has not been published to npm.

The client also exposes `forgetMemory`, `getDeletionReceipt`, and `listDeletionEvents`. `npm run deletions:export -- --output <file>` collects all authorized pages to create a content-free restore overlay, with private output and no overwrite.

The client exposes `listScopeChanges(scope, kind, after, limit)`. `409 change_resync_required` (initial bootstrap) and `410 change_cursor_expired` carry `snapshotCursor` in `SapiensClientError.details`: the consumer must rebuild the current snapshot of the same scope and kind and resume from that cursor. Pages are ordered, bounded, and repeatable; applying a notification multiple times must be harmless. Token/grant revocation is checked on every poll.

## Client Policy

| Client | Default Scope | Write |
|---|---|---|
| Consumer | personal profile + current task; documents only on authorized request/context | proposes; does not confirm critical memories alone |
| Lens | selected workspace/project | proposes project context; no automatic filesystem scan |
| PH | session/project and references to authorized interactions | explicit import or proposal with PH source |
| Codex | explicit repository/workspace | reads authorized context, proposes with session origin |
| Agy | scope declared by tool/instance | capability per function and project, no implicit global grant |
| Homo | selected book/manuscript and lore | writes only on request or authorized workflow; preserves book/chapter ID |

This matrix is a least-privilege baseline to be verified with each connector. Credentials are independent, revocable, and limitable by operations, horizons, and scopes. No client obtains the administrative key.

### `/v1/context` Bundle — F10

The request accepts `tokenBudget` (128–8000, default 2000), `includeDocuments` (default `false`), and `documentLimit` (1–10, default 3), in addition to query, purpose, scope, fallback, and memory limit. The response includes `contextText` composed of whole units, `budget` (`requestedTokens`, `usedTokens`, estimator), `timeSnapshot`, `candidateCounts`, `omittedCounts`, memory `items` with `revision`/`selectionReason`, and `documents` with generation, chunk SHA-256, locator, and `selectionReason`. The estimate uses UTF-8 bytes as a conservative upper bound of the returned text: it does not claim the exact token count of a model's tokenizer and does not include the outer prompt wrapper. Scope, confirmed status, and temporal window are not relaxed to fill the budget.

## Versioning and Compatibility

- OpenAPI is versioned; breaking changes increment the `/vN` major version.
- MCP tool schema derives from shared Zod schemas; the TypeScript SDK validates REST input/output with the same contracts.
- Idempotent `client_request_id` for mutations and ingest.
- Machine-readable errors: `unauthorized`, `forbidden_scope`, `validation_failed`, `not_found`, `conflict`, `provider_unavailable`, `rate_limited`.
- Integrating a new tool requires minimum capability, end-to-end read and write verification, revocation, and isolation tests.

F21 tests include a separate MCP host over stdio with handshake/list/call/error/EOF and an isolated read-only grant; the token does not grant write access. Examples for Codex, Lens, PH, and Agy use explicit scopes and environment variables for distinct credentials. See [examples/connectors](../../examples/connectors/README.md). No package has been published and no consumer/deploy has been modified.

### Knowledge Packs for Homo/Books and Projects (F28)

`PUT /v1/knowledge-packs` creates or updates a definition identified by `(kind, externalId)` (`book|project`); the version increments on each upsert. Management simultaneously requires `memory:approve:<scope>` for each memory scope and `document:manage:<scope>` for each document scope. `POST /v1/knowledge-packs/{id}/resolve` accepts query and purpose: the token must have `memory:read` and `document:read` on all scopes of the pack, even when a category produces no results. The response includes pack version, scopes, memory IDs and revisions, citations with generation, SHA-256, chunk and locator, source/citation IDs, omitted counts, and `contextText` bounded in UTF-8 bytes. The pack does not store content and does not replace citation resolution `GET /v1/documents/{id}/versions/{generation}`.

`SapiensClient.putKnowledgePack`, `resolveKnowledgePack`, and `deleteKnowledgePack` validate the Zod contracts. The synthetic Homo Book A flow is a consumer test based on the real API; integration with the Homo UI and any rollout remain separate and are not declared.

### Document Versions and Citations (F17)

`GET /v1/documents/{id}/versions/{generation}` resolves a citation only if the grant contains `document:read:<scope>` for the version's scope. The `available` response contains the document hash, parser ID, and immutable chunks with hash and UTF-16 locator; `404` does not distinguish between a non-existent document and an unauthorized scope. After deletion, the version remains as a tombstone without chunk text/locators, preserving only references and non-reversible hashes. Legacy versions predating snapshot introduction are not reconstructed: resolution returns `unavailable` when the document is still known.

Document listing/search and `includeDocuments=true` in `/v1/context` also require `document:read:<scope>`. `memory:read:<scope>` allows reading memories and their selected excerpts, but does not grant access to document originals or chunks.

Binary ingestion, allowed MIME formats, error codes, and specific locators are defined in [SPEC-014](SPEC-014-binary-document-ingestion.md). Upload does not imply automatic corpus import. Reading the corpus always requires `document:read:<scope>`; writing and deletion accept dedicated `document:write:<scope>` and `document:delete:<scope>` grants. For explicit compatibility, the previous `memory:write` and `memory:delete` remain accepted only on document operations that already used them. They do not grant listing, search, detail, original, or citations; `memory:read` is not equivalent to `document:read`.

### Multi-Source Evidence — F11

Search continues to return one row per memory; `evidenceSources` collects the many-to-many links with selected excerpt, hash, locator, and version. Document citations bind generation/chunk via foreign keys. Reading the original document requires `document:read:<scope>`, distinct from the memory grant. `POST /v1/memories/{id}/sources` rejects missing or out-of-scope versions/chunks.

Proposals with a source reference are idempotent if the same normalized statement is repeated. Conflicts are created explicitly; an owner resolution selects the winner and effective validity, transfers all evidence links to the winner, supersedes the other memories, and records versions/audits. No merging based solely on semantic proximity.

### Review and Feedback — F13

The console shows ID/revision, scope, horizon, validity, requesting client, selected excerpts, and comparison with the previous revision. Confirm/reject send the `If-Match` of the displayed version; no automatic retry on conflict. Bulk actions first display the complete list of payloads/revisions and then the outcome for each ID. Rejection can include a reason/note bounded to 500 characters. Retrieval feedback accepts only SHA-256 fingerprint, label, and short note: it does not persist prompts or documents. Retention is 90 days and cleanup occurs in the maintenance cycle.

`/v1/stats` statistics and the `GET /v1/memories?review=overdue|upcoming` filter are restricted to the grant's scopes. `review_due_at` does not modify validity or recall; `POST /v1/memories/{id}/review` reconfirms according to policy, snoozes, or disables only the reminder by creating a new revision. Automatic notifications are not configured.

### Owner Portability Orchestration (F29)

`sapiens-portable export` collects only listed scopes and uses existing REST APIs: `memory:export`/`memory:read`, `memory:approve` for policies, `document:read` for corpus, versions, and originals. `preview` reads only mapped target scopes and produces a plan with `writes: 0`. `import --apply true` is the only command that modifies the target; it uses `memory:write`, `memory:approve` to recreate confirmed states, `document:write` for originals, and `memory:approve` for policies. Every package is verified before accessing target APIs. Proposals use `Idempotency-Key`; document records deduplicate by scope/hash; the local manifest supports resume and reports exact target IDs. There is no privileged import API, client-side SQL, exported connector credential, or auto-import on package open. The format and target version limitations are in [SPEC-021](SPEC-021-portable-owner-packages.md).
