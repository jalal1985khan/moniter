#!/usr/bin/env bash
set -euo pipefail
cd /opt/v32-monitor
export PATH="/usr/local/bin:$PATH"
exec 9>/run/lock/v32-deploy.lock
flock -n 9 || { echo 'Deployment already running'; exit 1; }
systemctl cat v32-backend >/dev/null
for repo in . backend; do
  [[ -d "$repo/.git" && $(git -C "$repo" branch --show-current) == main ]] ||
    { echo "Expected a main checkout in $repo"; exit 1; }
  git -C "$repo" diff --quiet HEAD -- || { echo "Tracked changes in $repo"; exit 1; }
  git -C "$repo" fetch origin main
  git -C "$repo" merge-base --is-ancestor HEAD FETCH_HEAD ||
    { echo "Cannot fast-forward $repo"; exit 1; }
done
root=$(git rev-parse FETCH_HEAD)
api=$(git -C backend rev-parse FETCH_HEAD)
git grep -q 'Probability split' "$root" -- desktop/monitor.html &&
  git -C backend cat-file -e "$api:probability-split.js" ||
  { echo 'Probability split is missing from main. Push both repositories first.'; exit 1; }
echo "Previous revisions $(git rev-parse HEAD) $(git -C backend rev-parse HEAD)"
git merge --ff-only "$root"
git -C backend merge --ff-only "$api"
npm ci --omit=dev
node --check backend/server.js
node -e "require('./backend/rules'); require('./backend/probability-split')"
systemctl restart v32-backend
for attempt in {1..30}; do
  if systemctl is-active --quiet v32-backend &&
     curl -fs --max-time 2 http://127.0.0.1:4331/healthz | node -e 'if(JSON.parse(require("fs").readFileSync(0,"utf8")).ok!==true) process.exit(1)' 2>/dev/null; then
    echo "Healthy. Monitor $root Backend $api"
    exit 0
  fi
  sleep 1
done
journalctl -u v32-backend -n 40 --no-pager
exit 1
