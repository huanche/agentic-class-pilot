#!/bin/bash
# Run in an immutable release directory containing the commit ID in REVISION.
set -eu
cd "$(dirname "$0")/../.."
export PILOT_REVISION="$(cat REVISION)"
[[ "$PILOT_REVISION" =~ ^[a-f0-9]{7,40}$ ]]
exec docker compose --project-name "${PILOT_PROJECT:-pilot-cloud}" --env-file /srv/pilot-cloud/production.env -f compose.yaml -f compose.cloud.yaml "$@"
