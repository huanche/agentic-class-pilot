#!/bin/bash
# Keep the existing editor binary, directory tree and database mounts. Only
# its documented stdin bridge changes. Preserve the old container for rollback.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
rev=$(cat REVISION)
[[ "$rev" =~ ^[0-9a-f]{40}$ ]]
old=agentic-teacher-prod
undo=agentic-teacher-before-${rev:0:10}
candidate=agentic-teacher-pi-${rev:0:10}
exec 8>/run/lock/agentic-teacher-deploy.lock
flock -n 8
restart_forward(){
  systemctl restart agentic-teacher-forward
  curl --retry 8 --retry-all-errors --retry-delay 1 -fsS --max-time 6 http://127.0.0.1:3200/api/health >/dev/null
}
restore(){
  if docker inspect "$undo" >/dev/null 2>&1; then
    if docker inspect "$old" >/dev/null 2>&1; then
      test "$(docker inspect -f '{{index .Config.Labels "org.pilot.bridge"}}' "$old")" = "$rev" || return 1
      docker stop --time 25 "$old" >/dev/null
      docker rename "$old" "$candidate"
    fi
    docker rename "$undo" "$old"
  fi
  docker start "$old" >/dev/null
  restart_forward
}
case "$1" in
--prepare)
  test "$(docker inspect -f '{{.Image}}' "$old")" = sha256:7927a80c28633b58f046380747f14450acdb63098a09faedd69e1bde7946c717
  test "$(docker image inspect -f '{{.Id}}' ccr.ccs.tencentyun.com/agentedu-mainland/agentic-teacher:main-bfc6032)" = "$(docker inspect -f '{{.Image}}' "$old")"
  docker build --pull=false --network=none --label org.pilot.bridge="$rev" -t pilot-editor:"$rev" -f- teacher_agent/scripts <<'DOCKER'
FROM ccr.ccs.tencentyun.com/agentedu-mainland/agentic-teacher:main-bfc6032
COPY pilot-harness.mjs /app/scripts/pilot-harness.mjs
ENV DEEPSEEK_HARNESS_PYTHON=/usr/local/bin/node DEEPSEEK_HARNESS_BRIDGE=/app/scripts/pilot-harness.mjs
RUN node --check /app/scripts/pilot-harness.mjs
DOCKER
  # Docker env files are not shell scripts. Keep the temporary file in tmpfs.
  config=$(mktemp /run/pilot-editor.XXXXXX)
  trap 'unlink "$config"' EXIT
  docker inspect "$old" |python3 -c '
import sys,json
d=json.load(sys.stdin)[0]
h=d["HostConfig"]
assert h["NetworkMode"]=="agentic-migration-internal" and not h["PortBindings"] and not h.get("Binds")
assert d["Config"]["Cmd"]==["node","server.js"]
assert set(h["ExtraHosts"])=={"api.deepseek.com:172.19.0.1","dashscope.aliyuncs.com:172.19.255.254"}
assert sorted((m["Destination"],m["Source"],m["RW"]) for m in d["Mounts"])==[("/app/data","/home/ubuntu/teacher-agent-data",True),("/app/server-providers.yml","/opt/agentic-class-pilot/teacher_agent/server-providers.yml",False)]
for x in d["Config"]["Env"]:
    assert "\n" not in x and "\r" not in x
    if x.split("=",1)[0] not in ["DEEPSEEK_HARNESS_PYTHON","DEEPSEEK_HARNESS_BRIDGE"]:print(x)
' >"$config"
  docker create --name "$candidate" --network=agentic-migration-internal --env-file "$config" \
    --add-host api.deepseek.com:172.19.0.1 --add-host dashscope.aliyuncs.com:172.19.255.254 \
    --mount type=bind,source=/home/ubuntu/teacher-agent-data,target=/app/data \
    --mount type=bind,source=/opt/agentic-class-pilot/teacher_agent/server-providers.yml,target=/app/server-providers.yml,readonly \
    --log-opt max-size=12m --log-opt max-file=3 pilot-editor:"$rev" >/dev/null
  echo 'Editor candidate prepared'
  ;;
--switch)
  test "$(docker inspect -f '{{index .Config.Labels "org.pilot.bridge"}}' "$candidate")" = "$rev"
  test "$(docker inspect -f '{{.Image}}' "$old")" = sha256:7927a80c28633b58f046380747f14450acdb63098a09faedd69e1bde7946c717
  if docker inspect "$undo" >/dev/null 2>&1;then exit 2;fi
  trap 'restore' ERR
  docker stop --time 30 "$old" >/dev/null
  docker rename "$old" "$undo"
  docker rename "$candidate" "$old"
  docker start "$old" >/dev/null
  restart_forward
  trap - ERR
  ;;
--restore) restore;;
*) exit 2;;
esac
