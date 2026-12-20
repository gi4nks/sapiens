# Spec: Derive `SAPIENS_CLIENT_VERSION` in `src/client.ts` from `package.json` at runtime (same pattern as `serverVersion` in `src/mcp.ts`, which uses `readFileSync(new URL('../package.json', import.meta.url))`) so the client version can never drift from the package version, and add a test asserting `SAPIENS_CLIENT_VERSION === package.json` version.

- **Date**: 2026-12-20 06:46:56 +0000
- **Branch**: flow/remove-version-drift-risk-derive-20261220
- **Status**: Completed (1/1 tasks)

## Goal

Derive `SAPIENS_CLIENT_VERSION` in `src/client.ts` from `package.json` at runtime (same pattern as `serverVersion` in `src/mcp.ts`, which uses `readFileSync(new URL('../package.json', import.meta.url))`) so the client version can never drift from the package version, and add a test asserting `SAPIENS_CLIENT_VERSION === package.json` version.

## Non-Negotiable Constraints

- PostgreSQL on the Sapiens host is canonical; inference host is compute-only (not relevant here, but no data-layer changes allowed).
- TypeScript ESM: use `.js` extensions in relative imports; read `package.json` via `node:url`/`node:fs` (node built-ins) — no new dependencies.
- Use surgical `edit` operations on `src/client.ts` and `tests/client.test.ts`; do not rewrite full files.
- Do not modify `archive/`, migrations, or any application configuration.
- Keep the change minimal: only version derivation + one test; do not refactor surrounding code.
- No live deployment claims; targeted verification only.

## Tasks

- [x] **T1**: Replace the hardcoded `SAPIENS_CLIENT_VERSION = '1.1.0'` in `src/client.ts` with a value parsed from `package.json` (mirroring `src/mcp.ts`'s `serverVersion` pattern: `readFileSync(new URL('../package.json', import.meta.url), 'utf8')`), and add a test in `tests/client.test.ts` asserting `SAPIENS_CLIENT_VERSION` equals the version read from `package.json`. | Files: `src/client.ts`, `tests/client.test.ts` | Verify: `npx vitest run tests/client.test.ts && npm run type-check`

## Execution Log

# Progress Log

## Goal
Remove version drift risk: derive SAPIENS_CLIENT_VERSION in src/client.ts from package.json (same pattern as src/mcp.ts serverVersion) and add a test asserting client version equals package.json version

Next task: done

## T1 — Replace the hardcoded `SAPIENS_CLIENT_VERSION = '1.1.0'` in `src/client.ts` with a value parsed from `package.json` (mirroring `src/mcp.ts`'s `serverVersion` pattern: `readFileSync(new URL('../package.json', import.meta.url), 'utf8')`), and add a test in `tests/client.test.ts` asserting `SAPIENS_CLIENT_VERSION` equals the version read from `package.json`. [2026-12-20 06:46:56]
- **Verify**: `npx vitest run tests/client.test.ts && npm run type-check` passed (auto-verified by `flow`).
