# Spec: Make the IP-based rate limiter (`ipLimiter.take(\`ip:${request.ip}\`)` in `src/app.ts`) resolve `request.ip` from `X-Forwarded-For` when running behind a reverse proxy, via a new `SAPIENS_TRUST_PROXY` config flag (default **off**) wired into Fastify's `trustProxy` option in `buildApp`. Document the flag in `.env.example` and `docker-compose.yml`, and add a unit test proving `request.ip` honors `X-Forwarded-For` when enabled (and ignores it when disabled).

- **Date**: 2026-12-20 06:39:53 +0000
- **Branch**: flow/fix-proxy-aware-ip-rate-limiting-20261220
- **Status**: Completed (3/3 tasks)

## Goal

Make the IP-based rate limiter (`ipLimiter.take(\`ip:${request.ip}\`)` in `src/app.ts`) resolve `request.ip` from `X-Forwarded-For` when running behind a reverse proxy, via a new `SAPIENS_TRUST_PROXY` config flag (default **off**) wired into Fastify's `trustProxy` option in `buildApp`. Document the flag in `.env.example` and `docker-compose.yml`, and add a unit test proving `request.ip` honors `X-Forwarded-For` when enabled (and ignores it when disabled).

## Non-Negotiable Constraints

- TypeScript ESM; contracts validated with Zod (add `SAPIENS_TRUST_PROXY` to `src/config.ts` schema, boolean-like parse, default off/false).
- Default must be off: without the flag set, `X-Forwarded-For` must be ignored (no IP spoofing of the rate-limit bucket).
- Do not integrate Supermemory/Mem0; do not change the three memory horizons or corpus semantics; do not log secrets.
- Preserve existing data and files; no deployment or bulk operations.
- Prefer surgical `edit` operations; do not rewrite `src/app.ts` or `src/config.ts` wholesale.
- Only additive, behavior-preserving changes: existing rate-limit behavior (429 responses, error bodies, `rate_limited_ip` telemetry) stays unchanged.
- Docs in `docs/` are the design contract: keep changes minimal and scoped to this behavior only if a doc mention is needed (none required unless behavior/schema docs list env vars).
- Fast, targeted verification commands only; leave full suite/build/lint to `flow complete`.

## Tasks

- [x] **T1**: Add `SAPIENS_TRUST_PROXY` (boolean, default off/false) to the Zod config schema in `src/config.ts` and pass it from `src/server.ts` into `buildApp` as a new `trustProxy?: boolean` option; in `src/app.ts` add `trustProxy` to `AppOptions` and set Fastify's `trustProxy` option (default `false`) in the `Fastify({...})` constructor. | Files: src/config.ts, src/server.ts, src/app.ts | Verify: `npx tsc --noEmit`
- [x] **T2**: Add a unit test in `tests/app.test.ts` that builds the app with `trustProxy: true` and asserts the IP rate limiter keys on the `X-Forwarded-For` client IP (e.g. two requests from distinct forwarded IPs are not rate-limited together / a low `ipRateLimitMax` triggers 429 per-forwarded-IP only), plus a companion assertion that with `trustProxy` off, `X-Forwarded-For` is ignored (same socket IP bucket). | Files: tests/app.test.ts | Verify: `npx vitest run tests/app.test.ts`
- [x] **T3**: Document the new flag: add `SAPIENS_TRUST_PROXY=false` entry (with a short comment: enable only behind a trusted reverse proxy so `X-Forwarded-For` is honored) to `.env.example`, and pass `SAPIENS_TRUST_PROXY: ${SAPIENS_TRUST_PROXY:-false}` in the environment block of `docker-compose.yml` (api/worker services alongside the other rate-limit vars). | Files: .env.example, docker-compose.yml | Verify: `grep -n SAPIENS_TRUST_PROXY .env.example docker-compose.yml`

## Execution Log

# Progress Log

## Goal
Fix proxy-aware IP rate limiting: add configurable SAPIENS_TRUST_PROXY (Fastify trustProxy) used by buildApp in src/app.ts, default off; add unit test that request.ip resolution honors X-Forwarded-For when enabled; update .env.example and docker-compose.yml docs

Next task: done

## T1 — Add `SAPIENS_TRUST_PROXY` (boolean, default off/false) to the Zod config schema in `src/config.ts` and pass it from `src/server.ts` into `buildApp` as a new `trustProxy?: boolean` option; in `src/app.ts` add `trustProxy` to `AppOptions` and set Fastify's `trustProxy` option (default `false`) in the `Fastify({...})` constructor. [2026-12-20 06:29:55]
- **Verify**: `npx tsc --noEmit` passed (auto-verified by `flow`).

## T2 — Add a unit test in `tests/app.test.ts` that builds the app with `trustProxy: true` and asserts the IP rate limiter keys on the `X-Forwarded-For` client IP (e.g. two requests from distinct forwarded IPs are not rate-limited together / a low `ipRateLimitMax` triggers 429 per-forwarded-IP only), plus a companion assertion that with `trustProxy` off, `X-Forwarded-For` is ignored (same socket IP bucket). [2026-12-20 06:38:26]
- **Verify**: `npx vitest run tests/app.test.ts` passed (auto-verified by `flow`).

## T3 — Document the new flag: add `SAPIENS_TRUST_PROXY=false` entry (with a short comment: enable only behind a trusted reverse proxy so `X-Forwarded-For` is honored) to `.env.example`, and pass `SAPIENS_TRUST_PROXY: ${SAPIENS_TRUST_PROXY:-false}` in the environment block of `docker-compose.yml` (api/worker services alongside the other rate-limit vars). [2026-12-20 06:39:53]
- **Verify**: `grep -n SAPIENS_TRUST_PROXY .env.example docker-compose.yml` passed (auto-verified by `flow`).
