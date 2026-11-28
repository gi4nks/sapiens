# Changelog

All notable changes to this project will be documented in this file. See [commit-and-tag-version](https://github.com/absolute-version/commit-and-tag-version) for commit guidelines.

## 1.0.0 (2026-11-28)

### Features

- Versioned HTTP API (`/v1`) with Fastify, Zod validation, and OpenAPI 3.0.3 (`/openapi.json`).
- PostgreSQL + `pgvector` canonical store with three memory horizons (`short`, `medium`, `long`), provenance, revision history, audit trail, and deterministic credential filtering.
- Scoped Bearer grants (`connector_grants`) with SHA-256 hashing, rotation overlap, and owner admin CLI/UI (`/admin`, `/admin/jobs`).
- Binary document ingestion (PDF, DOCX, EPUB, text/markdown) with leased worker extraction, optional local OCR, and hybrid FTS + vector retrieval.
- MCP stdio server, TypeScript SDK (`@gi4nks/sapiens/client`), CLI (`sapiens`), portability export/import, and encrypted backup/recovery tooling.
