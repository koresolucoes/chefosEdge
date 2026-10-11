#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
if [[ -x .runtime/node/bin/node ]]; then
  exec .runtime/node/bin/node --import tsx src/server.ts "$@"
fi
exec node --import tsx src/server.ts "$@"
