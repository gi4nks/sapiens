# SPEC-020 — Project and Book Knowledge Packs

**Status:** Implemented locally and verified on isolated PostgreSQL · **Feature:** F28

## Purpose

A knowledge pack is an owner-curated recipe that associates an external project/book identity with allowed Sapiens scopes, retrieval thresholds, and a budget. It lets a consumer such as Homo assemble lore and decisions with provenance without merging books, duplicating manuscripts, or turning document chunks into personal memories.

## Persisted Data

The `knowledge_packs` table contains UUID, kind (`book` or `project`), `external_id`, label, unique lists of memory/document scopes, maximum budget 128–32,000 UTF-8 bytes, memory/document limits, fallback mode, version, owner client, and timestamps. The unique key is `(pack_kind, external_id)`. No memory/document content or query is copied into the pack. Schema changes are additive in migration `020_knowledge-packs.sql`.

## Grants and Contracts

- `PUT /v1/knowledge-packs`: requires `memory:approve:<scope>` for each memory scope and `document:manage:<scope>` for each document scope; upsert increments the version and records content-free audit.
- `POST /v1/knowledge-packs/{id}/resolve`: requires `memory:read:<scope>` and `document:read:<scope>` for **all** configured scopes; a single missing grant returns `403` before search.
- `DELETE /v1/knowledge-packs/{id}`: requires the same management grants as definition.
- Query/purpose are validated with Zod; the response does not include unconfigured scopes.

## Resolution and Citations

Memories: only `confirmed` and temporally valid at the resolution snapshot. Each result includes ID, scope, revision, and selection. Documents: each citation includes document ID, chunk ID, scope, generation, SHA-256, locator, and selected chunk text. `sourceIds` and `citationIds` list the identifiers actually included. The exact version is resolved with `GET /v1/documents/{id}/versions/{generation}` and `document:read` grant.

The budget limits the full `contextText`, including the header, counting `Buffer.byteLength(..., 'utf8')`. A line is included only if it fits completely; omitted counts are explicit. Structured provenance metadata is returned separately and is not part of the context passed to the model. The consumer must still use the declared budget when composing its own prompt.

## Vertical and Limits

Verification uses synthetic Homo Book A and Book B fixtures: consumer A resolves only A; resolving B without a grant is denied; memory revision and exact citation are resolved; a separate consumer cycle executes proposal, correction, and forget. This proves the service-to-consumer contract, not a live Homo UI integration. No env vars were added: budget and scopes live in the pack definition.
