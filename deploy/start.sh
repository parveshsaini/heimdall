#!/usr/bin/env bash
# Runs the version this file belongs to, and waits until it is healthy. CI runs it too.
set -euo pipefail
cd "$(dirname "$0")"

COMMIT=$(git rev-parse HEAD)
export COMMIT
compose() { docker compose --env-file /etc/tomato.env "$@"; }

compose up --detach --wait --wait-timeout 180 --remove-orphans --quiet-pull
# Caddy keeps running through a release, so it needs to be told to read its settings again.
compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile
