# Spec: Refactor `src/app.ts` (1325 lines) by extracting route handlers into Fastify plugins under `src/routes/` — `memories.ts`, `documents.ts`, `policies.ts`, `system.ts` — registered by `buildApp` via `app.register(...)` with shared dependencies passed through `fastify-plugin`-style encapsulation-free registration (no new prefixes/prefix options). Behavior, status codes, error bodies, hook order, and telemetry must be preserved exactly. `src/openapi.ts` and the OpenAPI contract remain unchanged.

- **Date**: 2026-12-20 08:07:39 +0000
- **Branch**: flow/split-src-app-ts-into-fastify-ro-20261220
- **Status**: Completed (6/6 tasks)

## Goal

Refactor `src/app.ts` (1325 lines) by extracting route handlers into Fastify plugins under `src/routes/` — `memories.ts`, `documents.ts`, `policies.ts`, `system.ts` — registered by `buildApp` via `app.register(...)` with shared dependencies passed through `fastify-plugin`-style encapsulation-free registration (no new prefixes/prefix options). Behavior, status codes, error bodies, hook order, and telemetry must be preserved exactly. `src/openapi.ts` and the OpenAPI contract remain unchanged.

## Non-Negotiable Constraints

- Do NOT modify `src/openapi.ts` or the OpenAPI document; parity must still hold (`tests/openapi-parity.test.ts`).
- Preserve all existing behavior: route paths/methods, status codes, error message strings, idempotency handling, rate limiting, telemetry counters, and the onRequest auth/exempt-path hook (exempt paths must keep working regardless of where routes move).
- PostgreSQL on the Sapiens host is the canonical datastore; this is a pure code-structure refactor — no schema, migration, or contract changes.
- TypeScript ESM: use `.js` extensions in imports.
- Prefer surgical `edit` operations over rewriting `src/app.ts` wholesale; new route files may be created fresh.
- `src/server.ts` and `src/worker.ts` keep importing `buildApp`/`AppOptions` from `src/app.ts` — public API of `buildApp(options)` must not change.
- Leave `lint` and the full suite to `flow complete`; verification per task is targeted and fast.

## Tasks

- [x] **T1**: Create `src/routes/context.ts` with a `RouteContext` type (repository, options, telemetry, inferenceGate, limiters, embed/requireCapability/recall/observedRevision/idempotencyKey/payloadDigest helpers) and move those shared helper functions out of `buildApp` into it; `buildApp` constructs the context and keeps registering the error handler, hooks, and a temporary passthrough of nothing yet. | Files: `src/routes/context.ts`, `src/app.ts` | Verify: `npx tsc --noEmit && npx vitest run tests/app.test.ts tests/guards.test.ts`
- [x] **T2**: Create `src/routes/system.ts` plugin registering `/live`, `/ready`, `/openapi.json`, `/admin`, `/admin/jobs`, `/metrics`, `/v1/me`, `/v1/operations/:id`, `/v1/stats`, `/v1/export`; register it from `buildApp` and delete those handlers from `src/app.ts`. | Files: `src/routes/system.ts`, `src/app.ts` | Verify: `npx tsc --noEmit && npx vitest run tests/app.test.ts tests/openapi-parity.test.ts`
- [x] **T3**: Create `src/routes/policies.ts` plugin registering the memory-policies and inference-policies routes (`GET/PUT /v1/memory-policies/:scope[+/preview]`, `GET/PUT /v1/inference-policies/:scope`); register from `buildApp` and remove them from `src/app.ts`. | Files: `src/routes/policies.ts`, `src/app.ts` | Verify: `npx tsc --noEmit && npx vitest run tests/app.test.ts tests/grant-policy.test.ts tests/openapi-parity.test.ts`
- [x] **T4**: Create `src/routes/memories.ts` plugin (part 1): CRUD/list/search/context/confirm/reject/review/versions/sources/suppressions/conflicts/feedback/maintenance/canonical-facts/knowledge-packs routes for `/v1/memories*`, `/v1/memory-suppressions*`, `/v1/memory-conflicts*`, `/v1/memory-feedback*`, `/v1/context`, `/v1/maintenance/*`, `/v1/facts/canonical*`, `/v1/knowledge-packs*`; register from `buildApp` and remove them from `src/app.ts`. | Files: `src/routes/memories.ts`, `src/app.ts` | Verify: `npx tsc --noEmit && npx vitest run tests/app.test.ts tests/memory.test.ts tests/recall.test.ts tests/canonical-facts.test.ts tests/openapi-parity.test.ts`
- [x] **T5**: Create `src/routes/documents.ts` plugin registering the document/jobs/deletions/changes routes (`/v1/documents*`, `/v1/jobs/*`, `/v1/deletions*`, `/v1/changes`) including the `documentBlobKey`/`publicDocument`/`authorizedDocumentScopes` helpers; register from `buildApp` and remove them from `src/app.ts`, leaving `src/app.ts` as thin bootstrap (options validation, Fastify construction, hooks, error handler, plugin registration). | Files: `src/routes/documents.ts`, `src/app.ts` | Verify: `npx tsc --noEmit && npx vitest run tests/app.test.ts tests/documents.test.ts tests/binary-documents.test.ts tests/document-storage.test.ts tests/openapi-parity.test.ts`
- [x] **T6**: Final consolidation pass: remove now-unused imports/helpers from `src/app.ts`, confirm no route remains registered outside `src/routes/`, and run the full verification of the refactor contract. | Files: `src/app.ts` | Verify: `npx vitest run tests/app.test.ts tests/openapi-parity.test.ts && npx tsc --noEmit`

## Execution Log

# Progress Log

## Goal
Split src/app.ts into Fastify route plugins under src/routes/ (memories, documents, policies, system) registered by buildApp, preserving behavior; verify with npm test and the openapi-parity test, no OpenAPI changes

Next task: done

## T1 — Create `src/routes/context.ts` with a `RouteContext` type (repository, options, telemetry, inferenceGate, limiters, embed/requireCapability/recall/observedRevision/idempotencyKey/payloadDigest helpers) and move those shared helper functions out of `buildApp` into it; `buildApp` constructs the context and keeps registering the error handler, hooks, and a temporary passthrough of nothing yet. [2026-12-20 07:07:06]
- **Verify**: `npx tsc --noEmit && npx vitest run tests/app.test.ts tests/guards.test.ts` passed (auto-verified by `flow`).

## T2 — Create `src/routes/system.ts` plugin registering `/live`, `/ready`, `/openapi.json`, `/admin`, `/admin/jobs`, `/metrics`, `/v1/me`, `/v1/operations/:id`, `/v1/stats`, `/v1/export`; register it from `buildApp` and delete those handlers from `src/app.ts`. [2026-12-20 07:15:30]
- **Verify**: `npx tsc --noEmit && npx vitest run tests/app.test.ts tests/openapi-parity.test.ts` passed (auto-verified by `flow`).

## T3 — Create `src/routes/policies.ts` plugin registering the memory-policies and inference-policies routes (`GET/PUT /v1/memory-policies/:scope[+/preview]`, `GET/PUT /v1/inference-policies/:scope`); register from `buildApp` and remove them from `src/app.ts`. [2026-12-20 07:21:23]
- **Verify**: `npx tsc --noEmit && npx vitest run tests/app.test.ts tests/grant-policy.test.ts tests/openapi-parity.test.ts` passed (auto-verified by `flow`).

## T4 — Create `src/routes/memories.ts` plugin (part 1): CRUD/list/search/context/confirm/reject/review/versions/sources/suppressions/conflicts/feedback/maintenance/canonical-facts/knowledge-packs routes for `/v1/memories*`, `/v1/memory-suppressions*`, `/v1/memory-conflicts*`, `/v1/memory-feedback*`, `/v1/context`, `/v1/maintenance/*`, `/v1/facts/canonical*`, `/v1/knowledge-packs*`; register from `buildApp` and remove them from `src/app.ts`. [2026-12-20 07:51:05]
- **Verify**: `npx tsc --noEmit && npx vitest run tests/app.test.ts tests/memory.test.ts tests/recall.test.ts tests/canonical-facts.test.ts tests/openapi-parity.test.ts` passed (auto-verified by `flow`).

## T5 — Create `src/routes/documents.ts` plugin registering the document/jobs/deletions/changes routes (`/v1/documents*`, `/v1/jobs/*`, `/v1/deletions*`, `/v1/changes`) including the `documentBlobKey`/`publicDocument`/`authorizedDocumentScopes` helpers; register from `buildApp` and remove them from `src/app.ts`, leaving `src/app.ts` as thin bootstrap (options validation, Fastify construction, hooks, error handler, plugin registration). [2026-12-20 08:03:47]
- **Verify**: `npx tsc --noEmit && npx vitest run tests/app.test.ts tests/documents.test.ts tests/binary-documents.test.ts tests/document-storage.test.ts tests/openapi-parity.test.ts` passed (auto-verified by `flow`).

## T6 — Final consolidation pass: remove now-unused imports/helpers from `src/app.ts`, confirm no route remains registered outside `src/routes/`, and run the full verification of the refactor contract. [2026-12-20 08:07:39]
- **Verify**: `npx vitest run tests/app.test.ts tests/openapi-parity.test.ts && npx tsc --noEmit` passed (auto-verified by `flow`).
