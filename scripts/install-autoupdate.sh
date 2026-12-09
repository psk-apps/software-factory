#!/bin/sh
# Richtet das automatische Update ein (systemd-Timer). Wird von setup.sh und beim Start des Runners aufgerufen.
set -eu
DIR="$(cd "$(dirname "$0")/.." && pwd)"
cat > /etc/systemd/system/factory-update.service <<EOT
[Unit]
Description=Software Factory: neue Version von main übernehmen
After=network-online.target docker.service

[Service]
Type=oneshot
ExecStart=/bin/sh $DIR/scripts/factory-update.sh
Environment=HOME=/root
Environment=PATH=/root/.bun/bin:/root/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
EOT
cat > /etc/systemd/system/factory-update.timer <<'EOT'
[Unit]
Description=Software Factory: alle 2 Minuten nach Updates schauen

[Timer]
OnBootSec=2min
OnUnitInactiveSec=2min

[Install]
WantedBy=timers.target
EOT
systemctl daemon-reload
systemctl enable --now factory-update.timer >/dev/null 2>&1
echo "Automatisches Update eingerichtet (factory-update.timer)."
