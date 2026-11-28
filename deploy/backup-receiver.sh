#!/bin/bash
set -euo pipefail
umask 077

CONFIG=${SAPIENS_BACKUP_RECEIVER_CONFIG:-"$HOME/.config/sapiens/backup-receiver.env"}
if [ -z "${SAPIENS_BACKUP_DEST:-}" ]; then
  [ -r "$CONFIG" ] || exit 78
  # shellcheck disable=SC1090
  . "$CONFIG"
fi
DEST=${SAPIENS_BACKUP_DEST:?backup receiver destination is not configured}
COMMAND=${SSH_ORIGINAL_COMMAND:-}
read -r ACTION NAME EXPECTED_CHECKSUM EXTRA <<< "$COMMAND"

[[ "$ACTION" == receive-sapiens-backup && -z "${EXTRA:-}" ]] || exit 64
if [[ "$NAME" =~ ^sapiens-(db|weekly)-[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{6}Z\.dump\.gpg$ ]]; then
  FORMAT=legacy
elif [[ "$NAME" =~ ^sapiens-(bundle|weekly-bundle)-[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{6}Z\.tar\.gpg$ ]]; then
  FORMAT=bundle
else exit 64
fi
[[ "$EXPECTED_CHECKSUM" =~ ^[a-f0-9]{64}$ ]] || exit 64

mkdir -p "$DEST"
chmod 700 "$DEST"
TEMP=$(mktemp "$DEST/.incoming.XXXXXXXX")
trap 'rm -f "$TEMP"' EXIT HUP INT TERM
cat > "$TEMP"
ACTUAL_CHECKSUM=$(/usr/bin/shasum -a 256 "$TEMP" | /usr/bin/awk '{print $1}')
[[ "$ACTUAL_CHECKSUM" == "$EXPECTED_CHECKSUM" ]] || exit 65
[[ ! -e "$DEST/$NAME" ]] || exit 66
# Atomic no-replace publication also protects concurrent deliveries of one name.
ln "$TEMP" "$DEST/$NAME" || exit 66
rm -f "$TEMP"
printf '%s  %s\n' "$ACTUAL_CHECKSUM" "$DEST/$NAME" > "$DEST/$NAME.sha256"

# A new-format upload never prunes legacy archives during format migration.
if [ "$FORMAT" = bundle ]; then GROUPS_TO_KEEP=('sapiens-bundle- 14' 'sapiens-weekly-bundle- 8'); SUFFIX=tar.gpg
else GROUPS_TO_KEEP=('sapiens-db- 14' 'sapiens-weekly- 8'); SUFFIX=dump.gpg
fi
for PREFIX_KEEP in "${GROUPS_TO_KEEP[@]}"; do
  PREFIX=${PREFIX_KEEP% *}
  KEEP=${PREFIX_KEEP##* }
  find "$DEST" -maxdepth 1 -type f -name "$PREFIX*.$SUFFIX" -print \
    | sort -r | awk -v keep="$KEEP" 'NR > keep' \
    | while IFS= read -r OLD; do
        rm -f "$OLD" "$OLD.sha256"
      done
done
printf 'stored %s\n' "$NAME"
