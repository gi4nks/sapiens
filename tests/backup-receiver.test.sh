#!/bin/bash
set -euo pipefail

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
TEMP=$(mktemp -d)
trap 'find "$TEMP" -type f -delete; find "$TEMP" -depth -type d -empty -delete' EXIT
DEST="$TEMP/remote"
INPUT="$TEMP/archive.gpg"
printf 'synthetic encrypted backup bytes\n' > "$INPUT"
CHECKSUM=$(shasum -a 256 "$INPUT" | awk '{print $1}')

receive() {
  local name=$1 checksum=${2:-$CHECKSUM}
  SAPIENS_BACKUP_DEST="$DEST" \
    SSH_ORIGINAL_COMMAND="receive-sapiens-backup $name $checksum" \
    bash "$ROOT/deploy/backup-receiver.sh" < "$INPUT"
}

for day in $(seq -w 1 16); do
  receive "sapiens-db-2026-11-${day}T000000Z.dump.gpg" >/dev/null
done
[[ $(find "$DEST" -maxdepth 1 -name 'sapiens-db-*.dump.gpg' | wc -l | tr -d ' ') == 14 ]]
[[ -f "$DEST/sapiens-db-2026-11-16T000000Z.dump.gpg.sha256" ]]
[[ ! -e "$DEST/sapiens-db-2026-11-01T000000Z.dump.gpg" ]]

for week in $(seq -w 1 10); do
  receive "sapiens-weekly-2026-11-${week}T000000Z.dump.gpg" >/dev/null
done
[[ $(find "$DEST" -maxdepth 1 -name 'sapiens-weekly-*.dump.gpg' | wc -l | tr -d ' ') == 8 ]]

if receive 'sapiens-db-../../outside.dump.gpg' >/dev/null 2>&1; then
  echo 'receiver accepted an invalid filename' >&2
  exit 1
fi
if receive 'sapiens-db-2026-11-19T123456Z.dump.gpg' '0000000000000000000000000000000000000000000000000000000000000000' >/dev/null 2>&1; then
  echo 'receiver accepted a mismatched checksum' >&2
  exit 1
fi

for day in $(seq -w 1 16); do
  receive "sapiens-bundle-2026-11-${day}T000000Z.tar.gpg" >/dev/null
done
for week in $(seq -w 1 10); do
  receive "sapiens-weekly-bundle-2026-11-${week}T000000Z.tar.gpg" >/dev/null
done
[[ $(find "$DEST" -maxdepth 1 -name 'sapiens-bundle-*.tar.gpg' | wc -l | tr -d ' ') == 14 ]]
[[ $(find "$DEST" -maxdepth 1 -name 'sapiens-weekly-bundle-*.tar.gpg' | wc -l | tr -d ' ') == 8 ]]
[[ $(find "$DEST" -maxdepth 1 -name 'sapiens-db-*.dump.gpg' | wc -l | tr -d ' ') == 14 ]]
[[ $(find "$DEST" -maxdepth 1 -name 'sapiens-weekly-*.dump.gpg' | wc -l | tr -d ' ') == 8 ]]
if receive 'sapiens-bundle-2026-11-16T000000Z.tar.gpg' >/dev/null 2>&1; then
  echo 'receiver overwrote an existing bundle' >&2
  exit 1
fi
[[ $(shasum -a 256 "$DEST/sapiens-bundle-2026-11-16T000000Z.tar.gpg" | awk '{print $1}') == "$CHECKSUM" ]]

echo 'backup receiver tests passed (legacy and bundle retention, migration preservation, checksum, no overwrite, filename validation)'
