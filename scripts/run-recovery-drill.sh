#!/usr/bin/env bash
set -euo pipefail
umask 077
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
NONCE=$(openssl rand -hex 6)
NETWORK=sapiens-recovery-test-$NONCE
DB=$NETWORK-db
API=$NETWORK-api
SOURCE=sapiens_test_$NONCE
TARGET=sapiens_restored_$NONCE
TEMP=$(mktemp -d)
cleanup() {
  for CONTAINER in "$API" "$DB"; do
    LABEL=$(docker inspect --format '{{index .Config.Labels "io.sapiens.test-run"}}' "$CONTAINER" 2>/dev/null || true)
    if [ "$LABEL" = "$NONCE" ]; then docker rm -f "$CONTAINER" >/dev/null; fi
  done
  LABEL=$(docker network inspect --format '{{index .Labels "io.sapiens.test-run"}}' "$NETWORK" 2>/dev/null || true)
  if [ "$LABEL" = "$NONCE" ]; then docker network rm "$NETWORK" >/dev/null; fi
  for HOME_DIR in "$TEMP/owner" "$TEMP/public"; do gpgconf --homedir "$HOME_DIR" --kill all 2>/dev/null || true; done
  python3 - "$TEMP" <<'PY'
import shutil, sys
shutil.rmtree(sys.argv[1])
PY
}
trap cleanup EXIT
trap 'exit 130' INT TERM
mkdir -m 700 "$TEMP/owner" "$TEMP/public" "$TEMP/restored"
docker network create --internal --label "io.sapiens.test-run=$NONCE" "$NETWORK" >/dev/null
docker run -d --name "$DB" --label "io.sapiens.test-run=$NONCE" --network "$NETWORK" --network-alias db --memory 512m --cpus 1 --tmpfs /var/lib/postgresql/data:rw,size=256m -e POSTGRES_USER=sapiens_test -e POSTGRES_DB="$SOURCE" -e POSTGRES_HOST_AUTH_METHOD=trust pgvector/pgvector:pg17-bookworm >/dev/null
for ATTEMPT in {1..40}; do
  if docker exec "$DB" pg_isready -U sapiens_test -d "$SOURCE" >/dev/null 2>&1; then break; fi
  sleep 1
done
ARGS=(-d --name "$API" --label "io.sapiens.test-run=$NONCE" --network "$NETWORK" --memory 512m --read-only --tmpfs /tmp:rw,size=128m,mode=1777 --workdir /app --entrypoint node -e NODE_ENV=test -e "DATABASE_URL=postgres://sapiens_test@db:5432/$SOURCE" -e SAPIENS_BLOB_DIR=/tmp/blobs)
for DIR in dist migrations tests; do ARGS+=(--mount "type=bind,source=$ROOT/$DIR,target=/app/$DIR,readonly"); done
docker run "${ARGS[@]}" "${SAPIENS_TEST_IMAGE:-sapiens-api}" -e 'setInterval(()=>{},1000)' >/dev/null
docker exec "$API" node dist/migrate.js
docker exec "$API" node tests/recovery-seed.mjs
docker exec "$DB" createdb -U sapiens_test "$TARGET"
printf 'Generating synthetic owner key; producer receives public key only.\n'
gpg --homedir "$TEMP/owner" --batch --pinentry-mode loopback --passphrase '' --quick-generate-key 'Sapiens Isolated Drill <drill@example.invalid>' rsa2048 encr 1d >/dev/null 2>&1
FINGERPRINT=$(gpg --homedir "$TEMP/owner" --batch --with-colons --list-keys 2>/dev/null | awk -F: '$1=="fpr" {print $10;exit}')
gpg --homedir "$TEMP/owner" --batch --export "$FINGERPRINT" | gpg --homedir "$TEMP/public" --batch --import >/dev/null 2>&1
[ -z "$(gpg --homedir "$TEMP/public" --batch --with-colons --list-secret-keys 2>/dev/null)" ]
# Model a pre-F16/F26/F27/F28 recovery archive: the backup has neither deletion,
# feed, suppression nor knowledge-pack state, so restore must add all four versions.
docker exec "$DB" psql -Xq -U sapiens_test -d "$SOURCE" -v ON_ERROR_STOP=1 -c "DROP TABLE knowledge_packs; DROP TRIGGER memory_items_scope_change ON memory_items; DROP TRIGGER documents_scope_change ON documents; DROP FUNCTION sapiens_memory_change_trigger(); DROP FUNCTION sapiens_document_change_trigger(); DROP FUNCTION sapiens_append_scope_change(text,text,uuid,text,integer); DROP TABLE scope_change_events; DROP TABLE scope_change_counters; DROP TABLE memory_suppression_rules; DROP TABLE sapiens_suppression_key_state; DROP TABLE deletion_operations; DELETE FROM schema_migrations WHERE name IN ('017_deletion-receipts.sql','018_scoped-change-feed.sql','019_memory-suppression-rules.sql','020_knowledge-packs.sql')"
SAPIENS_BACKUP_GPG_HOME="$TEMP/public" SAPIENS_BACKUP_RECIPIENT="$FINGERPRINT" SAPIENS_DB_CONTAINER="$DB" SAPIENS_BACKUP_API_CONTAINER="$API" SAPIENS_BACKUP_DATABASE="$SOURCE" SAPIENS_BACKUP_DB_USER=sapiens_test SAPIENS_BACKUP_STATUS_DIR="$TEMP/status" bash "$ROOT/deploy/backup.sh" --output "$TEMP/bundle.tar.gpg"
MEMORY_ID=$(docker exec "$DB" psql -XqAt -U sapiens_test -d "$SOURCE" -c "SELECT id FROM memory_items WHERE scope='drill' LIMIT 1")
DOCUMENT_ID=$(docker exec "$DB" psql -XqAt -U sapiens_test -d "$SOURCE" -c "SELECT id FROM documents WHERE scope='drill' LIMIT 1")
DOCUMENT_BLOB_KEY=$(docker exec "$DB" psql -XqAt -U sapiens_test -d "$SOURCE" -c "SELECT blob_key FROM documents WHERE id='$DOCUMENT_ID'")
docker exec -i "$DB" psql -Xq -U sapiens_test -d "$SOURCE" -v ON_ERROR_STOP=1 < "$ROOT/migrations/017_deletion-receipts.sql"
docker exec "$DB" psql -Xq -U sapiens_test -d "$SOURCE" -v ON_ERROR_STOP=1 -c "INSERT INTO schema_migrations(name) VALUES('017_deletion-receipts.sql')"
docker exec -i "$DB" psql -Xq -U sapiens_test -d "$SOURCE" -v ON_ERROR_STOP=1 < "$ROOT/migrations/018_scoped-change-feed.sql"
docker exec "$DB" psql -Xq -U sapiens_test -d "$SOURCE" -v ON_ERROR_STOP=1 -c "INSERT INTO schema_migrations(name) VALUES('018_scoped-change-feed.sql')"
docker exec -i "$DB" psql -Xq -U sapiens_test -d "$SOURCE" -v ON_ERROR_STOP=1 < "$ROOT/migrations/019_memory-suppression-rules.sql"
docker exec "$DB" psql -Xq -U sapiens_test -d "$SOURCE" -v ON_ERROR_STOP=1 -c "INSERT INTO schema_migrations(name) VALUES('019_memory-suppression-rules.sql')"
docker exec -i "$DB" psql -Xq -U sapiens_test -d "$SOURCE" -v ON_ERROR_STOP=1 < "$ROOT/migrations/020_knowledge-packs.sql"
docker exec "$DB" psql -Xq -U sapiens_test -d "$SOURCE" -v ON_ERROR_STOP=1 -c "INSERT INTO schema_migrations(name) VALUES('020_knowledge-packs.sql')"
docker exec "$DB" psql -Xq -U sapiens_test -d "$SOURCE" -v ON_ERROR_STOP=1 -c "BEGIN; UPDATE document_versions SET status='tombstone',tombstoned_at=now() WHERE document_id='$DOCUMENT_ID'; UPDATE document_version_chunks SET text_content=NULL,locator='{}'::jsonb WHERE document_id='$DOCUMENT_ID'; DELETE FROM documents WHERE id='$DOCUMENT_ID'; DELETE FROM memory_items WHERE id='$MEMORY_ID'; INSERT INTO deletion_operations(target_kind,target_id,scope,actor_client,current_store_status,original_status,backup_status,completed_at) VALUES ('document','$DOCUMENT_ID','drill','recovery-drill','complete','removed','retained_until_expiry',now()),('memory','$MEMORY_ID','drill','recovery-drill','complete','not_applicable','retained_until_expiry',now()); COMMIT"
docker exec "$DB" psql -XqAt -U sapiens_test -d "$SOURCE" -c "SELECT json_build_object('format','sapiens-deletion-overlay-v1','exportedAt',now(),'entries',coalesce(json_agg(json_build_object('targetKind',target_kind,'targetId',target_id,'scope',scope,'deletedAt',requested_at) ORDER BY requested_at,id),'[]'::json)) FROM deletion_operations" > "$TEMP/deletion-overlay.json"
python3 "$ROOT/scripts/restore-recovery.py" "$TEMP/bundle.tar.gpg" --gpg-home "$TEMP/owner" --database-container "$DB" --database "$TARGET" --user sapiens_test --confirm-restore "$TARGET" --blob-dir "$TEMP/restored" --report "$TEMP/restore.json" --deletion-overlay "$TEMP/deletion-overlay.json"
[ "$(docker exec "$DB" psql -XqAt -U sapiens_test -d "$TARGET" -c "SELECT count(*) FROM documents WHERE id='$DOCUMENT_ID'")" = 0 ]
[ "$(docker exec "$DB" psql -XqAt -U sapiens_test -d "$TARGET" -c "SELECT count(*) FROM memory_items WHERE id='$MEMORY_ID'")" = 0 ]
[ ! -e "$TEMP/restored/$DOCUMENT_BLOB_KEY" ]
[ "$(find "$TEMP/restored" -type f | wc -l | tr -d ' ')" = 1 ]
[ -z "$(docker exec "$API" find /tmp -maxdepth 1 -name 'sapiens-recovery-*' -print)" ]

# Negative restore cases must leave the empty destination database unchanged.
NEGATIVE=sapiens_negative_$NONCE
docker exec "$DB" createdb -U sapiens_test "$NEGATIVE"
mkdir "$TEMP/negative-blobs" "$TEMP/nonempty-blobs" "$TEMP/empty-retry-blobs"
printf 'preserve me\n' > "$TEMP/nonempty-blobs/sentinel"
restore_rejected() {
  local ARCHIVE=$1 KEYRING=$2 DATABASE=$3 BLOBS=$4 REPORT=$5
  if python3 "$ROOT/scripts/restore-recovery.py" "$ARCHIVE" --gpg-home "$KEYRING" --database-container "$DB" --database "$DATABASE" --user sapiens_test --confirm-restore "$DATABASE" --blob-dir "$BLOBS" --report "$REPORT"; then
    printf 'Invalid recovery unexpectedly succeeded.\n' >&2
    exit 1
  fi
  [ ! -e "$REPORT" ]
}
restore_rejected "$TEMP/bundle.tar.gpg" "$TEMP/public" "$NEGATIVE" "$TEMP/negative-blobs" "$TEMP/wrong-key.json"
cp "$TEMP/bundle.tar.gpg" "$TEMP/tampered.tar.gpg"
printf 'invalid cipher header' | dd of="$TEMP/tampered.tar.gpg" bs=1 conv=notrunc status=none
restore_rejected "$TEMP/tampered.tar.gpg" "$TEMP/owner" "$NEGATIVE" "$TEMP/negative-blobs" "$TEMP/tampered.json"
restore_rejected "$TEMP/bundle.tar.gpg" "$TEMP/owner" "$NEGATIVE" "$TEMP/nonempty-blobs" "$TEMP/nonempty-blobs.json"
restore_rejected "$TEMP/bundle.tar.gpg" "$TEMP/owner" "$TARGET" "$TEMP/empty-retry-blobs" "$TEMP/nonempty-db.json"
[ "$(docker exec "$DB" psql -XqAt -U sapiens_test -d "$NEGATIVE" -c "SELECT count(*) FROM pg_tables WHERE schemaname='public'")" = 0 ]
[ "$(cat "$TEMP/nonempty-blobs/sentinel")" = 'preserve me' ]
[ -z "$(find "$TEMP/negative-blobs" -mindepth 1 -print)" ]
# The actual encrypted bundle also crosses the constrained receiver unchanged.
CHECKSUM=$(shasum -a 256 "$TEMP/bundle.tar.gpg" | awk '{print $1}')
SAPIENS_BACKUP_DEST="$TEMP/received" SSH_ORIGINAL_COMMAND="receive-sapiens-backup sapiens-bundle-2026-11-23T000000Z.tar.gpg $CHECKSUM" bash "$ROOT/deploy/backup-receiver.sh" < "$TEMP/bundle.tar.gpg"
[ "$CHECKSUM" = "$(shasum -a 256 "$TEMP/received/sapiens-bundle-2026-11-23T000000Z.tar.gpg" | awk '{print $1}')" ]

# The fixture shim fails only pg_dump; every other Docker operation is real.
GOOD_STATUS=$(shasum -a 256 "$TEMP/status/backup-last-success.json" | awk '{print $1}')
mkdir "$TEMP/shim"
cp "$ROOT/tests/recovery-docker-failure.sh" "$TEMP/shim/docker"
chmod 700 "$TEMP/shim/docker"
REAL_DOCKER=$(command -v docker)
if PATH="$TEMP/shim:$PATH" SAPIENS_DRILL_REAL_DOCKER="$REAL_DOCKER" SAPIENS_BACKUP_GPG_HOME="$TEMP/public" SAPIENS_BACKUP_RECIPIENT="$FINGERPRINT" SAPIENS_DB_CONTAINER="$DB" SAPIENS_BACKUP_API_CONTAINER="$API" SAPIENS_BACKUP_DATABASE="$SOURCE" SAPIENS_BACKUP_DB_USER=sapiens_test SAPIENS_BACKUP_STATUS_DIR="$TEMP/status" bash "$ROOT/deploy/backup.sh" --output "$TEMP/failed.tar.gpg"; then
  printf 'Failed dump unexpectedly published a bundle.\n' >&2
  exit 1
fi
[ ! -e "$TEMP/failed.tar.gpg" ]
[ "$GOOD_STATUS" = "$(shasum -a 256 "$TEMP/status/backup-last-success.json" | awk '{print $1}')" ]
python3 - "$TEMP/status/backup-last-attempt.json" <<'PYTEST'
import json,sys
value=json.load(open(sys.argv[1]))
assert value['status']=='failed' and value['phase']=='dump'
PYTEST
[ -z "$(docker exec "$API" find /tmp -maxdepth 1 -name 'sapiens-recovery-*' -print)" ]

python3 "$ROOT/scripts/recovery-status.py" --status-dir "$TEMP/status" --restore-report "$TEMP/restore.json" --timer-unit "sapiens-backup@sapiens-drill-$NONCE.timer" > "$TEMP/inspection.json"
python3 - "$TEMP/inspection.json" "$TEMP/restore.json" <<'PYTEST'
import json,sys
status=json.load(open(sys.argv[1]))
assert status['lastAttempt']['status']=='failed'
assert status['lastSuccess']['status']=='created'
assert status['freshness']=='within_24h_target'
assert status['restoreDrill']['status']=='verified'
assert status['productionRpoRtoMeasured'] is False
assert status['schedule'].get('LoadState')=='not-found' or status['schedule'].get('state')=='unavailable'
report=json.load(open(sys.argv[2]))
report['negativeCasesVerified']=['wrong_key','tampered_archive','nonempty_blob_target','nonempty_database','partial_dump_failure']
report['receiverChecksumVerified']=True
report['lastSuccessPreservedAfterFailure']=True
report['keeperStagingCleaned']=True
report['statusInspectionVerified']=True
json.dump(report,open(sys.argv[2],'w'),indent=2)
PYTEST

# An operator-specified evidence path is never overwritten.
if [ -n "${SAPIENS_RECOVERY_DRILL_REPORT:-}" ]; then
  ln "$TEMP/restore.json" "$SAPIENS_RECOVERY_DRILL_REPORT"
fi
printf 'Isolated encrypted database + original recovery drill passed.\n'
