#!/usr/bin/env bash
set -euo pipefail
if [ "${1:-}" = exec ] && [ "${3:-}" = pg_dump ]; then
  printf 'synthetic partial failed dump\n'
  exit 23
fi
exec "${SAPIENS_DRILL_REAL_DOCKER:?}" "$@"
