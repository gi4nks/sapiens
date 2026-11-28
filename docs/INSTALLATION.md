# Installation Guide

## Prerequisites

- **Node.js**: `>= 22.13.0` (or `>= 24`)
- **PostgreSQL**: `15+` (`17` recommended) with `pgcrypto` and `pgvector` (`vector`) extensions
- **Optional (AI/Embedding)**: an Ollama-compatible endpoint (`INFERENCE_BASE_URL`, `EMBEDDING_BASE_URL`)
- **Optional (Container)**: Docker + Docker Compose

---

## Option A — Local Installation (Development or Dedicated Host)

```sh
git clone https://github.com/gi4nks/sapiens.git
cd sapiens
npm ci
cp .env.example .env
```

Edit `.env` and set at least `DATABASE_URL` (for example `postgres://sapiens:password@127.0.0.1:5432/sapiens`). `INFERENCE_BASE_URL` and `EMBEDDING_BASE_URL` are optional.

```sh
npm run build
npm run migrate
npm run preflight
npm start
```

In a second terminal, if you want to process binary document uploads and indexing:

```sh
npm run worker
```

Verify service health:

```sh
curl -fsS http://127.0.0.1:8787/live
curl -fsS http://127.0.0.1:8787/ready
```

---

## Option B — Docker Compose

`docker-compose.yml` starts `sapiens-db` (PostgreSQL 17 + `pgvector`), `sapiens-api`, and `sapiens-worker` without exposing PostgreSQL on the host.

```sh
# 1. Generate random secrets and .env (mode 600, idempotent)
./deploy/init-secrets.sh

# 2. Validate config and start containers
docker compose config -q
docker compose up -d --build

# 3. Check container status and health probes
docker compose ps
curl -fsS http://127.0.0.1:8787/live
curl -fsS http://127.0.0.1:8787/ready
```

> [!CAUTION]
> Do not run `docker compose down -v`: it would delete the persistent PostgreSQL volume. Always update with `docker compose up -d --build`; SQL migrations are additive, forward-only, and protected by an advisory lock.

For administrative secrets, GPG/SSH encrypted backups, and restore drills, see [deployment.md](deployment.md).

---

## First Client Token

After startup, issue a Bearer token with the minimum required scopes (the plaintext token is shown **once**; only its SHA-256 hash is stored in the database):

```sh
npm run connector:create -- my-agent \
  memory:read:personal,memory:write:personal,memory:approve:personal
```
