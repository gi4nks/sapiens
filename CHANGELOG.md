# Changelog

All notable changes to this project will be documented in this file. See [commit-and-tag-version](https://github.com/absolute-version/commit-and-tag-version) for commit guidelines.

## 1.1.0 (2026-12-03)

### Added

- **Deterministic Canonical Facts (`migrations/023_canonical-facts.sql`)**: key-value `canonical_facts` table with `UNIQUE (scope, fact_key) WHERE status = 'confirmed' AND valid_until IS NULL` and atomic revisioned supersession.
- **Canonical Facts REST & Always-On Context (`src/app.ts`, `src/openapi.ts`, `src/client.ts`)**: `GET /v1/facts/canonical` (verbatim values + explicit `missingKeys`), `PUT /v1/facts/canonical/:factKey`, `DELETE /v1/facts/canonical/:factKey`, and automatic `## Canonical facts (verified, verbatim)` injection in `POST /v1/context` (`includeCanonical: true`).
- **MCP Zero-Hallucination Profile (`src/mcp.ts`)**: added `canonical_facts_get` tool and `sapiens://profile/personal` MCP Resource (`capabilities.resources`).

## 1.0.0 (2026-11-28)

### Features

- Versioned HTTP API (`/v1`) with Fastify, Zod validation, and OpenAPI 3.0.3 (`/openapi.json`).
- PostgreSQL + `pgvector` canonical store with three memory horizons (`short`, `medium`, `long`), provenance, revision history, audit trail, and deterministic credential filtering.
- Scoped Bearer grants (`connector_grants`) with SHA-256 hashing, rotation overlap, and owner admin CLI/UI (`/admin`, `/admin/jobs`).
- Binary document ingestion (PDF, DOCX, EPUB, text/markdown) with leased worker extraction, optional local OCR, and hybrid FTS + vector retrieval.
- MCP stdio server, TypeScript SDK (`@gi4nks/sapiens/client`), CLI (`sapiens`), portability export/import, and encrypted backup/recovery tooling.
