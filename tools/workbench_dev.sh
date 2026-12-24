#!/usr/bin/env bash
# Run the workbench on the pit host, outside compose, against the pit stack's
# NATS and TimescaleDB as published on localhost. Reads deploy/.env for the
# vehicle id, stream name and the read-only database role.
#
#   (cd web && npm install && npm run build)   # once, and after front-end changes
#   tools/workbench_dev.sh                     # then open http://localhost:8091
set -euo pipefail
cd "$(dirname "$0")/.."
env_file="${OPENLAPS_ENV_FILE:-deploy/.env}"
get() { grep -E "^$1=" "$env_file" | tail -1 | cut -d= -f2- | sed -e 's/^"//; s/"$//' -e "s/^'//; s/'$//"; }
export OPENLAPS_VEHICLE_ID="$(get OPENLAPS_VEHICLE_ID)"
export OPENLAPS_LIVE_STREAM="$(get OPENLAPS_LIVE_STREAM)"
export OPENLAPS_NATS_URL="${OPENLAPS_NATS_URL:-nats://127.0.0.1:4222}"
export TIMESCALE_HOST=127.0.0.1
export TIMESCALE_PORT="$(get TIMESCALE_PORT)"
export TIMESCALE_DB="$(get TIMESCALE_DB)"
export TIMESCALE_USER="$(get GRAFANA_DB_USER)"
export TIMESCALE_PASSWORD="$(get GRAFANA_DB_PASSWORD)"
export OPENLAPS_WORKBENCH_CONFIG="${OPENLAPS_WORKBENCH_CONFIG:-deploy/pit-config/workbench.yaml}"
exec uv run openlaps-workbench "$@"
