# Database Management & Migrations

Sapiens uses **PostgreSQL 17 + `pgvector`** as its single canonical source of truth, accessed directly through **`pg` (`node-postgres`)** without an ORM or external migration tool (no Prisma, Drizzle, Knex, or Flyway).

## Architecture Overview

| Component | Role |
|---|---|
| [`migrations/*.sql`](../migrations) | Additive, forward-only numbered SQL files (`NNN_name.sql`). |
| [`src/migrations.ts`](../src/migrations.ts) | Defines `REQUIRED_SCHEMA_VERSION` and lists migration files matching `^\d+_[a-z0-9_-]+\.sql$`. |
| [`src/migrate.ts`](../src/migrate.ts) | Transactional migration runner protected by PostgreSQL advisory lock `841927615`. |
| [`src/memory/postgres.ts`](../src/memory/postgres.ts) | `getSchemaStatus()` checks `schema_migrations` against `REQUIRED_SCHEMA_VERSION`. |
| [`src/preflight.ts`](../src/preflight.ts) | CLI readiness check reporting config validity, schema status, and optional inference/embedding endpoints (redacting credentials). |
| [`Dockerfile`](../Dockerfile) | Runs `node dist/migrate.js && node dist/server.js` on container start. |

## How Migrations Work

1. `src/migrate.ts` connects to `DATABASE_URL` and acquires `SELECT pg_advisory_lock(841927615)` so concurrent instances never race.
2. It ensures `schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())` exists.
3. Files in `migrations/` are sorted lexicographically and checked one by one against `schema_migrations`.
4. Each unapplied `.sql` file runs inside its own transaction (`BEGIN` -> SQL -> `INSERT INTO schema_migrations` -> `COMMIT`, or `ROLLBACK` on error).
5. The advisory lock is released in `finally`.

## Schema Gate (`/ready` & Worker)

- `REQUIRED_SCHEMA_VERSION` in [`src/migrations.ts`](../src/migrations.ts) acts as a hard schema gate.
- Until that version is recorded in `schema_migrations`:
  - `GET /ready` reports schema not ready.
  - `sapiens-worker` (`src/worker.ts`) refuses to claim background document/embedding jobs.

## Common Commands

```sh
make db-migrations    # Show REQUIRED_SCHEMA_VERSION and recent migration files
make db-migrate       # Compile TypeScript and apply pending SQL migrations
make db-preflight     # Compile TypeScript and run preflight readiness check
make db-bootstrap     # Run ./deploy/bootstrap-app-database.sh (initial role/DB setup)
make docker-up        # Rebuild & restart containers (auto-runs dist/migrate.js)
```

## Adding a New Migration

1. Create `migrations/024_<short-kebab-name>.sql` with additive, idempotent-friendly SQL (`CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`, `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`).
2. Update `REQUIRED_SCHEMA_VERSION` in [`src/migrations.ts`](../src/migrations.ts) to `'024_<short-kebab-name>.sql'`.
3. Update any schema-version assertions in [`tests/integration/postgres.test.ts`](../tests/integration/postgres.test.ts).
4. Verify with `make check` and `make db-migrate` / `make db-preflight`.

> [!CAUTION]
> Migrations are **forward-only** (no down migrations). Never run `docker compose down -v`, as it destroys the persistent PostgreSQL volume. Use `deploy/backup.sh` before destructive maintenance or schema experiments.
