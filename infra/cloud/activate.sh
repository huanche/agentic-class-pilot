#!/bin/bash
# Switch only the public entry routes on this installation. No DB or worker changes.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
base=/srv/pilot-cloud
gateway=/etc/agentic-class-pilot/Caddyfile.preview
service=agentic-caddy-preview
rev=$(cat REVISION)
[[ $rev =~ ^[a-f0-9]{40}$ ]]
exec 9>"$base/routes.lock"
flock -n 9
check() {
  local code
  code=$(curl --noproxy '*' -sS --retry 3 --retry-connrefused --max-time 10 --resolve agenticclasspilot.com:443:10.1.0.4 "https://agenticclasspilot.com$1" -o /dev/null -w '%{http_code}') || return 1
  [[ "$code" = "$2" ]] || { echo "$1 failed ($code)"; return 1; }
  echo "$1 $code"
}
validate() {
  docker run --rm --network=none -v "$1:/etc/caddy/Caddyfile:ro" -v /etc/agentic-class-pilot/tls:/tls:ro --env-file /etc/agentic-class-pilot/caddy-preview.env --add-host host.docker.internal:127.0.0.1 caddy:2.10-alpine caddy validate --config /etc/caddy/Caddyfile
}
install_gateway() {
  install -o root -g root -m 644 "$1" "$gateway.next" && mv -f "$gateway.next" "$gateway" && systemctl restart "$service"
}
case "${1:-}" in
  --restore)
    cmp "$gateway" "$base/gateway.$rev" || { echo 'Gateway changed, refusing stale restore'; exit 1; }
    validate "$base/backups/before.$rev"
    install_gateway "$base/backups/before.$rev"
    check / 200
    exit 0
    ;;
  --check|--switch) ;;
  *) echo 'Provide --check, --switch or --restore'; exit 2;;
esac
curl --noproxy '*' -fsS --max-time 10 http://127.0.0.1:3411/api/health | python3 -c "import json,sys; d=json.load(sys.stdin); assert d['revision']=='$rev' and d['ok'] and not d['synthetic']"
curl --noproxy '*' -fsS --max-time 10 http://127.0.0.1:3410/pilot | grep -F '/pilot/_next/' >/dev/null
check /api/health 200
check /api/v1/utils/health-check/ 200
test "$(docker inspect -f '{{.State.Health.Status}}' pilot-cloud-redis-1)" = healthy
for s in web api relay teacher-worker student-worker generation-worker tts-worker video-worker native-gateway postgres; do
  test "$(docker inspect -f '{{.State.Health.Status}}' "pilot-cloud-$s-1")" = healthy
done
python3 - "$gateway" "$base/gateway.$rev" <<'PY'
from pathlib import Path
import sys
old=Path(sys.argv[1]).read_text()
assert old.count('  handle /teacher {')==1 and 'BEGIN PILOT CLOUD' not in old
snippet=Path('infra/cloud/Pilot.Caddyfile').read_text()
Path(sys.argv[2]).write_text(old.replace('  handle /teacher {',snippet+'\n  handle /teacher {'))
PY
validate "$base/gateway.$rev"
[[ "$1" = --switch ]] || exit 0
backup="$base/backups/before.$rev"
if [[ -f "$backup" ]]; then cmp "$backup" "$gateway"; else install -m 600 "$gateway" "$backup"; fi
rollback(){
  echo 'Rolling back gateway'
  install_gateway "$backup" || echo 'Gateway restore needs operator attention'
  exit 1
}
trap rollback ERR
install_gateway "$base/gateway.$rev"
check / 302
check /teacher 302
check /student 302
check /pilot 200
check /pilot/api/health 200
check /pilot/api/me 401
check /pilot/api/classroom 404
check /api/health 200
check /api/v1/utils/health-check/ 200
trap - ERR
ln -sfn "$PWD" "$base/current"
echo "$rev active"
