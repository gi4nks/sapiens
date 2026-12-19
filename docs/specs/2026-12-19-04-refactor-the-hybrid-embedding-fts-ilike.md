# Spec: Refactor the hybrid (embedding + FTS + ILIKE) SQL in `PostgresMemoryRepository.search` (`src/memory/postgres.ts` ~983–1020) so the repeated similarity expression (embedding validity checks + `1.0-(m.embedding <=> $4::vector) >= $7`) is computed exactly once in a precomputed CTE column instead of being duplicated in the `WHERE` and `ORDER BY` clauses. Additionally, escape ILIKE wildcard characters (`%`, `_`, and the escape char itself) in the user query term used for the `m.content ILIKE ...` substring match so user input cannot alter match semantics. Both the non-embedding and embedding query branches must keep identical behavior/results; all unit tests and PostgreSQL integration tests must remain green.

- **Date**: 2026-12-19 13:22:21 +0000
- **Branch**: flow/refactor-postgresmemoryrepositor-20261219
- **Status**: Completed (3/3 tasks)

## Goal

Refactor the hybrid (embedding + FTS + ILIKE) SQL in `PostgresMemoryRepository.search` (`src/memory/postgres.ts` ~983–1020) so the repeated similarity expression (embedding validity checks + `1.0-(m.embedding <=> $4::vector) >= $7`) is computed exactly once in a precomputed CTE column instead of being duplicated in the `WHERE` and `ORDER BY` clauses. Additionally, escape ILIKE wildcard characters (`%`, `_`, and the escape char itself) in the user query term used for the `m.content ILIKE ...` substring match so user input cannot alter match semantics. Both the non-embedding and embedding query branches must keep identical behavior/results; all unit tests and PostgreSQL integration tests must remain green.

## Non-Negotiable Constraints

- PostgreSQL is the canonical datastore; no schema changes required or allowed for this refactor (migration-free, additive-only repo rules).
- Behavior must be preserved: same result sets and ranking as the current query (including the 0.4/0.25/0.6 hybrid scoring weights and `GREATEST(0.0, 1.0 - (m.embedding <=> $4::vector))`).
- Parameter binding order matters: unit test `tests/postgres.test.ts` asserts exact query params (`['preferisce', 5, ['personal'], '[0.1,0.2,0.3]', 'prof-1', null, 0.7]`) and that SQL contains `m.embedding <=> $4::vector` and `m.embedding_profile_id = $5`; keep placeholders compatible or update that assertion deliberately in the same task.
- TypeScript ESM only; typed file edits must pass `tsc --noEmit`.
- Do not modify `archive/`, application config, or unrelated code. Prefer surgical `edit` operations over rewriting `src/memory/postgres.ts`.
- Never log secrets; preserve provenance/temporal-validity invariants (untouched by this change).
- ILIKE escaping must not change the semantic intent: escaped term matches literal user characters; tsquery/websearch path is untouched.
- PostgreSQL integration tests run via `bash scripts/run-postgres-integration.sh` (Docker, pgvector); unit tests via `vitest run`.
- Do NOT edit `PROGRESS.md`; `flow` owns it. Leave lint/full-suite/build to `flow complete`.

## Tasks

- [x] **T1**: Extract the shared ILIKE term handling into a small helper that escapes `\`, `%`, `_` and pass an explicit `ESCAPE '\'` clause in both `search` branches; add unit coverage that wildcards in the query term are escaped (spy-assert escaped param and `ESCAPE` clause). | Files: `src/memory/postgres.ts`, `tests/postgres.test.ts` | Verify: `npx vitest run tests/postgres.test.ts && npm run type-check`
- [x] **T2**: Refactor the embedding (hybrid) branch of `search` into a single CTE: precompute the validity-guarded similarity expression once (e.g. `WITH scored AS (... 1.0-(m.embedding <=> $4::vector) AS sim ...)`), then filter on it in `WHERE` and rank on it in `ORDER BY` without duplicating the guard; keep the `m.embedding <=> $4::vector` / `$5` fragments and param order compatible with the unit-test assertions (update `tests/postgres.test.ts` assertions only if placeholders legitimately change). | Files: `src/memory/postgres.ts`, `tests/postgres.test.ts` | Verify: `npx vitest run tests/postgres.test.ts && npm run type-check`
- [x] **T3**: Re-run the full unit suite plus the isolated PostgreSQL 17/pgvector integration suite to confirm green (ranking/paraphrase/suppression search tests in `tests/integration/postgres.test.ts` exercise the refactored SQL end-to-end; fix regressions in `src/memory/postgres.ts` only if any appear). | Files: `src/memory/postgres.ts` | Verify: `npm test && bash scripts/run-postgres-integration.sh`

## Execution Log

# Progress Log

## Goal
Refactor PostgresMemoryRepository.search (src/memory/postgres.ts:983-1020) hybrid query into a single CTE with a precomputed similarity expression, escape ILIKE wildcard characters (%, _) in the user query term, and keep all unit + postgres integration tests green

Next task: done

## T1 — Extract the shared ILIKE term handling into a small helper that escapes `\`, `%`, `_` and pass an explicit `ESCAPE '\'` clause in both `search` branches; add unit coverage that wildcards in the query term are escaped (spy-assert escaped param and `ESCAPE` clause). [2026-12-19 12:40:58]
- **Verify**: `npx vitest run tests/postgres.test.ts && npm run type-check` passed (auto-verified by `flow`).

## T2 — Refactor the embedding (hybrid) branch of `search` into a single CTE: precompute the validity-guarded similarity expression once (e.g. `WITH scored AS (... 1.0-(m.embedding <=> $4::vector) AS sim ...)`), then filter on it in `WHERE` and rank on it in `ORDER BY` without duplicating the guard; keep the `m.embedding <=> $4::vector` / `$5` fragments and param order compatible with the unit-test assertions (update `tests/postgres.test.ts` assertions only if placeholders legitimately change). [2026-12-19 12:47:12]
- **Verify**: `npx vitest run tests/postgres.test.ts && npm run type-check` passed (auto-verified by `flow`).

## T3 — Re-run the full unit suite plus the isolated PostgreSQL 17/pgvector integration suite to confirm green (ranking/paraphrase/suppression search tests in `tests/integration/postgres.test.ts` exercise the refactored SQL end-to-end; fix regressions in `src/memory/postgres.ts` only if any appear). [2026-12-19 13:22:21]
- **Verify**: `npm test && bash scripts/run-postgres-integration.sh` passed (auto-verified by `flow`).
