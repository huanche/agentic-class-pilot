#!/usr/bin/env bash
# Deploy the new student service through the existing agentic-student unit.
# The tiny apps/server.py and apps/start.py entry points keep old unit commands
# working while backend/main.py owns the actual classroom implementation.
set -euo pipefail

TARGET_SHA="${1:?usage: server-deploy-student.sh <commit-sha> <frontend-tarball>}"
TARBALL="${2:?usage: server-deploy-student.sh <commit-sha> <frontend-tarball>}"
REPO=/opt/agentic-class-pilot
SERVICE=agentic-student
STUDENT="$REPO/student_agent"
PI_RUNTIME="$STUDENT/pi_runtime"
VENV="$STUDENT/.venv"
HEALTH_URL=http://127.0.0.1:8000/api/session/health
FRONTEND_DIR="$STUDENT/frontend/out"
command -v node >/dev/null 2>&1 || { echo "FATAL: Node.js is required"; exit 1; }
node -e 'process.exit(Number(process.versions.node.split(".")[0]) < 22 ? 1 : 0)' ||
  { echo "FATAL: Node.js 22 or newer is required"; exit 1; }
command -v npm >/dev/null 2>&1 || { echo "FATAL: npm is required"; exit 1; }

BACKUP_POLICY=/usr/local/lib/agentic-class-pilot/server-backup-policy.py
test -f "$BACKUP_POLICY" || { echo "FATAL: backup policy not installed"; exit 1; }
sudo -n python3 "$BACKUP_POLICY" apply
exec 9>/tmp/agentic-class-pilot-deploy.lock
flock -w 600 9 || { echo "FATAL: another deployment holds the repo"; exit 1; }

wait_healthy() {
  local i code
  for i in $(seq 1 20); do
    code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$HEALTH_URL" || true)
    if [ "$code" = "200" ]; then return 0; fi
    sleep 3
  done
  return 1
}

cd "$REPO"
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "FATAL: server repo has uncommitted tracked changes — deploy aborted"
  exit 1
fi
OLD_SHA=$(git rev-parse HEAD)
test -s "$TARBALL" || { echo "FATAL: frontend tarball missing: $TARBALL"; exit 1; }
UPDATED=false
KEEP_STAGE=false
STAGE=$(mktemp -d "$STUDENT/.deploy-stage.XXXXXX")
BACKUP="$FRONTEND_DIR.bak-$(date +%Y%m%d%H%M%S)-${STAGE##*.}"
cleanup() {
  if [ "$KEEP_STAGE" = true ]; then
    echo "WARNING: rollback artifacts retained at $STAGE"
  else
    rm -rf -- "$STAGE"
  fi
}
trap cleanup EXIT

restore_artifact() {
  local destination=$1 replacement=$2 backup=$3
  if [ ! -e "$replacement" ]; then rm -rf -- "$destination" || return 1; fi
  if [ -e "$backup" ]; then mv -- "$backup" "$destination"; fi
}

rollback() {
  trap - ERR
  if [ "$UPDATED" = true ]; then
    KEEP_STAGE=true
    git reset --hard "$OLD_SHA" || return 1
    if [ -d "$STAGE/ready" ]; then
      restore_artifact "$FRONTEND_DIR" "$STAGE/frontend" "$BACKUP" || return 1
      restore_artifact "$PI_RUNTIME/dist" "$STAGE/pi/dist" "$STAGE/previous-dist" || return 1
      restore_artifact "$PI_RUNTIME/node_modules" "$STAGE/pi/node_modules" "$STAGE/previous-node_modules" || return 1
    fi
    KEEP_STAGE=false
    if [ -f "$STUDENT/backend/requirements.txt" ]; then
      "$VENV/bin/python" -m pip install -r "$STUDENT/backend/requirements.txt" || true
    fi
    sudo -n systemctl restart "$SERVICE" || true
    wait_healthy || echo "WARNING: rollback health check also failed"
  fi
}
trap 'rollback' ERR
git fetch origin
git merge --ff-only "$TARGET_SHA"
UPDATED=true

mkdir "$STAGE/pi" "$STAGE/frontend"
cp -r "$PI_RUNTIME"/{package.json,package-lock.json,tsconfig.json,src} "$STAGE/pi/"
(cd "$STAGE/pi" && npm ci && npm run build)
test -s "$STAGE/pi/dist/server.js"
tar xzf "$TARBALL" -C "$STAGE/frontend"
test -s "$STAGE/frontend/index.html"

if [ ! -x "$VENV/bin/python" ]; then python3 -m venv "$VENV"; fi
"$VENV/bin/python" -m pip install -r "$STUDENT/backend/requirements.txt"
mkdir "$STAGE/ready"
if [ -d "$PI_RUNTIME/dist" ]; then mv "$PI_RUNTIME/dist" "$STAGE/previous-dist"; fi
if [ -d "$PI_RUNTIME/node_modules" ]; then mv "$PI_RUNTIME/node_modules" "$STAGE/previous-node_modules"; fi
if [ -d "$FRONTEND_DIR" ]; then mv "$FRONTEND_DIR" "$BACKUP"; fi
mv "$STAGE/pi/node_modules" "$PI_RUNTIME/node_modules"
mv "$STAGE/pi/dist" "$PI_RUNTIME/dist"
mv "$STAGE/frontend" "$FRONTEND_DIR"

if ! sudo -n systemctl restart "$SERVICE" || ! wait_healthy; then
  echo "DEPLOY FAILED — restoring $OLD_SHA"
  rollback
  exit 1
fi

trap - ERR
echo "DEPLOY OK: $TARGET_SHA"
ls -1dt "$FRONTEND_DIR".bak-* 2>/dev/null | tail -n +3 | xargs -r rm -rf
