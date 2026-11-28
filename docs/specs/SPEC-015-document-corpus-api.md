# SPEC-015 — Corpus Navigation and Capabilities (F19)

**Status:** Implemented locally; PostgreSQL acceptance in progress · 2026-11-24

## API and Ordering

- `GET /v1/documents?scope=<scope>&limit=<n>&cursor=<opaque>` requires `document:read:<scope>` for every returned scope; optional `scope` must belong to the grants. Default `limit` 50, range 1–100. Responds with `{items, nextCursor}`.
- Deterministic keyset pagination by `(created_at DESC, id DESC)`. The base64url cursor encodes the date and UUID of the last item; structure, date, and ID are validated. A cursor does not grant access: every page re-runs the SQL scope constraints.
- `GET /v1/documents/{id}` requires a readable document in scope and returns metadata, ingest status, size/hash, generation, parser ID, OCR, safe error, lexical and embedded chunks up to date for the current generation. It does not expose `blobKey` or extract text.
- Original download, search, citations/versions, listing, and detail share the same document read capability. A `memory:read:<scope>` grant does not authorize any of these surfaces.

## Capabilities and Compatibility

Current document capabilities: `document:read:<scope>`, `document:write:<scope>`, `document:delete:<scope>`. Clients may have independent read-only, write, or delete access. To avoid breaking existing clients, `memory:write:<scope>` is temporarily accepted as a compatibility alias only on document write operations that previously required that grant; the same applies to `memory:delete:<scope>` on pre-existing deletions. The policy is scoped in code and documented. Aliases do not grant corpus listing, original download, search, detail, or citations. No grant is created or broadened automatically.

## Privacy and Status

Do not distinguish a missing document from a document in another scope. The cursor is not an authorization token. Metadata responses omit path/blob key; embeddings are counted only when ready and matching the current generation/hash. Status and parser do not include raw error or content.

## F19 Criteria

1. Scope, filter, and pagination return more than 50 items without duplicates or omissions and in deterministic order.
2. Token with only `memory:read` cannot list the corpus; detail/status enforces the same scoped check.
3. Detail exposes parser/index/embedding status without data from other scopes or blob access metadata.

## Rollout

Clients already relying on `memory:write/delete` remain compatible on the same document mutations; new clients must use `document:*`. Dedicated grants must be issued through the already-approved administrative flow, not automatically by Sapiens. No deployment has been executed.
