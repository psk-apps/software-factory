# Vorschau öffentlich teilen (mit Zugangscode)

Normalerweise sind Vorschauen nur im VPN (Tailscale) erreichbar. Damit du eine Vorschau auch jemandem ohne VPN zeigen kannst, gibt es eine **öffentliche Freigabe**:

- Du erzeugst sie im Dashboard (das nur per VPN erreichbar ist) bei einer **laufenden** Vorschau mit **Öffentlich teilen**.
- Es entsteht ein Link mit einem **40-stelligen Zufallscode** (rund 238 Bit). Die Gültigkeit wählst du: 1 Stunde, 8 Stunden, 24 Stunden oder 7 Tage.
- Der Link ist nur in diesem Moment sichtbar. Gespeichert wird nur ein Hash des Codes.
- Wer den Link öffnet, kommt direkt rein. Wer nur die Adresse kennt, sieht ein Feld für den Code.
- **Nach 3 falschen Codes ist alles gesperrt**, und zwar der ganze öffentliche Zugang: Alle Freigaben werden widerrufen. Erst wenn du im Dashboard eine neue Freigabe erzeugst, ist der Zugang wieder offen.
- Eine Freigabe lässt sich im Dashboard jederzeit widerrufen und läuft von selbst ab.

Wer die Adresse einfach aufruft, ohne einen Code einzutippen (z. B. Scanner), löst keinen Fehlversuch aus. Er sieht nur das Eingabefeld, bzw. bei Dateien und Unterseiten nur „Not found“.

## Einrichtung (einmalig, VM, als root)

Der Gateway läuft in der Factory auf `127.0.0.1:8790`. Tailscale Funnel macht ihn über HTTPS öffentlich. Funnel darf nur auf den Ports 443, 8443 und 10000 lauschen. 443 nutzt der Webhook, deshalb 8443:

```bash
tailscale funnel --bg --https=8443 http://127.0.0.1:8790
tailscale funnel status
```

`funnel status` zeigt die Adresse, z. B. `https://software-factory.tail1234.ts.net:8443`. Diese trägst du in die Config ein und startest die Factory neu:

```bash
T=$(mktemp) && jq '.share = {url: "https://software-factory.tail1234.ts.net:8443"}' /etc/software-factory/config.json > "$T" && cat "$T" > /etc/software-factory/config.json && rm "$T"
systemctl restart software-factory
journalctl -u software-factory -n 5 --no-pager | grep share   # → share:listening
```

Danach erscheint im Dashboard der Abschnitt **Öffentliche Freigaben** und bei jeder laufenden Vorschau der Knopf **Öffentlich teilen**.

**Starten und teilen:** Läuft die „test“- bzw. „main“-Vorschau noch nicht (Start bei Bedarf), startet „Starten und öffentlich teilen“ im Repo-Bereich sie und erzeugt den Link gleich. Bis die Vorschau läuft (1–2 Minuten), zeigt der Link „startet gerade“ und lädt sich selbst neu.

## Mehrere Apps im selben Browser

Jede Freigabe hat einen eigenen Code. Öffnest du im selben Browser einen zweiten Link (oder gibst den Code ein), wird diese App aktiv, die erste bleibt freigeschaltet. Auf `/_share` (Lesezeichen setzen) siehst du alle freigeschalteten Vorschauen, wechselst per Knopf zwischen ihnen und kannst einen weiteren Code hinzufügen. Es sind bis zu 10 Apps pro Browser möglich. Ein neuer Code für dieselbe Vorschau (gleiches Repo, gleiche PR-Nummer) ersetzt den alten.

Alle Apps liegen unter derselben Adresse. Ihre eigenen Cookies (z. B. Login) teilen sich deshalb den Browser. Nach dem Wechsel kann ein neuer Login nötig sein.

## Hinweise

- **Was öffentlich wird:** die Vorschau-App selbst, mit ihren Daten und ihrem Login. Teile nur, was du zeigen willst. Die übrigen Vorschauen und das Dashboard bleiben im VPN.
- **Grenzen:** Websockets werden nicht weitergereicht (normale Webseiten, Formulare und APIs gehen). Uploads bis 25 MB.
- **Sperre aufheben:** Im Dashboard bei einer Vorschau eine neue Freigabe erzeugen. Die Sperre gilt für alle Freigaben gemeinsam, weil ein falscher Code zu keiner bestimmten Freigabe gehört.
- **Ausschalten:** `share` aus der Config entfernen und `tailscale funnel --https=8443 off`.
- Zustand: `/var/lib/software-factory/shares.json` (nur Hashes).
