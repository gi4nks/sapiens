#!/usr/bin/env bash
set -euo pipefail
umask 077
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
ENV_FILE="$ROOT/.env"
config_value() { if [ -r "$ENV_FILE" ]; then awk -F= -v key="$1" '$1 == key { sub(/^[^=]*=/, ""); print; exit }' "$ENV_FILE"; fi; }
OUTPUT=''
if [ "$#" -gt 0 ]; then
  [ "$#" = 2 ] && [ "$1" = --output ] || { printf 'usage: backup.sh [--output <new-bundle.tar.gpg>]\n' >&2; exit 64; }
  OUTPUT=$2
  [ ! -e "$OUTPUT" ] || { printf 'Refusing to overwrite archive.\n' >&2; exit 66; }
fi
KEYRING=${SAPIENS_BACKUP_GPG_HOME:-$(config_value SAPIENS_BACKUP_GPG_HOME)}
RECIPIENT=${SAPIENS_BACKUP_RECIPIENT:-$(config_value SAPIENS_BACKUP_RECIPIENT)}
DB_CONTAINER=${SAPIENS_DB_CONTAINER:-$(config_value SAPIENS_DB_CONTAINER)}
API_CONTAINER=${SAPIENS_BACKUP_API_CONTAINER:-sapiens-api}
DATABASE=${SAPIENS_BACKUP_DATABASE:-sapiens}
DB_USER=${SAPIENS_BACKUP_DB_USER:-sapiens_owner}
STATUS_DIR=${SAPIENS_BACKUP_STATUS_DIR:-$ROOT/logs}
for VALUE in "$KEYRING" "$RECIPIENT" "$DB_CONTAINER"; do [ -n "$VALUE" ] || { printf 'Incomplete backup configuration.\n' >&2; exit 78; }; done
[ -d "$KEYRING" ] || exit 78
if [ -z "$OUTPUT" ]; then
  SSH_KEY=${SAPIENS_BACKUP_IDENTITY_FILE:-$(config_value SAPIENS_BACKUP_IDENTITY_FILE)}
  KNOWN_HOSTS=${SAPIENS_BACKUP_KNOWN_HOSTS_FILE:-$(config_value SAPIENS_BACKUP_KNOWN_HOSTS_FILE)}
  REMOTE=${SAPIENS_BACKUP_TARGET:-$(config_value SAPIENS_BACKUP_TARGET)}
  HOST_ALIAS=${SAPIENS_BACKUP_HOST_KEY_ALIAS:-$(config_value SAPIENS_BACKUP_HOST_KEY_ALIAS)}
  for VALUE in "$SSH_KEY" "$KNOWN_HOSTS" "$REMOTE" "$HOST_ALIAS"; do [ -n "$VALUE" ] || exit 78; done
  [ -f "$SSH_KEY" ] && [ -f "$KNOWN_HOSTS" ] || exit 78
fi
TEMP=$(mktemp -d)
START=$SECONDS
PHASE=snapshot
KEEPER=''
mkdir -p "$STATUS_DIR"
write_status() {
  local STATE=$1 FILE=$2 HASH=${3:-} PART
  PART=$(mktemp "$STATUS_DIR/.backup-status.XXXXXXXX")
  printf '{"status":"%s","phase":"%s","completedAt":"%s","durationSeconds":%s,"sha256":"%s","format":"sapiens-recovery-bundle-v1"}\n' "$STATE" "$PHASE" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$((SECONDS-START))" "$HASH" > "$PART"
  mv "$PART" "$STATUS_DIR/$FILE"
}
cleanup() {
  local RESULT=$?
  trap - EXIT HUP INT TERM
  exec 3>&- || true
  if [ -n "$KEEPER" ]; then
    if kill -0 "$KEEPER" 2>/dev/null; then
      for ATTEMPT in {1..100}; do kill -0 "$KEEPER" 2>/dev/null || break; sleep 0.1; done
      if kill -0 "$KEEPER" 2>/dev/null; then kill -TERM "$KEEPER" 2>/dev/null || true; fi
    fi
    wait "$KEEPER" 2>/dev/null || true
  fi
  if [ "$RESULT" != 0 ]; then write_status failed backup-last-attempt.json; printf 'Backup failed in phase %s.\n' "$PHASE" >&2; fi
  rm -f "$TEMP/control" "$TEMP/ready" "$TEMP/keeper-error" "$TEMP/db.dump.gpg" "$TEMP/bundle.tar.gpg"
  rmdir "$TEMP"
  exit "$RESULT"
}
trap cleanup EXIT
trap 'exit 130' HUP INT TERM
mkfifo "$TEMP/control"
docker exec -i "$API_CONTAINER" node dist/recovery-snapshot.js < "$TEMP/control" > "$TEMP/ready" 2> "$TEMP/keeper-error" &
KEEPER=$!
exec 3> "$TEMP/control"
for ATTEMPT in {1..600}; do
  [ -s "$TEMP/ready" ] && break
  kill -0 "$KEEPER" 2>/dev/null || { printf 'Snapshot keeper failed.\n' >&2; exit 1; }
  sleep 0.1
done
IFS=$'\t' read -r SNAPSHOT STAGE < "$TEMP/ready"
[[ "$SNAPSHOT" =~ ^[0-9A-Fa-f]+-[0-9A-Fa-f]+-[0-9]+$ ]] || exit 65
[[ "$STAGE" =~ ^/tmp/sapiens-recovery-[A-Za-z0-9]+$ ]] || exit 65
PHASE=dump
docker exec "$DB_CONTAINER" pg_dump --username="$DB_USER" --dbname="$DATABASE" --format=custom --snapshot="$SNAPSHOT" | gpg --homedir "$KEYRING" --batch --no-tty --trust-model always --recipient "$RECIPIENT" --encrypt > "$TEMP/db.dump.gpg"
printf 'dump-complete\n' >&3
for ATTEMPT in {1..300}; do
  [ "$(sed -n '2p' "$TEMP/ready")" = dump-released ] && break
  kill -0 "$KEEPER" 2>/dev/null || exit 1
  sleep 0.1
done
[ "$(sed -n '2p' "$TEMP/ready")" = dump-released ] || exit 1
PHASE=archive
docker exec -i "$API_CONTAINER" sh -c 'umask 077; cat > "$1/db.dump.gpg"' _ "$STAGE" < "$TEMP/db.dump.gpg"
docker exec "$API_CONTAINER" node dist/recovery-seal.js "$STAGE"
docker exec "$API_CONTAINER" tar -C "$STAGE" -cf - bundle.json manifest.json originals db.dump.gpg | gpg --homedir "$KEYRING" --batch --no-tty --trust-model always --recipient "$RECIPIENT" --encrypt > "$TEMP/bundle.tar.gpg"
printf 'archive-complete\n' >&3
exec 3>&-
wait "$KEEPER"
KEEPER=''
CHECKSUM=$(shasum -a 256 "$TEMP/bundle.tar.gpg" | awk '{print $1}')
PHASE=publication
if [ -n "$OUTPUT" ]; then
  PART=$(mktemp "$(dirname -- "$OUTPUT")/.sapiens-backup.XXXXXXXX")
  if ! cp "$TEMP/bundle.tar.gpg" "$PART" || ! ln "$PART" "$OUTPUT"; then rm -f "$PART"; exit 1; fi
  rm -f "$PART"
  STATE=created
else
  PHASE=transfer
  STAMP=$(date -u +%Y-%m-%dT%H%M%SZ)
  send_backup() {
    ssh -i "$SSH_KEY" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$KNOWN_HOSTS" -o HostKeyAlias="$HOST_ALIAS" "$REMOTE" "receive-sapiens-backup $1 $CHECKSUM" < "$TEMP/bundle.tar.gpg"
  }
  send_backup "sapiens-bundle-$STAMP.tar.gpg"
  if [ "$(date -u +%u)" = 7 ]; then send_backup "sapiens-weekly-bundle-$STAMP.tar.gpg"; fi
  STATE=transferred
fi
PHASE=complete
write_status "$STATE" backup-last-success.json "$CHECKSUM"
write_status "$STATE" backup-last-attempt.json "$CHECKSUM"
printf 'Recovery bundle %s; SHA-256 %s.\n' "$STATE" "$CHECKSUM"
