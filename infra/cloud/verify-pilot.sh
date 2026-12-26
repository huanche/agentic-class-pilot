#!/bin/bash
# Synthetic identity and classroom fixtures, no connection to production networks or data.
set -euo pipefail
cd "$(dirname "$0")/../.."
rev=$(cat REVISION)
[[ "$rev" =~ ^[a-f0-9]{7,40}$ ]]
export POSTGRES_PASSWORD=$(openssl rand -hex 28)
export PILOT_TEST_DB="postgresql://postgres:${POSTGRES_PASSWORD}@127.0.0.1:5432/pilot_test"
export PILOT_TEST_REDIS="redis://:${POSTGRES_PASSWORD}@127.0.0.1:35483"
db=$(docker run --pull=never --rm -d --network=none --memory=640m --tmpfs /var/lib/postgresql/data:rw,size=250m -e POSTGRES_PASSWORD -e POSTGRES_DB=pilot_test postgres:16)
cache=
cleanup(){
  if [[ -n "$cache" ]];then docker stop -t 3 "$cache" >/dev/null;fi
  docker stop -t 4 "$db" >/dev/null
}
trap cleanup EXIT
cache=$(docker run --pull=never --rm -d --network="container:$db" --memory=150m -e POSTGRES_PASSWORD redis:7.4-alpine sh -c 'exec redis-server --bind 127.0.0.1 --port 35483 --requirepass "$POSTGRES_PASSWORD" --maxmemory-policy noeviction')
for _ in {1..30};do
 if docker exec "$db" pg_isready -h 127.0.0.1 -U postgres -d pilot_test >/dev/null;then break;fi
 sleep 1
done
web=$(docker run --pull=never --rm -d --network="container:$db" --memory=650m pilot-web:"$rev" node node_modules/next/dist/bin/next start apps/web -H 127.0.0.1 -p 35484)
trap 'docker stop -t 3 "$web" >/dev/null;cleanup' EXIT
timeout 190 docker run --pull=never --rm --init --network="container:$db" --memory=1900m --cpus=2 \
  -e PILOT_TEST_DB -e PILOT_TEST_REDIS -e PILOT_TEST_WEB=1 pilot-runtime:"$rev" node --import tsx tests/nest/platform.ts
