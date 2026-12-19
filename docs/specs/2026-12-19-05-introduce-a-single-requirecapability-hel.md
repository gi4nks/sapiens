# Spec: Introduce a single `requireCapability` helper in `src/app.ts` (inside `buildApp`) that returns Fastify `503` with the existing error payloads, and route every optional-method check and non-null assertion for capability-gated repository methods through it:

- **Date**: 2026-12-19 14:00:19 +0000
- **Branch**: flow/centralize-memoryrepository-capa-20261219
- **Status**: Completed (2/2 tasks)

## Goal

Introduce a single `requireCapability` helper in `src/app.ts` (inside `buildApp`) that returns Fastify `503` with the existing error payloads, and route every optional-method check and non-null assertion for capability-gated repository methods through it:

## Non-Negotiable Constraints

- Do not modify anything under `archive/`; do not modify application code or config during planning.
- Surgical `edit` operations only — no full-file rewrites of `src/app.ts`.
- Preserve existing HTTP contract exactly: same status codes and error bodies (`recall_unavailable`, `document_search_unavailable`, `context_unavailable`, `knowledge_pack_unavailable`); never log secrets.
- TypeScript ESM (`.js` import extensions); Zod-validated contracts and OpenAPI docs unchanged.
- PostgreSQL is canonical storage; no schema/migration changes in this task.
- Each micro-task touches at most 1-3 files and fits in one lean session; verification must be fast and targeted (`npx vitest run <file>` + fast type-check), no `npx next lint` (Next.js 16), no full suite/build (left to `flow complete`).

## Tasks

- [x] **T1**: Add `requireCapability` helper in `src/app.ts` and replace all `recent!` assertions (lines 246, 251, 670, 888) and optional-method 503 guards (`recent`, `search`, `searchDocuments`, `getKnowledgePack`) with it, keeping identical status codes/error bodies. | Files: `src/app.ts` | Verify: `npx vitest run tests/recall.test.ts tests/app.test.ts && npx tsc --noEmit`
- [x] **T2**: Add regression test in `tests/recall.test.ts`: build an app with a repository lacking `recent`, POST `/v1/memories/search` with `mode: 'recent'`, assert `503` and `{ error: 'recall_unavailable' }` and that search/recent are never called. | Files: `tests/recall.test.ts` | Verify: `npx vitest run tests/recall.test.ts`

## Execution Log

# Progress Log

## Goal
Centralize MemoryRepository capability guards in src/app.ts: add a requireCapability helper returning 503, replace all optional-method checks and non-null assertions (recent! at lines 246, 251, 670, 888) with it, and add a regression test that mode=recent without a recent-capable repository returns 503

Next task: done

## T1 — Add `requireCapability` helper in `src/app.ts` and replace all `recent!` assertions (lines 246, 251, 670, 888) and optional-method 503 guards (`recent`, `search`, `searchDocuments`, `getKnowledgePack`) with it, keeping identical status codes/error bodies. [2026-12-19 13:59:04]
- **Verify**: `npx vitest run tests/recall.test.ts tests/app.test.ts && npx tsc --noEmit` passed (auto-verified by `flow`).

## T2 — Add regression test in `tests/recall.test.ts`: build an app with a repository lacking `recent`, POST `/v1/memories/search` with `mode: 'recent'`, assert `503` and `{ error: 'recall_unavailable' }` and that search/recent are never called. [2026-12-19 14:00:19]
- **Verify**: `npx vitest run tests/recall.test.ts` passed (auto-verified by `flow`).
