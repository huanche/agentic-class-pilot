#!/bin/bash
# Upgrade from the previous Pilot gateway without editing the legacy release.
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
backup="$base/backups/before.$rev"
forward=agentic-teacher-platform-forward
dir=/etc/systemd/system/$forward.service.d
drop=$dir/90-nest.conf
marker=$base/nest-active
disabled=/etc/systemd/system
old_services=(agentic-platform agentic-student)
restore(){
  if [[ -f "$marker" ]];then
    test "$(cat "$marker")" = "$rev" || return 1
    unlink "$marker"
  fi
  systemctl start "${old_services[@]}"
  curl -fsS --retry 10 --retry-connrefused --retry-delay 2 --max-time 5 http://127.0.0.1:8080/api/v1/utils/health-check/ >/dev/null || return 1
  if [[ -e "$drop" ]];then
    cmp "$drop" infra/cloud/90-nest.conf || return 1
    unlink "$drop"
  fi
  systemctl daemon-reload
  systemctl restart "$forward"
  install_gateway "$backup"
  if [[ -s "$base/backups/previous.$rev" ]]; then
    ln -sfn "$(cat "$base/backups/previous.$rev")" "$base/current"
  fi
}
case "${1:-}" in
 --check|--switch) ;;
 --restore)
   cmp "$gateway" "$base/gateway.$rev"
   validate "$backup"
   restore
   check /api/v1/utils/health-check/ 200
   exit 0;;
 *) exit 2;;
esac
test ! -f "$drop"
test ! -f "$marker"
test "$(readlink -f "$base/current")" != "$PWD"
grep -q 'TCP4:127.0.0.1:8080' /etc/systemd/system/$forward.service
python3 - "$gateway" "$base/gateway.$rev" <<'PY'
from pathlib import Path
import sys
old=Path(sys.argv[1]).read_text()
assert old.count('# BEGIN PILOT CLOUD')==old.count('# END PILOT CLOUD')==1
a=old.index('# BEGIN PILOT CLOUD')
b=old.index('# END PILOT CLOUD')+len('# END PILOT CLOUD')
s=old[:a]+Path('infra/cloud/Pilot.Caddyfile').read_text().rstrip()+old[b:]
fallback='  handle {\n    reverse_proxy host.docker.internal:8080\n  }'
assert s.count(fallback)==1 and s.count('reverse_proxy host.docker.internal:8080')==3
s=s.replace(fallback,'  handle {\n    redir * /pilot 302\n  }')
s=s.replace('reverse_proxy host.docker.internal:8080','reverse_proxy 127.0.0.1:3420')
s=s.replace('reverse_proxy host.docker.internal:8000','redir * /pilot 302')
assert 'host.docker.internal:80' not in s and 'handle /api/v1/internal/*' in s
Path(sys.argv[2]).write_text(s)
PY
validate "$base/gateway.$rev"
[[ "$1" = --switch ]] || exit 0
for s in web api platform relay teacher-worker student-worker generation-worker tts-worker video-worker native-gateway postgres redis; do
  test "$(docker inspect -f '{{.State.Health.Status}}' "pilot-cloud-$s-1")" = healthy
done
for path in 3411/api/health 3420/api/v1/utils/health-check; do
  curl -fsS "http://127.0.0.1:$path" | python3 -c "import json,sys;d=json.load(sys.stdin);assert d['ok'] and d['revision']=='$rev' and not d.get('synthetic')"
done
if [[ -e "$backup" ]];then cmp "$backup" "$gateway";else install -m600 "$gateway" "$backup";fi
readlink -f "$base/current" >"$base/backups/previous.$rev"
install -d -m755 "$dir"
for name in "${old_services[@]}";do
  install -d -m755 "$disabled/$name.service.d"
  if [[ -e "$disabled/$name.service.d/90-nest-standby.conf" ]];then cmp infra/cloud/90-nest-standby.conf "$disabled/$name.service.d/90-nest-standby.conf";fi
  install -m644 infra/cloud/90-nest-standby.conf "$disabled/$name.service.d/90-nest-standby.conf"
done
rollback(){
  echo 'Gateway smoke failed, restoring'
  trap - ERR
  restore || echo 'Gateway restore needs attention'
  exit 1
}
trap rollback ERR
install -m644 infra/cloud/90-nest.conf "$drop"
systemctl daemon-reload
systemctl restart "$forward"
install_gateway "$base/gateway.$rev"
smoke(){
  check / 302
  check /teacher 302
  check /student 302
  check /pilot 200
  check /pilot/signup 200
  check /pilot/recover 200
  check /pilot/brand-mark.png 200
  check /pilot/api/health 200
  check /pilot/api/me 401
  check /pilot/api/classroom 404
  check /pilot/api/internal/editor/turn 404
  check /api/v1/internal/teacher/authorize 404
  check /api/v1/internal/user/no/model-config 404
  check /api/v1/users/me 401
  check /api/health 200
  check /api/v1/utils/health-check/ 200
  check '/classroom/testDemo?embedded=course-workspace' 401
  check '/classroom-player/testDemo?embedded=player' 401
  check '/api/classroom?id=testDemo' 401
  check '/courses' 302
  check '/app?course_id=sample' 302
}
smoke
docker exec agentic-teacher-prod node -e 'fetch(process.env.PLATFORM_AUTH_URL+"/api/v1/utils/health-check").then(r=>r.json()).then(d=>{if(d.service!=="nest-platform")process.exit(1)})'
printf '%s\n' "$rev" >"$marker"
systemctl stop "${old_services[@]}"
smoke
ln -sfn "$PWD" "$base/current"
trap - ERR
echo "Active revision $rev"
