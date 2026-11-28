#!/usr/bin/env bash
set -euo pipefail
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
IMAGE=${SAPIENS_TEST_IMAGE:-sapiens-api}
NONCE=$(openssl rand -hex 6)
NETWORK="sapiens-test-$NONCE"
DB_CONTAINER="$NETWORK-db"
RUNNER="$NETWORK-runner"
DATABASE="sapiens_test_$NONCE"

# All resources are ephemeral and uniquely labeled; no production volume/network
# or host port is used. Cleanup touches only resources created by this invocation.
cleanup() {
  for CONTAINER in "$RUNNER" "$DB_CONTAINER"; do
    LABEL=$(docker inspect --format '{{index .Config.Labels "io.sapiens.test-run"}}' "$CONTAINER" 2>/dev/null || true)
    if [ "$LABEL" = "$NONCE" ]; then docker rm -f "$CONTAINER" >/dev/null; fi
  done
  LABEL=$(docker network inspect --format '{{index .Labels "io.sapiens.test-run"}}' "$NETWORK" 2>/dev/null || true)
  if [ "$LABEL" = "$NONCE" ]; then docker network rm "$NETWORK" >/dev/null; fi
}
trap cleanup EXIT INT TERM

docker image inspect "$IMAGE" pgvector/pgvector:pg17-bookworm >/dev/null
docker network create --internal --label "io.sapiens.test-run=$NONCE" "$NETWORK" >/dev/null
docker run -d --name "$DB_CONTAINER" --label "io.sapiens.test-run=$NONCE" \
  --network "$NETWORK" --network-alias db --memory 512m --cpus 1 \
  --tmpfs /var/lib/postgresql/data:rw,size=256m \
  -e POSTGRES_USER=sapiens_test -e "POSTGRES_DB=$DATABASE" \
  -e POSTGRES_HOST_AUTH_METHOD=trust pgvector/pgvector:pg17-bookworm >/dev/null
READY=false
for ATTEMPT in {1..40}; do
  if docker exec "$DB_CONTAINER" pg_isready -U sapiens_test -d "$DATABASE" >/dev/null 2>&1; then READY=true; break; fi
  sleep 1
done
if [ "$READY" != true ]; then printf 'Isolated PostgreSQL did not become ready.\n' >&2; exit 1; fi

ARGS=(--rm --name "$RUNNER" --label "io.sapiens.test-run=$NONCE" --network "$NETWORK"
  --memory 768m --cpus 1 --read-only --tmpfs /tmp:rw,size=128m,mode=1777
  --tmpfs /app/node_modules/.vite-temp:rw,size=16m,mode=1777
  --workdir /app --entrypoint node
  -e NODE_ENV=test -e "SAPIENS_TEST_DATABASE_URL=postgres://sapiens_test@db:5432/$DATABASE")
for DIR in src dist tests migrations scripts; do
  ARGS+=(--mount "type=bind,source=$ROOT/$DIR,target=/app/$DIR,readonly")
done
for FILE in package.json tsconfig.json; do
  ARGS+=(--mount "type=bind,source=$ROOT/$FILE,target=/app/$FILE,readonly")
done
if [ -n "${SAPIENS_TEST_CONSUMER_CLIENT:-}" ]; then
  [ -f "$SAPIENS_TEST_CONSUMER_CLIENT" ] || { printf 'Consumer client source is missing.\n' >&2; exit 1; }
  ARGS+=(--mount "type=bind,source=$SAPIENS_TEST_CONSUMER_CLIENT,target=/app/consumer/sapiens-client.ts,readonly"
    -e SAPIENS_TEST_CONSUMER_CLIENT=/app/consumer/sapiens-client.ts)
fi
printf 'Running isolated PostgreSQL 17/pgvector acceptance against %s (no host ports or persistent volumes).\n' "$IMAGE"
if [ "${SAPIENS_TEST_SEARCH_BENCHMARK:-}" = "1" ]; then
  printf 'Running synthetic SQL/vector-search scaling benchmark in the same ephemeral database.\n'
  docker run "${ARGS[@]}" "$IMAGE" scripts/benchmark-search.mjs
fi
docker run "${ARGS[@]}" "$IMAGE" node_modules/vitest/vitest.mjs run --config tests/integration/vitest.config.ts
