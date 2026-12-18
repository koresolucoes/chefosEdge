#!/usr/bin/env bash
set -euo pipefail
if [[ $# != 2 ]]; then
  printf 'Uso: %s /caminho/do/core-cloud /caminho/do/portal-gestao\n' "$0" >&2
  exit 1
fi
core=$(cd -- "$1" && pwd)
portal=$(cd -- "$2" && pwd)
edge=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$edge"
container="chefos-edge-candidate-$(node -p 'crypto.randomUUID()')"
export POSTGRES_PASSWORD=$(node -p 'crypto.randomBytes(24).toString("hex")')
docker run --rm -d --name "$container" --tmpfs /var/lib/postgresql/data:rw \
  -p 127.0.0.1::5432 -e POSTGRES_PASSWORD -e POSTGRES_DB=integration postgres:17-alpine >/dev/null
trap 'docker stop -t 2 "$container" >/dev/null' EXIT

for ((attempt=0; attempt<80; attempt++)); do
  if docker exec "$container" pg_isready -h 127.0.0.1 -d integration -U postgres >/dev/null; then break; fi
  sleep 0.5
done
target=$(docker port "$container" 5432/tcp)
[[ "$target" =~ ^127\.0\.0\.1:[0-9]+$ ]]
export TEST_DATABASE_URL="postgresql://postgres:$POSTGRES_PASSWORD@$target/integration"
unset POSTGRES_PASSWORD
node --import tsx tests/candidate/management.mts "$core" "$edge" "$portal"
