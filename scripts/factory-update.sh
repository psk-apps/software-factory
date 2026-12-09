#!/bin/sh
# Automatisches Update der Factory: holt main und rollt aus, wenn es eine neue Version gibt.
# Läuft alle 2 Minuten über den systemd-Timer factory-update.timer und sofort nach einem Push (Webhook).
# Solange ein Agent arbeitet, wartet das Update (höchstens 3 Stunden, dann trotzdem).
set -eu
DIR="$(cd "$(dirname "$0")/.." && pwd)"
STATE="${FACTORY_UPDATE_STATE:-/var/lib/software-factory/update-waiting-since}"
cd "$DIR"
git fetch -q origin main
if [ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ]; then rm -f "$STATE"; exit 0; fi

busy="$(docker ps -q --filter label=software-factory=1)$(docker ps -q --filter label=sf.improve=1)"
if [ -n "$busy" ] && [ "${1:-}" != "--force" ]; then
  [ -f "$STATE" ] || date +%s > "$STATE"
  since=$(cat "$STATE")
  if [ $(( $(date +%s) - since )) -lt 10800 ]; then
    echo "Neue Version $(git log -1 --format='%h %s' origin/main) wartet, ein Agent arbeitet noch."
    exit 0
  fi
  echo "Agent läuft seit über 3 Stunden, Update trotzdem."
fi
rm -f "$STATE"
echo "Update: $(git log -1 --format='%h' HEAD) → $(git log -1 --format='%h %s' origin/main)"
exec "${FACTORY_ROLLOUT:-/usr/local/bin/factory-rollout}"
