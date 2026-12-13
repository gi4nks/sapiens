# Sapiens

**Private, verifiable personal memory service for AI agents and owner tools.**

Sapiens is a self-hosted service that stores and serves personal memory (preferences, operational context, goals, and knowledge extracted from documents), keeping **PostgreSQL + `pgvector` as the single canonical source of truth**. It cleanly separates LLM-proposed candidates from deterministic validation and persistence.

---

## Key Features

- **Versioned HTTP API (`/v1`) + OpenAPI 3.0.3**: Fastify, TypeScript ESM, runtime Zod validation (`/openapi.json`, `/live`, `/ready`).
- **Three memory horizons**: `short` (session), `medium` (active projects), `long` (durable facts and preferences) with temporal validity, revision history, and an audit trail.
- **Deterministic canonical facts**: key-value identity & core facts (`canonical_facts`, `GET/PUT/DELETE /v1/facts/canonical`) with `UNIQUE (scope, fact_key)` active constraint, automatic always-on injection in `/v1/context`, explicit `missingKeys`, MCP tool `canonical_facts_get`, and MCP Resource `sapiens://profile/personal`.
- **Human-in-the-loop**: every memory starts as `proposed` and becomes searchable only after confirmation (`confirmed`).
- **Least privilege**: per-client scoped Bearer grants (stored as SHA-256 hashes) + deterministic credential filtering (`containsCredential`).
- **Document ingestion & hybrid search**: PDF/DOCX/EPUB/Markdown/text upload, leased worker extraction, optional local OCR, and FTS + `pgvector` retrieval.
- **Multiple interfaces**: REST API, TypeScript SDK (`@gi4nks/sapiens/client`), CLI (`sapiens`), stdio MCP server (`npm run mcp`), Owner Admin UI (`/admin`, `/admin/jobs`), and portable owner export/import.
- **Optional inference**: Ollama-compatible adapter (`INFERENCE_BASE_URL`, `EMBEDDING_BASE_URL`, plus unified `LLM_ENDPOINT`/`LLM_MODEL`/`LLM_EMBED_MODEL`/`LLM_API_KEY` aliases aligned with `lens` and `ph`). If the AI provider is offline, CRUD, approvals, lexical search, and export remain operational.

---

## Quickstart (Local)

Prerequisites: **Node.js 22.13+** (or 24+) and **PostgreSQL 15+** (17 recommended) with `pgcrypto` and `pgvector`.

```sh
npm ci
cp .env.example .env
# Set DATABASE_URL in .env
npm run build
npm run migrate
npm run preflight
npm start
```

For **Docker Compose**, see the [Installation Guide](docs/INSTALLATION.md#option-b--docker-compose).

### Create your first client grant and verify

```sh
npm run connector:create -- my-agent \
  memory:read:personal,memory:write:personal,memory:approve:personal

curl -fsS http://127.0.0.1:8787/live
curl -fsS http://127.0.0.1:8787/ready
```

---

## Tests and Checks

```sh
make check          # type-check + build + test
make db-migrate     # build + apply pending SQL migrations
make db-preflight   # build + verify config and schema readiness
npm run type-check
npm run build
npm test
npm run test:backup
```

For full PostgreSQL + `pgvector` integration tests: `npm run test:integration` (with `SAPIENS_TEST_DATABASE_URL`).

---

## Release and Semantic Versioning

Sapiens uses Conventional Commits and [`commit-and-tag-version`](https://github.com/absolute-version/commit-and-tag-version) with [`.versionrc.json`](.versionrc.json):

```sh
npm run release:dry     # Preview version bump and CHANGELOG.md diff
npm run release         # Auto-bump from commits, update CHANGELOG.md, tag vX.Y.Z
npm run release:minor   # Force minor bump
npm run release:major   # Force major bump
```

GitHub Actions workflows are configured in [CI](.github/workflows/ci.yml) and [Release](.github/workflows/release.yml) (tarball `.tgz` + `.sha256` and GitHub Release on `vX.Y.Z` tags or `workflow_dispatch`).

---

## Documentation

- [Documentation Index](docs/README.md)
- [Architecture & Diagrams](docs/ARCHITECTURE.md)
- [Database & Migrations](docs/database.md)
- [Installation Guide](docs/INSTALLATION.md)
- [User Manual](docs/USER-MANUAL.md)
- [API Reference (`/v1`)](docs/api-usage.md)
- [Deployment & Encrypted Backups](docs/deployment.md)
- [Specifications](docs/specs/SPEC-INDEX.md) and [ADR-001](docs/adr/ADR-001-service-boundary-and-storage.md)
