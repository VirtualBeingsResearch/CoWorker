#!/usr/bin/env sh
set -eu

# Drop-in compatibility with existing Python CoWorker Docker deployments:
# - Inherit COWORKER_STATE_PATH (/var/lib/coworker) into COWORKER_DATA_DIR
# - Inherit MEMORY__DB_PATH if unset so legacy Chroma volumes mount seamlessly
export COWORKER_STATE_PATH="${COWORKER_STATE_PATH:-/var/lib/coworker}"
export COWORKER_DATA_DIR="${COWORKER_DATA_DIR:-$COWORKER_STATE_PATH}"
export MEMORY__DB_PATH="${MEMORY__DB_PATH:-$COWORKER_DATA_DIR/memory}"
export COWORKER_WORKSPACE_PATH="${COWORKER_WORKSPACE_PATH:-/app}"

mkdir -p "$COWORKER_DATA_DIR" "$MEMORY__DB_PATH" "$COWORKER_WORKSPACE_PATH"

# Surface any Python->TS upgrade differences clearly in startup logs (read-only).
if [ "${COWORKER_SKIP_MIGRATE_CHECK:-0}" != "1" ]; then
  node /opt/coworker-ts/packages/server/dist/cli.js --migrate-check || true
fi

exec "$@"
