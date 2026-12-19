# Spec: The MCP `initialize` response reports `serverInfo.version` sourced from `package.json` instead of the hardcoded `'1.1.0'` in `src/mcp.ts`, with a parity test asserting the reported version matches `package.json`.

- **Date**: 2026-12-19 14:41:07 +0000
- **Branch**: flow/derive-the-mcp-serverinfo-versio-20261219
- **Status**: Completed (1/1 tasks)

## Goal

The MCP `initialize` response reports `serverInfo.version` sourced from `package.json` instead of the hardcoded `'1.1.0'` in `src/mcp.ts`, with a parity test asserting the reported version matches `package.json`.

## Non-Negotiable Constraints

- Read `sapiens/AGENTS.md` guidelines: TypeScript ESM (`.js` import extensions), Zod/OpenAPI contracts unchanged, no schema changes.
- Do NOT modify `archive/`; no deployment or bulk operations.
- Use surgical `edit` operations only; never rewrite whole files unnecessarily.
- Keep the change minimal: single constant/derived export in `src/mcp.ts`, no API/contract changes.
- Respect scope: only the version derivation and its parity test; leave lint/full-suite/build to `flow complete`.

## Tasks

- [x] **T1**: Derive `serverInfo.version` in `src/mcp.ts` from `package.json` (read package version at module load, e.g. via `node:fs` + import of `../package.json` with `createRequire`/`readFileSync`, exported or used inline for the `initialize` response replacing hardcoded `'1.1.0'`); add a parity test in `tests/mcp.test.ts` asserting the `initialize` response `serverInfo.version` equals `package.json`'s `version`. Files: `src/mcp.ts`, `tests/mcp.test.ts`. Verify: `npx vitest run tests/mcp.test.ts && npm run type-check`

## Execution Log

# Progress Log

## Goal
Derive the MCP serverInfo version in src/mcp.ts from package.json instead of the hardcoded '1.1.0', and add a parity test asserting the reported version matches package.json

## Session handoff (latest — refreshed at session switch)

### Actual disk state (verified via `git status` / `git diff --stat`)
- Modified (uncommitted): `src/mcp.ts` (+8/-1), `tests/mcp.test.ts` (+12/-1)
- Untracked: `PLAN.md`, `PROGRESS.md`
- Nothing else changed; no stray files.

### Saved/modified on disk (uncommitted)
- `src/mcp.ts`: reads `package.json` at module load via `readFileSync(new URL('../package.json', import.meta.url))`, exports `serverVersion`, and uses it in the `initialize` response instead of hardcoded `'1.1.0'`.
- `tests/mcp.test.ts`: new test `reports serverInfo.version derived from package.json` asserting the `initialize` response `serverInfo.version` and exported `serverVersion` both equal `package.json`'s `version`.
- `PLAN.md`, `PROGRESS.md` (untracked): planning/progress notes.

### Verification status
- `npx vitest run tests/mcp.test.ts` → 6/6 tests passed (previous session).
- `npm run type-check` → clean (tsc --noEmit, no errors) (previous session).
- Re-verification not re-run at session switch (no code changes made in this session).

### Remaining to finish the task
- T1 code + tests are complete and verified; nothing left to implement.
- Remaining steps:
  1. Commit the changes (`src/mcp.ts`, `tests/mcp.test.ts`, plus `PLAN.md`/`PROGRESS.md` if desired).
  2. Mark T1 done in `PLAN.md`.
  3. Run `flow complete` for lint/full-suite/build per plan constraints.

### Errors / open questions
- None encountered. No errors in tests or type-check. No open questions.

Next task: commit T1 changes, then `flow complete` (implementation itself is done).
