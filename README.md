# Software Factory

Eine Software Factory mit Claude Code, die rund um die Uhr auf deinem eigenen Server läuft.

> 🖥️ **Server:** Die Factory läuft auf einem Linux-VPS. Getestet ist sie auf dem **Hostinger KVM 2** (2 CPU-Kerne, 8 GB RAM) mit der Vorlage „Ubuntu 24.04 mit Claude Code“.
> Server holen: **[hostinger.com/alexclaude](https://hostinger.com/alexclaude)**. Mit dem Code **`ALEXCLAUDE`** sparst du zusätzlich 10 %.
> Einrichtung Schritt für Schritt: **[docs/hostinger-vps-setup.md](docs/hostinger-vps-setup.md)**
>
> _Affiliate-Link: Wenn du darüber kaufst, bekomme ich eine Provision. Für dich ändert sich am Preis nichts, mit dem Code wird es günstiger._

**Du entscheidest, was gebaut wird. Die Factory baut es.**

1. Du schreibst die Spec: entweder **direkt im Issue** (Feature-Idee als Issue mit Label `factory`, die Factory stellt Rückfragen im Issue, schickt einen Entwurf, nach deinem `passt` legt sie die Spec an und baut) oder lokal mit Claude Code (`/write-spec`).
2. Du übergibst sie mit `/to-factory` an die Factory. Das legt ein GitHub Issue mit Label `factory` an, das auf die Spec zeigt.
3. Ein Agent auf deinem Server prüft die Spec und schreibt Testszenarien. Ein zweiter Agent entwickelt: Architektur, Umsetzung, Tests, Pull Request mit Belegen (Checks, Screenshots, getroffene Annahmen). Ein dritter, unabhängiger Agent nimmt das Ergebnis mit den Testszenarien ab, die der Entwickler nie gesehen hat. Ist etwas unklar, fragt die Factory im Issue nach und macht weiter, sobald du antwortest.
4. Du prüfst den Pull Request und mergst, entweder selbst oder mit einem Kommentar `/merge` (bzw. „passt“) im Issue. **Gemergt wird nur auf deine Freigabe.** Bekommt ein offener PR Konflikte mit `main` (z. B. weil inzwischen eine neue Spec gepusht wurde), löst die Factory sie selbst und lässt das Ergebnis erneut abnehmen.

Baut ein Feature auf einem anderen auf, das noch nicht gemergt ist (Abschnitt **Abhängigkeiten** der Spec, wird vor jedem Bau geprüft), wartet die Factory (Status **Wartet**) und macht nach dem Merge automatisch weiter. Den Vorschau-Link postet sie in den Pull Request und ins Issue.

**Kurz antworten mit 👍:** Ein 👍 auf den letzten Kommentar der Factory heißt bei einer Rückfrage „Alle Vorschläge übernehmen“, bei einem Spec-Entwurf oder im Review „passt“ (dann mergt sie), nach einem Fehlschlag „Bitte erneut versuchen“. Die Factory schreibt die Antwort sichtbar ins Issue. Reaktionen lösen keinen Webhook aus, sie werden bei der nächsten Abfrage erkannt.

Statt des Labels `factory` kannst du ein Issue auch einfach **dem Factory-Account zuweisen** (Assignees). Die Factory setzt das Label dann selbst. Im Steuer-Repo gilt das genauso für neue Apps (Label `new-app`).

Bugs gehen auch ohne Spec: Issue mit Label `factory` anlegen und beschreiben, was falsch ist und was du erwartest.

**Status auf dem Board:** Neu → In Prüfung → Rückfrage / Wartet / Abgelehnt → Freigegeben → In Arbeit (Architektur · Umsetzung · Tests) → Abnahme → Review → Fertig, bei technischen Fehlern Fehlgeschlagen. Prüfung, Entwicklung und Abnahme sind getrennte Läufe in eigenen Containern: Neue Issues werden sofort geprüft, entwickelt wird, sobald ein Platz frei ist.

> 🚧 Erste Version, in aktiver Entwicklung.

> 🧩 **Optional: Matt Pococks Workflow.** Die Factory lässt sich mit einem Prompt auf den Entwicklungsworkflow und die Skills von [Matt Pocock](https://github.com/mattpocock/skills) umbauen (`/grill-with-docs` → `/to-spec` lokal, Tickets, Umsetzung und Review auf dem Server). Anleitung: **[docs/pocock-workflow.md](docs/pocock-workflow.md)**

## So funktioniert es

```
GitHub Issue (Label "factory")
        │
        ▼
Runner auf deinem Server ── prüft jede Minute die Issues
        │
        ▼
Eigener Docker-Container pro Issue
  └─ Claude Code + Playbook + Workflow-Skills
       Triage → Analyse → Umsetzung → Prüfung → Pull Request
        │
        ├─ unklar?  → Frage als Kommentar im Issue, wartet auf dich
        └─ fertig?  → Pull Request mit Checks + Screenshots
                          │
                          ▼
                    Du reviewst und mergst
```

- **Runner** (`runner/`): kleiner Dienst auf dem Server. Holt Issues, startet Container, setzt Labels und Board-Status. Schreibt selbst keinen Code.
- **Job-Image** (`image/`): Claude Code, GitHub CLI, git, Node und Chromium (für Tests und Screenshots).
- **Playbook** (`playbooks/factory.md`): die festen Regeln für jeden Lauf. Stages melden, bei Unklarheit fragen statt raten, Pflicht-Checks, nie selbst mergen.
- **Workflow** (`workflows/starter-kit/`): wie entwickelt wird. Standard ist der Workflow aus dem [AI Coding Starter Kit](https://github.com/AlexPEClub/ai-coding-starter-kit): `architecture → build → qa` auf Basis deiner Spec, mit getrennten Dateien pro Feature (`spec.md`, `design.md`, `qa-report.md`). Austauschbar, siehe [workflow.md](workflows/starter-kit/workflow.md).
- **Stack-Packs** (`workflows/starter-kit/stacks/`): Regeln für einen bestimmten Stack (z. B. `nextjs`, `supabase`). Welche gelten, steht in `docs/stack.md` des Projekts. Die Factory ist stack-unabhängig.
- **Lokale Skills** (`local-skills/`): `init` (Projekt aufsetzen inkl. Stack), `write-spec` (Spec im Interview erarbeiten), `to-factory` (an die Factory übergeben). Einmal pro Rechner installieren: `./scripts/install-local-skills.sh`.
- **Projekt-Vorlage**: [factory-template](https://github.com/AlexPEClub/factory-template), stack-unabhängig. Neues Projekt: `./scripts/new-project.sh mein-projekt`.

## Vorschau öffentlich teilen

Mit `share` in der Config lässt sich eine laufende Vorschau im Dashboard „öffentlich teilen“: Link mit langem Zugangscode über Tailscale Funnel, nach 3 falschen Codes ist alles gesperrt, bis du eine neue Freigabe erzeugst. Einrichtung: [docs/oeffentliche-vorschau.md](docs/oeffentliche-vorschau.md).

## Updates der Factory

Nach jedem Merge auf `main` dieses Repos aktualisiert sich die Factory selbst: Ein systemd-Timer (`factory-update.timer`) schaut alle 2 Minuten nach, nach einem Push über den Webhook sofort. Gibt es eine neue Version, läuft `factory-rollout` (pull, Job-Image bauen, Runner neu starten), aber erst, wenn gerade kein Agent arbeitet (spätestens nach 3 Stunden). Die aktuelle Version steht unten im Dashboard. Abschalten: `"autoUpdate": false` in der Config. Von Hand geht weiterhin `factory-rollout`; Verlauf: `journalctl -u factory-update`.

## Dashboard

Auf `http://<host>:4000/` (gleicher Login wie die Vorschauen) zeigt die Factory eine Übersicht: alle laufenden Vorschauen mit Link, Stand und zugehörigem PR/Issue, alle angebundenen Repos mit offenen Pull Requests und Issues (mit Factory-Status), offene Aufträge für neue Apps und einen Link zum Board. Bei `"main": "on-demand"` startet und stoppt ein Knopf die Vorschau von main (legt das Issue mit Label `preview` an bzw. schließt es). Läuft automatisch, sobald `preview` konfiguriert ist; die Seite aktualisiert sich live (sofort nach Webhooks, Vorschauen alle 5 Sekunden), GitHub-Daten sonst höchstens alle 2 Minuten.

## Vorschau von main und CI/CD

- Vorschau des Standard-Branches (Port 4101, 4102 … fest pro Repo, nach jedem Merge neu gebaut, Link oben in der README):
  - `"preview": { …, "main": true }`: für jedes Repo dauerhaft.
  - `"main": "on-demand"`: nur bei Bedarf. Issue mit Label **`preview`** im Repo der App öffnen → die Factory startet die Vorschau und kommentiert den Link; Issue schließen beendet sie; nach `mainHours` Stunden (Standard 8) endet sie von selbst und das Issue wird geschlossen. Repos mit dem Topic **`factory-preview`** behalten ihre Vorschau dauerhaft.
- Hat ein Projekt eine `docker-compose.yml` (z. B. Angular-Frontend + Flask-Backend), startet die Vorschau genau diese: Ports und Umgebungsvariablen (z. B. `BACKEND_URL`) kommen aus dem Projekt. Der Dienst nach außen veröffentlicht `"${APP_PORT:-8080}:<port>"`, alle anderen nichts. Vor dem Start prüft der Runner die Datei und lehnt alles ab, womit ein Container an die VM käme (`privileged`, Host-Netz, Host-Ordner, fremde `env_file`s, weitere Ports …). Bauen läuft im Hintergrund, der Link kommt, sobald die App antwortet.
- **Umgebungsvariablen für Vorschauen** (SMTP, API-Schlüssel, Admin-Login …): Jede App listet ihre Variablen in `.env.example` (Name, Kommentar, nie echte Werte) und reicht sie im Compose als `${NAME:-}` durch. Im Dashboard zeigt jedes Repo „Umgebung: x/y gesetzt“; unter **bearbeiten** setzt du die Werte vom Handy aus. Sie liegen nur auf der VM (`<dataDir>/preview-env.json`, Rechte 600), Passwörter werden nie wieder angezeigt, Speichern startet die Vorschauen neu.
- Alternativ in der Config unter `preview.env`, für alle Repos (`"*"`) oder pro Repo. Die Werte landen als Umgebungsvariablen in der Vorschau (bei Compose für `${VAR}` in der `docker-compose.yml`), nie im Repo. Ändern startet die Vorschau neu.
  ```json
  "preview": { …, "env": { "psk-apps/schreinerei": { "ADMIN_PASSWORD_HASH": "scrypt:…" } } }
  ```
  Andere Umgebungsvariablen des Runners (Claude-Token usw.) sieht eine `docker-compose.yml` nicht.
- Das Projekt-Template bringt `.github/workflows/ci.yml` mit: Checks aus `.factory/setup.json` bei jedem PR, auf `main` zusätzlich ein Docker-Image nach `ghcr.io/<org>/<repo>` (Tags `main`, `latest`, `sha-…`). Das Deployment-Ziel klärt die Factory bei der Projektanlage und bei Stack-Änderungen im Issue und hält es in `docs/stack.md` fest.

## Sofort reagieren (Webhook)

Optional meldet GitHub neue Issues und Kommentare sofort an die Factory statt erst bei der nächsten Abfrage. Sie bestätigt mit 👀 und startet den Agenten. Ohne Portfreigabe über Tailscale Funnel: **[docs/webhook.md](docs/webhook.md)**

## Schneller arbeiten

- **Label `klein`** am Issue: kleine Aufträge ohne Rückfragen und ohne Freigabe des Spec-Entwurfs. Die Factory trifft Annahmen, hält sie in der Spec fest und baut direkt. Spart die Wartezeit auf dich.
- **Konflikt gelöst = kein zweites Mal abnehmen:** Muss die Factory nur einen Merge-Konflikt lösen (der PR war schon abgenommen), geht das Issue nach grünen Checks direkt zurück ins Review.
- **Neue Issues und Antworten warten nicht mehr auf Vorschauen, Dashboard und Aufräumen:** Das läuft im Hintergrund (`background:slow` im Log, wenn etwas länger als eine Minute braucht). Dauert ein Durchlauf über 30 Sekunden, steht `tick:slow` im Log.
- **Abfrage alle 20 Sekunden** (`pollSeconds`, vorher 60). Am schnellsten mit dem [Webhook](docs/webhook.md): dann startet der Agent 1–2 Sekunden nach dem Issue.

## Neue Apps vom Handy (Organisations-Modus)

Optional: Mit einer GitHub-Organisation legt die Factory neue Apps selbst an. Issue „Neue App: …" mit Label `new-app` im Steuer-Repo → Repo aus dem Template, Einrichtung (Stack, Grundgerüst, `setup.json`) durch einen Agenten, danach `/write-spec` und `/to-factory` direkt im neuen Repo. Repos mit dem Topic `factory-app` werden automatisch angebunden. Anleitung: **[docs/org-modus.md](docs/org-modus.md)**

## Voraussetzungen

- Ein Linux-Server mit Ubuntu 24.04, mindestens 2 vCPU und 8 GB RAM
- Ein Claude-Abo (Pro, Max, Team oder Enterprise) **oder** ein Anthropic-API-Key
- Ein GitHub-Account

## Schnellstart

```bash
git clone https://github.com/AlexPEClub/software-factory.git /opt/software-factory
cd /opt/software-factory
./setup.sh
```

Danach:
1. **Claude-Login:** auf deinem Rechner `claude setup-token` ausführen und den Token als `CLAUDE_CODE_OAUTH_TOKEN=...` in `/etc/software-factory/secrets.env` eintragen
2. **GitHub-Login** auf dem Server: `gh auth login -s project`
3. **Factory starten:** `systemctl restart software-factory`
4. **Auf deinem Rechner:** `./scripts/install-local-skills.sh`, dann `FACTORY_SERVER=root@DEINE-IP ./scripts/new-project.sh mein-projekt`. Legt das Repo aus der Vorlage an und bindet es samt Labels und Kanban-Board an die Factory an. Ein bestehendes Repo bindest du stattdessen auf dem Server mit `./scripts/add-repo.sh dein-name/dein-repo` an.
5. Im Projekt: Briefing in `docs/briefing.md` → `/init` → pro Feature `/write-spec` → `/to-factory`

Die ausführliche Schritt-für-Schritt-Anleitung (inkl. Server bei Hostinger): [docs/hostinger-vps-setup.md](docs/hostinger-vps-setup.md).

## Messen und verbessern

Jeder Lauf wird mit Dauer, Schritten und Ergebnis in `/var/lib/software-factory/metrics.jsonl` festgehalten. Auswertung auf dem Server:

```bash
factory-stats            # alles
factory-stats --tage 7   # letzte Woche
```

Weil jede Aufgabe denselben Ablauf durchläuft, siehst du so, ob eine Änderung am Playbook, an den Skills oder am Modell etwas bringt: Laufzeit pro Aufgabe, Anteil Rückfragen, wie oft die Abnahme beim ersten Mal besteht.

## Das Ziel-Repo

Die Factory liest `.factory/setup.json` im Ziel-Repo:

```json
{
  "install": "npm ci",
  "dev": "npm run dev -- -p $PORT",
  "checks": {
    "lint": "npm run lint",
    "typecheck": "npx tsc --noEmit",
    "test": "npm test",
    "build": "npm run build"
  }
}
```

`/init` legt sie passend zum Stack an. Braucht dein Stack eine andere Laufzeit als Node oder Python, ergänzt `/init` eine `.factory/Dockerfile`, die auf dem Factory-Image aufbaut.

## Claude-Abo: was ist erlaubt?

Die Factory startet die **unveränderte, offizielle Claude Code CLI** auf deinem eigenen Server. Angemeldet wird mit deinem eigenen Abo über `claude setup-token`, den Weg, den Anthropic für Skripte und CI dokumentiert ([Authentication](https://code.claude.com/docs/en/authentication)). Das Repo speichert oder teilt keine fremden Logins.

- Abo-Limits gelten für die Factory und deine normale Claude-Nutzung zusammen. Starte mit `maxParallel: 1–2`.
- Erreicht ein Lauf das Nutzungslimit, pausiert die Factory: Sie kommentiert im Issue, ab wann es weitergeht, startet bis dahin nichts Neues und setzt den Lauf nach dem Reset automatisch fort. Kein Kommentar von dir nötig. Die Uhrzeit im Kommentar folgt `timeZone` in der Config (Standard `Europe/Berlin`).
- Für Teams oder wenn du die Factory als Dienst für andere betreibst: `ANTHROPIC_API_KEY` verwenden ([Legal and Compliance](https://code.claude.com/docs/en/legal-and-compliance)).
- Stand: November 2026. Anthropic kann die Regeln ändern, prüf die verlinkte Doku.

## Sicherheit und Grenzen (Version 0.1)

- Jeder Lauf hat einen eigenen Container mit Speicher- und Prozesslimit. Standard: zwei Agent-Läufe gleichzeitig (`maxParallel: 2`), passend zu 8 GB RAM.
- Antworten und Änderungswünsche nimmt die Factory nur von dir an (plus `allowedUsers`). Fremde Kommentare sieht der Agent nicht.
- Ein Bau zählt nur, wenn `factory-verify` auf genau dem gepushten Commit grün ist und die Spec unverändert bleibt. Besteht die Abnahme nach zwei Runden nicht, landet der PR mit „Abnahme nicht bestanden“ bei dir, nie als bestanden.
- Vorschauen laufen ohne Zugangsdaten, mit Passwort und mit Domain über HTTPS.
- Die Agents arbeiten mit deinem GitHub-Login. Für mehr Trennung: eigener GitHub-Account für die Factory oder ein Fine-grained Token, der nur deine Factory-Repos erreicht.
- Getestet: Ubuntu 24.04 auf Hostinger KVM 2, Next.js-Projekte. Weitere Stacks sind vorgesehen, aber noch nicht erprobt.

Tests für den Runner: `node --test runner/main.test.ts` (Node 22.6+, ohne GitHub und Docker).

## Lizenz

MIT

## Live-Arbeitsstand im Issue

Solange Claude an einem Issue arbeitet, pflegt die Factory einen einzelnen Kommentar „⚙️ Arbeitsstand“: der Plan des Agenten (erledigt, aktuell, offen) und seine letzten Schritte (liest Datei, ändert Datei, führt Befehl aus, eigene Anmerkungen). Er wird alle 30 Sekunden bearbeitet, das löst keine Benachrichtigung aus. Nach dem Lauf bleibt ein eingeklapptes Protokoll. Tokens und Passwörter in Befehlen werden unkenntlich gemacht. Es ist keine Einstellung nötig.

## WebUI (Chat-Oberfläche)

Im Ordner [`webui/`](webui/README.md): Software Factory WebUI, eine Chat-Oberfläche mit Live-Streaming für dieselben Repos, ohne GitHub-Issues. Läuft als eigener Dienst auf derselben VM neben der Factory. Installation: `sudo bash webui/deploy/install.sh`.

## Test-Branch und Sammel-PR

Mit `stagingBranch` in der Config gehen Feature-PRs in einen Branch `test`; ein Sammel-PR `test → main` rollt aus, wenn du ihn mergst. Siehe [docs/test-branch.md](docs/test-branch.md).
