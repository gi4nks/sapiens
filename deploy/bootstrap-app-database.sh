#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
DATA_ROOT=$(dirname -- "$ROOT")
SECRETS_DIR="$DATA_ROOT/secrets"
ENV_FILE="$ROOT/.env"

umask 077
APP_PASSWORD=$(openssl rand -hex 32)
SQL_FILE=$(mktemp "$SECRETS_DIR/.role-password.XXXXXX.sql")
URL_FILE=$(mktemp "$SECRETS_DIR/.database-url.XXXXXX")
ENV_TMP=$(mktemp "$ROOT/.env.XXXXXX")
cleanup() {
  rm -f "$SQL_FILE" "$URL_FILE" "$ENV_TMP"
  unset APP_PASSWORD
}
trap cleanup EXIT HUP INT TERM

ROLE_EXISTS=$(docker exec sapiens-db psql -U sapiens_owner -d postgres -Atqc "SELECT 1 FROM pg_roles WHERE rolname = 'sapiens_app'")
if [ "$ROLE_EXISTS" = 1 ]; then
  printf "ALTER ROLE sapiens_app WITH PASSWORD '%s';\n" "$APP_PASSWORD" > "$SQL_FILE"
else
  printf "CREATE ROLE sapiens_app LOGIN PASSWORD '%s';\n" "$APP_PASSWORD" > "$SQL_FILE"
fi
docker exec -i sapiens-db psql -U sapiens_owner -d postgres -v ON_ERROR_STOP=1 < "$SQL_FILE"

DATABASE_EXISTS=$(docker exec sapiens-db psql -U sapiens_owner -d postgres -Atqc "SELECT 1 FROM pg_database WHERE datname = 'sapiens'")
if [ "$DATABASE_EXISTS" != 1 ]; then
  docker exec sapiens-db psql -U sapiens_owner -d postgres -v ON_ERROR_STOP=1 -c 'CREATE DATABASE sapiens OWNER sapiens_app'
else
  docker exec sapiens-db psql -U sapiens_owner -d postgres -v ON_ERROR_STOP=1 -c 'ALTER DATABASE sapiens OWNER TO sapiens_app'
fi
docker exec sapiens-db psql -U sapiens_owner -d sapiens -v ON_ERROR_STOP=1 -c 'CREATE EXTENSION IF NOT EXISTS vector; CREATE EXTENSION IF NOT EXISTS pgcrypto; CREATE EXTENSION IF NOT EXISTS pg_trgm'

printf 'postgres://sapiens_app:%s@db:5432/sapiens\n' "$APP_PASSWORD" > "$URL_FILE"
awk '!/^COMPOSE_PROJECT_NAME=/ && !/^SAPIENS_APP_DB_PASSWORD=/' "$ENV_FILE" > "$ENV_TMP"
printf 'COMPOSE_PROJECT_NAME=sapiens\nSAPIENS_APP_DB_PASSWORD=%s\n' "$APP_PASSWORD" >> "$ENV_TMP"
chmod 600 "$SQL_FILE" "$URL_FILE" "$ENV_TMP"
mv "$URL_FILE" "$SECRETS_DIR/app_database_url"
mv "$ENV_TMP" "$ENV_FILE"
chmod 600 "$SECRETS_DIR/app_database_url" "$ENV_FILE"
printf 'Bootstrapped the isolated Sapiens database and protected app credential.\n'
