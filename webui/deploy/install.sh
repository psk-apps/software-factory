#!/usr/bin/env bash
# Einrichtung auf der VM (als root). Danach läuft Software Factory WebUI.
#   cd software-factory && git pull && sudo bash webui/deploy/install.sh
# Tokens: entweder vorher exportieren (CLAUDE_CODE_OAUTH_TOKEN, GH_TOKEN) oder das Skript fragt danach.
set -euo pipefail
cd "$(dirname "$0")/.."
[ "$(id -u)" = 0 ] || { echo "Bitte als root starten: sudo bash deploy/install.sh" >&2; exit 1; }

echo "▶ Voraussetzungen"
command -v docker >/dev/null || { echo "Docker fehlt." >&2; exit 1; }
MISSING=""; for c in git jq rsync curl openssl unzip; do command -v $c >/dev/null || MISSING="$MISSING $c"; done
[ -z "$MISSING" ] || { apt-get update -qq && apt-get install -y -qq $MISSING; }
if ! docker image inspect software-factory-job:latest >/dev/null 2>&1; then
  echo "Das Job-Image 'software-factory-job:latest' fehlt. Es kommt von der alten Factory (Repo software-factory: docker build -f image/Dockerfile -t software-factory-job:latest .)." >&2; exit 1
fi
BUN=/root/.bun/bin/bun
[ -x "$BUN" ] || { echo "▶ Installiere Bun"; curl -fsSL https://bun.sh/install | bash >/dev/null; }

echo "▶ Dateien nach /opt/software-factory-webui"
mkdir -p /opt/software-factory-webui /etc/software-factory-webui /var/lib/software-factory-webui
rsync -a --delete --exclude .git --exclude node_modules --exclude data ./ /opt/software-factory-webui/

echo "▶ Zugangsdaten"
ENVF=/etc/software-factory-webui/env
get() { grep -hs "^$1=" "$ENVF" /etc/software-factory/env /etc/software-factory/*.env 2>/dev/null | head -1 | cut -d= -f2- || true; }
CLAUDE="${CLAUDE_CODE_OAUTH_TOKEN:-$(get CLAUDE_CODE_OAUTH_TOKEN)}"
GHT="${GH_TOKEN:-$(get GH_TOKEN)}"
[ -n "$GHT" ] || GHT=$(gh auth token 2>/dev/null || true)
if [ -z "$CLAUDE" ]; then read -rsp "Claude-Token (CLAUDE_CODE_OAUTH_TOKEN): " CLAUDE; echo; fi
if [ -z "$GHT" ]; then read -rsp "GitHub-Token des Bot-Nutzers (GH_TOKEN): " GHT; echo; fi
[ -n "$CLAUDE" ] && [ -n "$GHT" ] || { echo "Beide Tokens werden gebraucht." >&2; exit 1; }
printf 'CLAUDE_CODE_OAUTH_TOKEN=%s\nGH_TOKEN=%s\n' "$CLAUDE" "$GHT" > "$ENVF"; chmod 600 "$ENVF"

echo "▶ Prüfe GitHub-Zugang"
LOGIN=$(GH_TOKEN="$GHT" gh api user --jq .login 2>/dev/null) || { echo "GitHub-Token ungültig." >&2; exit 1; }
echo "  angemeldet als $LOGIN"

if [ ! -f /etc/software-factory-webui/config.json ]; then
  PW=$(openssl rand -base64 18 | tr -d '/+=' | cut -c1-20)
  jq -n --arg pw "$PW" '{host:"127.0.0.1", port:8800, password:$pw, repos:["psk-apps/schreinerei","psk-apps/einkaufsliste"], stagingBranch:{}, maxParallel:1, image:"software-factory-job:latest", model:"opus"}' > /etc/software-factory-webui/config.json
  chmod 600 /etc/software-factory-webui/config.json
  echo "  Passwort für die Oberfläche: $PW   (steht auch in /etc/software-factory-webui/config.json)"
fi

echo "▶ Dienst starten"
install -m 644 deploy/software-factory-webui.service /etc/systemd/system/software-factory-webui.service
systemctl daemon-reload && systemctl enable software-factory-webui >/dev/null && systemctl restart software-factory-webui
sleep 2
systemctl is-active --quiet software-factory-webui && echo "  läuft" || { journalctl -u software-factory-webui -n 20 --no-pager; exit 1; }

if command -v tailscale >/dev/null; then
  tailscale serve --bg --https=8444 http://127.0.0.1:8800 >/dev/null 2>&1 || true
  HOST=$(tailscale status --json 2>/dev/null | jq -r '.Self.DNSName // empty' | sed 's/\.$//')
  [ -n "$HOST" ] && echo "▶ Fertig. Öffne am Handy (im Tailnet): https://$HOST:8444"
else
  echo "▶ Fertig. Tailscale fehlt: Dienst nur lokal auf 127.0.0.1:8800."
fi
echo "Repos ändern: /etc/software-factory-webui/config.json (\"repos\"), danach: systemctl restart software-factory-webui"
