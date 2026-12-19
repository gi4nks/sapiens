# Spec: Standardize minor contract/entrypoint helpers in the Sapiens API and add a Vitest test guaranteeing that every `/v1` route registered by `buildApp()` is documented in `buildOpenApiDocument().paths`. No refactors of `src/memory/postgres.ts` and no changes to API response shapes.

- **Date**: 2026-12-19 12:09:41 +0000
- **Branch**: flow/standardize-minor-contract-entry-20261219
- **Status**: Completed (4/4 tasks)

## Goal

Standardize minor contract/entrypoint helpers in the Sapiens API and add a Vitest test guaranteeing that every `/v1` route registered by `buildApp()` is documented in `buildOpenApiDocument().paths`. No refactors of `src/memory/postgres.ts` and no changes to API response shapes.

## Non-Negotiable Constraints

- Do NOT refactor `src/memory/postgres.ts`.
- Do NOT change API response shapes (schemas/validators only affect parsing/validation, never responses).
- Sapiens project rules: TypeScript ESM (`.js` import extensions), Zod for contract validation, `docs/` is the design contract (update only if behavior/schema decisions change — these tasks do not), surgical `edit` operations preferred over rewriting files.
- Entrypoint detection in `src/mcp.ts` / `src/worker.ts` must match the existing pattern in `src/preflight.ts`: `import.meta.url === pathToFileURL(resolve(process.argv[1])).href` (import `pathToFileURL` from `node:url`, `resolve` from `node:path`).
- Never log secrets; no changes to auth, grants, or persistence behavior.
- Preserve existing tests; run targeted verifications per task.

## Tasks

- [x] **T1**: Add `feedbackListQuerySchema` (Zod: `limit` integer 1..100, default 50) in `src/contracts.ts` and use it to validate the querystring of `GET /v1/memory-feedback` in `src/app.ts` (parse via `schema.parse`/`safeParse`, keep response shape identical; return existing error style on invalid query). | Files: src/contracts.ts, src/app.ts, tests/app.test.ts | Verify: `npx vitest run tests/app.test.ts && npm run type-check`
- [x] **T2**: In `src/grant-policy.ts` remove the `/i` flag from `scopePattern` (or its usage in `scopesFromConnectorTemplate`) so scope matching is lowercase-only, consistent with the pattern's intent; run grant-policy tests to confirm no regressions. | Files: src/grant-policy.ts, tests/grant-policy.test.ts | Verify: `npx vitest run tests/grant-policy.test.ts && npm run type-check`
- [x] **T3**: Replace the fragile `import.meta.url.endsWith(...)` entrypoint detection in `src/mcp.ts` and `src/worker.ts` with `process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href` (matching `src/preflight.ts`), adding the needed `node:url`/`node:path` imports. | Files: src/mcp.ts, src/worker.ts | Verify: `npm run type-check && npx vitest run tests/mcp.test.ts tests/worker-leases.test.ts`
- [x] **T4**: Add `tests/openapi-parity.test.ts` (Vitest) that inspects `buildApp()` registered routes and asserts every `/v1` route path appears in `buildOpenApiDocument().paths` (report missing paths in the assertion message). | Files: tests/openapi-parity.test.ts | Verify: `npx vitest run tests/openapi-parity.test.ts && npm run type-check`

## Execution Log

# Progress Log

## Goal
Standardize minor contract/entrypoint helpers and add an OpenAPI route-parity test. Do NOT refactor postgres.ts or change API response shapes. Micro-tasks: 1) In src/contracts.ts add feedbackListQuerySchema with Zod (limit 1..100 default 50) and use it in src/app.ts GET /v1/memory-feedback. 2) In src/grant-policy.ts remove the /i flag from scopesFromConnectorTemplate() so it matches lowercase scopePattern. 3) In src/mcp.ts and src/worker.ts replace import.meta.url.endsWith(...) with import.meta.url === pathToFileURL(resolve(process.argv[1])).href matching src/preflight.ts. 4) Add a Vitest test in tests/openapi-parity.test.ts that inspects buildApp() routes and asserts every /v1 route exists in buildOpenApiDocument().paths. Verify: npm run type-check && npm run build && npm test

Next task: done

## T1 — Add `feedbackListQuerySchema` (Zod: `limit` integer 1..100, default 50) in `src/contracts.ts` and use it to validate the querystring of `GET /v1/memory-feedback` in `src/app.ts` (parse via `schema.parse`/`safeParse`, keep response shape identical; return existing error style on invalid query). [2026-12-19 11:59:20]
- **Verify**: `npx vitest run tests/app.test.ts && npm run type-check` passed (auto-verified by `flow`).

## T2 — In `src/grant-policy.ts` remove the `/i` flag from `scopePattern` (or its usage in `scopesFromConnectorTemplate`) so scope matching is lowercase-only, consistent with the pattern's intent; run grant-policy tests to confirm no regressions. [2026-12-19 12:00:57]
- **Verify**: `npx vitest run tests/grant-policy.test.ts && npm run type-check` passed (auto-verified by `flow`).

## T3 — Replace the fragile `import.meta.url.endsWith(...)` entrypoint detection in `src/mcp.ts` and `src/worker.ts` with `process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href` (matching `src/preflight.ts`), adding the needed `node:url`/`node:path` imports. [2026-12-19 12:03:01]
- **Verify**: `npm run type-check && npx vitest run tests/mcp.test.ts tests/worker-leases.test.ts` passed (auto-verified by `flow`).

## T4 — Add `tests/openapi-parity.test.ts` (Vitest) that inspects `buildApp()` registered routes and asserts every `/v1` route path appears in `buildOpenApiDocument().paths` (report missing paths in the assertion message). [2026-12-19 12:09:41]
- **Verify**: `npx vitest run tests/openapi-parity.test.ts && npm run type-check` passed (auto-verified by `flow`).
