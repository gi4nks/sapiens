# Sapiens — Agent Guidelines

Sapiens is a self-hosted personal memory service. Read `README.md`, `docs/specs/SPEC-INDEX.md`, the relevant specification, and related ADRs first. The contents of `docs/` are the design contract: update them whenever a decision changes behavior or schema.

## Constraints

- PostgreSQL on the Sapiens host is the canonical source of truth. The inference host is a compute backend, never the datastore.
- Do not integrate Supermemory or Mem0.
- Keep the three memory horizons (short, medium, long) and the document corpus with its sources distinct.
- Do not persist full transcripts by default. Store only items selected by policy.
- Every memory must preserve provenance, temporal validity, and audit operations.
- LLM proposals never execute SQL: schema, ownership, permissions, and conflicts are verified deterministically.
- Never expose data across clients or scopes without an explicit grant. Never log secrets.
- Preserve existing data and files. No deployment, deletion, or bulk import without an explicit request.
- TypeScript ESM; contracts validated with Zod and documented in OpenAPI. PostgreSQL migrations are additive and versioned.

## Delivery

Define observable criteria before non-trivial changes; run the targeted verifications required by the change. Do not claim live deployment or integration unless tested against the target host/client.

## Fast release-mount deploy (Platone)

Since 2026-12-11 this app runs on the shared `platone-node-runtime:22` image (Debian/glibc, `/srv/data/projects/_runtime/Dockerfile`) with the compiled code mounted from `release/`: no image rebuild per release.

- **Dev source:** `/srv/data/Projects/github/gi4nks/sapiens` (build here)
- **Deploy dir:** `/srv/data/projects/sapiens/source` (container: sapiens-api + sapiens-worker)
- **Layout:** docker-compose.yml, ./release:/app (dist + migrations + node_modules)
- **Deploy:** `/srv/data/projects/sapiens/deploy-fast.sh` (`--no-build` to reuse an existing build, `--install` to reinstall dependencies). Swaps `release.next` to `release` atomically, keeps `release.prev` for rollback, restarts the container and waits for the healthcheck.
- **Rollback:** `mv release release.bad && mv release.prev release && docker restart <container>`
- **Rules:** never mount the dev source into a live container; keep data separate from `release/`; use the Debian runtime (native modules are built on the Ubuntu host). See skill `platone-fast-deploy`.
