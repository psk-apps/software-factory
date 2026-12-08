# Sofort reagieren: GitHub-Webhook über Tailscale Funnel

Ohne Webhook fragt die Factory GitHub alle `pollSeconds` Sekunden ab. Mit Webhook meldet GitHub jedes neue Issue und jeden Kommentar sofort, die Factory reagiert in 1–2 Sekunden (👀 am Kommentar) und startet den Agenten. Die Abfrage bleibt als Rückfall aktiv.

Der Server braucht dafür **keine Portfreigabe am Router**: Tailscale Funnel macht genau einen Pfad öffentlich per HTTPS erreichbar.

## 1. Geheimnis und Config (VM, als root)

```bash
SECRET=$(openssl rand -hex 32); echo "$SECRET"   # für Schritt 3 notieren
T=$(mktemp) && jq --arg s "$SECRET" '.webhook = {secret: $s, port: 8787} | .pollSeconds = 60' /etc/software-factory/config.json > "$T" && mv "$T" /etc/software-factory/config.json && chmod 600 /etc/software-factory/config.json
systemctl restart software-factory
journalctl -u software-factory -n 5 --no-pager | grep webhook   # → webhook:listening
```

Der Runner lauscht nur auf `127.0.0.1:8787` und nimmt nur Nachrichten mit gültiger Signatur an. Den Inhalt der Nachricht nutzt er nicht, sie löst nur einen sofortigen Durchlauf aus.

## 2. Tailscale Funnel (VM, als root)

```bash
tailscale funnel --bg 8787
tailscale funnel status
```

Beim ersten Mal zeigt Tailscale einen Link, um Funnel für das Gerät zu erlauben (Tailscale-Verwaltung → Access controls). Danach steht dort eine Adresse wie `https://software-factory.tail1234.ts.net`.

## 3. Webhook bei GitHub (Organisation)

`github.com/organizations/<org>/settings/hooks` → **Add webhook**

- **Payload URL:** `https://software-factory.tail1234.ts.net/github`
- **Content type:** `application/json`
- **Secret:** das Geheimnis aus Schritt 1
- **Events:** „Let me select individual events“ → *Issues*, *Issue comments*, *Pull requests*, *Pull request reviews*, *Pushes*

Nach dem Speichern zeigt GitHub unter **Recent Deliveries** einen „ping“. Antwort 404 ist dafür normal (Ping wird ignoriert); ab dem nächsten Issue-Kommentar sollte dort **202** stehen.

## Hinweise

- Ohne gültige Signatur antwortet der Runner mit 401 und tut nichts.
- Was die Factory tut, hängt weiterhin nur von GitHub selbst ab (Labels, Kommentare berechtigter Personen), nicht vom Inhalt des Webhooks.
- Die Antwort des Agenten selbst dauert weiterhin ca. 30–90 Sekunden (Container + Claude).
