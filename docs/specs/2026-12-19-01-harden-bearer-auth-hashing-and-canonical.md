# Spec: Harden bearer auth hashing and canonical fact budget consistency in Sapiens:

- **Date**: 2026-12-19 11:09:28 +0000
- **Branch**: flow/harden-bearer-auth-hashing-and-c-20261219
- **Status**: Completed (4/4 tasks)

## Goal

Harden bearer auth hashing and canonical fact budget consistency in Sapiens:

## Non-Negotiable Constraints

- Do NOT modify migrations (`migrations/*`) or OpenAPI schemas (`src/openapi.ts`, contracts unless strictly required).
- TypeScript ESM with `.js` import extensions; Zod-validated contracts; surgical `edit` operations only, no full-file rewrites.
- PostgreSQL is the canonical datastore; no schema changes — hashing moves from SQL `digest()` to Node `crypto` with identical SHA-256 hex output.
- Keep memory horizons, document corpus, and provenance invariants intact; no transcript persistence changes.
- Each micro-task touches at most 1–3 files and includes a fast targeted verification command.
- Full suite, build, and lint are left to `flow complete`.

## Tasks

- [x] **T1**: Refactor `authenticate()` in `src/memory/postgres.ts`: hash incoming token with `createHash('sha256').update(token).digest('hex')` from `node:crypto` and query `token_hash = $1`; split into a `SELECT` (with `revoked_at`/`expires_at` checks) and a conditional `UPDATE connector_grants SET last_used_at=now()` only when `last_used_at IS NULL OR last_used_at < now() - interval '5 minutes'`; return `{ client, scopes }` | Files: `src/memory/postgres.ts` | Verify: `npm run type-check`
- [x] **T2**: In `tests/postgres.test.ts` add assertions for `authenticate()`: mocked pool records the query/params — token is passed as SHA-256 hex (not raw token), revoked/expired grants return `null`, and `last_used_at` is updated only when NULL or >5 minutes old (not on a recent hit) | Files: `tests/postgres.test.ts` | Verify: `npm test -- tests/postgres.test.ts && npm run type-check`
- [x] **T3**: In `src/app.ts` POST `/v1/context`, collect which canonical facts were pushed into `contextText` (e.g. `includedCanonicalFacts` array in the budget loop) and return that subset in the JSON `canonicalFacts` field so it matches `contextText`; keep the field conditional on `options.repository.listCanonicalFacts` | Files: `src/app.ts` | Verify: `npm run type-check`
- [x] **T4**: In `tests/app.test.ts` add an `includeCanonical: true` case (fake repo with `listCanonicalFacts`) asserting that the response `canonicalFacts` contains only facts present in `contextText` when the budget truncates, and all of them when the budget is sufficient | Files: `tests/app.test.ts` | Verify: `npm test -- tests/app.test.ts && npm run type-check`

## Execution Log

# Progress Log

## Goal
Harden bearer auth hashing and canonical fact budget consistency. Do NOT modify migrations or OpenAPI schemas. Micro-tasks: 1) In src/memory/postgres.ts authenticate(), hash the incoming bearer token in Node.js with createHash('sha256') (hex/Buffer matching token_hash) before querying connector_grants, and only update last_used_at when NULL or older than 5 minutes to eliminate write amplification on every request. 2) In src/app.ts POST /v1/context, track which canonicalFacts fit within tokenBudget and return only the included canonicalFacts in the JSON response (matching contextText). 3) Update/add targeted assertions in tests/app.test.ts and tests/postgres.test.ts. Verify: npm run type-check && npm run build && npm test

Next task: done

## T1 — Refactor `authenticate()` in `src/memory/postgres.ts`: hash incoming token with `createHash('sha256').update(token).digest('hex')` from `node:crypto` and query `token_hash = $1`; split into a `SELECT` (with `revoked_at`/`expires_at` checks) and a conditional `UPDATE connector_grants SET last_used_at=now()` only when `last_used_at IS NULL OR last_used_at < now() - interval '5 minutes'`; return `{ client, scopes }` [2026-12-19 10:58:54]
- **Verify**: `npm run type-check` passed (auto-verified by `flow`).

## T2 — In `tests/postgres.test.ts` add assertions for `authenticate()`: mocked pool records the query/params — token is passed as SHA-256 hex (not raw token), revoked/expired grants return `null`, and `last_used_at` is updated only when NULL or >5 minutes old (not on a recent hit) [2026-12-19 11:02:15]
- **Verify**: `npm test -- tests/postgres.test.ts && npm run type-check` passed (auto-verified by `flow`).

## T3 — In `src/app.ts` POST `/v1/context`, collect which canonical facts were pushed into `contextText` (e.g. `includedCanonicalFacts` array in the budget loop) and return that subset in the JSON `canonicalFacts` field so it matches `contextText`; keep the field conditional on `options.repository.listCanonicalFacts` [2026-12-19 11:04:14]
- **Verify**: `npm run type-check` passed (auto-verified by `flow`).

## T4 — In `tests/app.test.ts` add an `includeCanonical: true` case (fake repo with `listCanonicalFacts`) asserting that the response `canonicalFacts` contains only facts present in `contextText` when the budget truncates, and all of them when the budget is sufficient [2026-12-19 11:09:28]
- **Verify**: `npm test -- tests/app.test.ts && npm run type-check` passed (auto-verified by `flow`).
