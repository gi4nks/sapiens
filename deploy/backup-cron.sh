#!/bin/sh
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
umask 077
mkdir -p "$ROOT/logs"
exec "$ROOT/deploy/backup.sh" >> "$ROOT/logs/backup.log" 2>&1
