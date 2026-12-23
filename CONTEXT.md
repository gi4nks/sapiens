# Repository Context

> Keep this file short (under 100 lines). Link detailed rules from `.flow.toml` `[context.rules]`.

## Architecture
- `src/app.ts` — Thin Fastify bootstrap (options validation, hooks, error handler, plugin registration).
- `src/routes/` — Modular Fastify route plugins:
  - `context.ts` (`RouteContext` shared helpers, limiters, capability checks, recall)
  - `system.ts` (`/live`, `/ready`, `/openapi.json`, `/admin*`, `/metrics`, `/v1/me`, `/v1/operations/:id`, `/v1/stats`, `/v1/export`)
  - `policies.ts` (`/v1/memory-policies/:scope*`, `/v1/inference-policies/:scope`)
  - `memories.ts` (`/v1/memories*`, `/v1/context`, `/v1/maintenance/*`, `/v1/facts/canonical*`, `/v1/knowledge-packs*`)
  - `documents.ts` (`/v1/documents*`, `/v1/jobs/*`, `/v1/deletions*`, `/v1/changes`)
- `src/mcp.ts` & `src/client.ts` — MCP server and client (versions derived from `package.json`).
- `migrations/` — SQLite/DB migrations.
- `tests/` — Vitest unit and integration tests.

## Shared Helpers (Reuse First)
- `src/routes/context.ts` — `RouteContext` and shared request helpers (`requireCapability`, `recall`, `observedRevision`, `idempotencyKey`, `payloadDigest`).
- Always derive version strings from `package.json` instead of hardcoding.

## Domain Invariants
- TypeScript ESM: use explicit `.js` extensions on relative imports even in `.ts` files.
- Keep `src/app.ts` thin; place new HTTP endpoints in the appropriate `src/routes/*.ts` plugin.
- Never hardcode client or MCP server versions — read them from `package.json`.
- Deploy runs via the host's atomic release-swap script and healthcheck against `/ready`.

<!-- Local dev environment only — remove or comment out for repositories outside this environment -->
- To publish an HTML report to PicoT, write `.tmp-report-<topic>.html` in the repo root and run `picot-upload .tmp-report-<topic>.html <topic>` (verifies SHA-256 and deletes the local file).
