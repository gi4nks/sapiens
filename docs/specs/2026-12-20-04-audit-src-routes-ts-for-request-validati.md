# Spec: Audit `src/routes/*.ts` for request validation, error-handling consistency, and health/readiness diagnostics, then apply the highest-value fixes surgically:

- **Date**: 2026-12-20 08:43:22 +0000
- **Branch**: flow/audit-our-new-modular-fastify-ro-20261220
- **Status**: Completed (4/4 tasks)

## Goal

Audit `src/routes/*.ts` for request validation, error-handling consistency, and health/readiness diagnostics, then apply the highest-value fixes surgically:

## Non-Negotiable Constraints

- TypeScript ESM: explicit `.js` extensions on all relative imports, even in `.ts` files.
- Reuse `RouteContext` from `src/routes/context.ts`; keep `src/app.ts` thin.
- Reuse/extend existing Zod schemas in `src/contracts.ts` rather than inventing new validation shapes; derive versions from `package.json` (not relevant to these routes but must not regress).
- Do not modify `archive/` or touch `docs/` contracts unless behavior/schema decisions change.
- Prefer surgical `edit` operations over file rewrites; respect the scope of each micro-task.
- Never leak secrets or internal Zod issue structures in HTTP error bodies.
- Preserve existing behavior: valid scopes must behave exactly as before; only invalid/oversized/malformed scope params change (400).
- Verification uses targeted Vitest runs plus fast type-check (`npx tsc --noEmit`); full suite/lint is deferred to `flow complete`.
- Do not create or edit `PROGRESS.md` (flow owns it).

## Tasks

- [x] **T1**: Add exported `scopeSchema` to `src/contracts.ts` (`z.string().trim().min(1).max(240)`) and refactor the existing inline scope definitions in that file to reuse it where trivially equivalent (optional, only if it does not change semantics). | Files: `src/contracts.ts` | Verify: `npx tsc --noEmit && npx vitest run tests/app.test.ts`
- [x] **T2**: Validate `:scope` params in all 5 `src/routes/policies.ts` handlers with `scopeSchema`, returning `reply.code(400).send({ error: 'validation_failed' })` on failure before any grant check or repository call. | Files: `src/routes/policies.ts`, `src/contracts.ts` | Verify: `npx tsc --noEmit && npx vitest run tests/app.test.ts`
- [x] **T3**: Standardize policy-route validation error bodies: drop `details: parsed.error.issues` from the `PUT /v1/memory-policies/:scope` 400 response so both policy PUTs return `{ error: 'validation_failed' }`. | Files: `src/routes/policies.ts` | Verify: `npx tsc --noEmit && npx vitest run tests/app.test.ts`
- [x] **T4**: Add targeted Vitest tests: invalid/oversized `:scope` params on `GET/PUT /v1/memory-policies/:scope` (and `/preview`) and `GET/PUT /v1/inference-policies/:scope` return 400 `validation_failed` (no `details` field), and valid scopes keep current behavior; update any existing test asserting on the `details` field of policy validation errors. | Files: `tests/app.test.ts` | Verify: `npx vitest run tests/app.test.ts && npx tsc --noEmit`

## Execution Log

# Progress Log

## Goal
Audit our new modular Fastify route plugins under src/routes/ for request validation, error handling consistency, and health/readiness diagnostics. Pick the highest-value improvement you find (e.g. tightening missing input validation, consistent safe error responses, or enriching /ready diagnostics without leaking secrets), make minimal surgical changes reusing RouteContext from src/routes/context.ts, keep TypeScript ESM .js import extensions and package.json-derived versions, and add targeted Vitest tests.

Next task: done

## T1 — Add exported `scopeSchema` to `src/contracts.ts` (`z.string().trim().min(1).max(240)`) and refactor the existing inline scope definitions in that file to reuse it where trivially equivalent (optional, only if it does not change semantics). [2026-12-20 08:25:12]
- **Verify**: `npx tsc --noEmit && npx vitest run tests/app.test.ts` passed (auto-verified by `flow`).

## T2 — Validate `:scope` params in all 5 `src/routes/policies.ts` handlers with `scopeSchema`, returning `reply.code(400).send({ error: 'validation_failed' })` on failure before any grant check or repository call. [2026-12-20 08:27:44]
- **Verify**: `npx tsc --noEmit && npx vitest run tests/app.test.ts` passed (auto-verified by `flow`).

## T3 — Standardize policy-route validation error bodies: drop `details: parsed.error.issues` from the `PUT /v1/memory-policies/:scope` 400 response so both policy PUTs return `{ error: 'validation_failed' }`. [2026-12-20 08:28:36]
- **Verify**: `npx tsc --noEmit && npx vitest run tests/app.test.ts` passed (auto-verified by `flow`).

## T4 — Add targeted Vitest tests: invalid/oversized `:scope` params on `GET/PUT /v1/memory-policies/:scope` (and `/preview`) and `GET/PUT /v1/inference-policies/:scope` return 400 `validation_failed` (no `details` field), and valid scopes keep current behavior; update any existing test asserting on the `details` field of policy validation errors. [2026-12-20 08:43:22]
- **Verify**: `npx vitest run tests/app.test.ts && npx tsc --noEmit` passed (auto-verified by `flow`).
