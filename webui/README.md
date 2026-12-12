# Software Factory WebUI

Chat-Oberfläche für Claude-Agenten, auf der eigenen VM (Unraid/NAS), nur im Tailnet erreichbar. Gleicher Bot-Nutzer, gleiche Repos und gleiches Job-Image wie die [Software Factory](https://github.com/psk-apps/software-factory), aber **ohne GitHub-Issues als Kommunikationsweg**.

## Warum schneller und mit mehr Feedback
- **Live-Streaming:** Du siehst Claudes Text beim Schreiben, jeden Schritt (Datei gelesen, Befehl, Test) und die Laufzeit. Stopp-Knopf jederzeit.
- **Keine Wartezeit auf Polling:** Aktionen lösen den Lauf sofort aus (kein GitHub-Abfrage-Takt).
- **Warmer Arbeitsordner:** Ein Klon pro Aufgabe bleibt erhalten, Abhängigkeiten werden nur bei geänderter `.factory/setup.json` neu installiert, die Claude-Sitzung wird mit `--resume` fortgesetzt.
- **Direkt im Gespräch:** Rückfragen, Spec-Freigabe („passt“ oder Button), Änderungswünsche und Mergen am Handy, ohne Issues.

## Ablauf einer Aufgabe
`Spec` (Rückfrage, Entwurf, Freigabe) → `Bau` (Code, Tests, `factory-verify`, PR gegen den Sammel-Branch) → `Abnahme` (unabhängiger Agent, frische Sitzung) → bei Befund automatisch zurück in den Bau (max. 2×) → `Review` (Mergen).
- **Schnell** (Standard bei neuen Aufgaben): keine Rückfragen und keine Spec-Freigabe; Claude trifft Annahmen und baut direkt.
- **Chat:** freies Gespräch zum Repo, ohne Pipeline.
- Branches heißen `webui/<name>-<id>`, die alte Factory (`factory/<nr>`, Issues) läuft unabhängig daneben.

## Einrichten (VM, als root)
```bash
cd software-factory && git pull && sudo bash webui/deploy/install.sh
# Tokens eintragen (gleiche wie die alte Factory): /etc/software-factory-webui/env
systemctl restart software-factory-webui
tailscale serve --bg --https=8444 http://127.0.0.1:8800   # nur im Tailnet
```
Das Job-Image `software-factory-job:latest` der alten Factory wird wiederverwendet. Das Passwort steht in `/etc/software-factory-webui/config.json`.

Optional `"ntfy": "https://ntfy.sh/<geheimes-thema>"` in der Config: Push aufs Handy bei Rückfrage, Spec-Entwurf, Review und Fehler.

## Deployment
Merge auf `main`, dann läuft die CI-Pipeline des Repos (Docker-Image nach `ghcr.io`, Linux-VPS holt es per Watchtower). Software Factory WebUI baut und testet nur bis zum Merge.

## Entwicklung
`bun src/server.ts` mit `SFW_CONFIG=…`; `npm test` (Node ≥ 22), `npm run typecheck`. Für Tests der Oberfläche ohne Docker: `"docker"` in der Config auf ein Skript setzen, das stream-json ausgibt.

## Noch nicht enthalten
- Vorschau der laufenden App im Browser (die Abnahme testet selbst im Container).
- Benachrichtigungen im Browser/PWA (nur ntfy).
- Mehrere Nutzer (Passwort für eine Person).
