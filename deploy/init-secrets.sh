#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
DATA_ROOT=$(dirname -- "$ROOT")
SECRETS_DIR="$DATA_ROOT/secrets"
ENV_FILE="$ROOT/.env"

for path in "$ENV_FILE" "$SECRETS_DIR/db_owner_password" "$SECRETS_DIR/app_database_url"; do
  if [ -e "$path" ]; then
    printf 'Refusing to overwrite existing configuration: %s\n' "$path" >&2
    exit 1
  fi
done

PUBLISH_HOST=${SAPIENS_PUBLISH_HOST:-}
if [ -z "$PUBLISH_HOST" ] && command -v tailscale >/dev/null 2>&1; then
  PUBLISH_HOST=$(tailscale ip -4 2>/dev/null || true)
fi
PUBLISH_HOST=${PUBLISH_HOST:-127.0.0.1}

INFERENCE_PORT=${INFERENCE_PORT:-11434}
INFERENCE_MODEL=${INFERENCE_MODEL:-qwen3.5:9b-mlx}
SAPIENS_DB_CONTAINER=${SAPIENS_DB_CONTAINER:-sapiens-db}

if [ -z "${INFERENCE_BASE_URL:-}" ]; then
  INFERENCE_HOST=${INFERENCE_HOST:?Set INFERENCE_BASE_URL or INFERENCE_HOST to the configured inference host name.}
  INFERENCE_IP=$(getent hosts "$INFERENCE_HOST" | awk 'NR == 1 { print $1 }')
  if [ -z "$INFERENCE_IP" ]; then
    printf 'Could not resolve the configured inference host: %s\n' "$INFERENCE_HOST" >&2
    exit 1
  fi
  INFERENCE_BASE_URL="http://$INFERENCE_IP:$INFERENCE_PORT"
fi

umask 077
mkdir -m 700 -p "$SECRETS_DIR"
docker volume create source_sapiens-postgres >/dev/null
openssl rand -hex 32 > "$SECRETS_DIR/db_owner_password"
APP_PASSWORD=$(openssl rand -hex 32)
printf 'postgres://sapiens_app:%s@db:5432/sapiens\n' "$APP_PASSWORD" > "$SECRETS_DIR/app_database_url"
chmod 600 "$SECRETS_DIR"/*

cat > "$ENV_FILE" <<EOF
COMPOSE_PROJECT_NAME=sapiens
SAPIENS_SECRETS_DIR=$SECRETS_DIR
SAPIENS_APP_DB_PASSWORD=$APP_PASSWORD
SAPIENS_PUBLISH_HOST=$PUBLISH_HOST
SAPIENS_PORT=8787
INFERENCE_BASE_URL=$INFERENCE_BASE_URL
INFERENCE_MODEL=$INFERENCE_MODEL
SAPIENS_DB_CONTAINER=$SAPIENS_DB_CONTAINER
SAPIENS_BACKUP_GPG_HOME=$SECRETS_DIR/backup-keyring
SAPIENS_BACKUP_IDENTITY_FILE=$SECRETS_DIR/backup_ssh_key
SAPIENS_BACKUP_KNOWN_HOSTS_FILE=$SECRETS_DIR/backup_known_hosts
SAPIENS_BACKUP_RECIPIENT=
SAPIENS_BACKUP_TARGET=
SAPIENS_BACKUP_HOST_KEY_ALIAS=
EOF
unset APP_PASSWORD
chmod 600 "$ENV_FILE"
printf 'Created protected Sapiens runtime configuration in %s\n' "$DATA_ROOT"
