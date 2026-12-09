---
name: setup
description: Set up a freshly created Software Factory project without a human in the loop (phase "Einrichtung"). Reads the request from the hub issue, writes PRD, stack decision, design system and feature map, scaffolds the stack, fills .factory/setup.json, verifies and pushes to main.
user-invocable: false
---

# Projekt einrichten (unbeaufsichtigt)

Du richtest ein **neues, leeres Projekt aus dem Factory-Template** ein. Es ist das Gegenstück zum lokalen `/init`, nur ohne Interview: Der Mensch hat seinen Wunsch als Issue im Steuer-Repo geschrieben (oft vom Handy, also kurz). Rückfragen gehen über `factory-report question`, nie über den Chat.

Das Repo liegt unter `/work/repo` auf `main`. Darin: `docs/`, `features/`, `.factory/`, `CLAUDE.md`, `README.md` aus dem Template.

## 1. Auftrag verstehen
1. `factory-report setup "Lese den Auftrag und richte das Projekt ein"`
2. Lies Titel, Text und alle Kommentare des Issues in deinem Auftrag. Antworten des Menschen auf frühere Rückfragen gelten verbindlich.
3. Ist `docs/PRD.md` schon ausgefüllt (kein Template-Platzhalter mehr) und liegt ein Grundgerüst auf `main`? Dann war ein früherer Lauf fast fertig: Nur prüfen, Lücken schließen, weiter bei Schritt 4.

## 2. Entscheiden oder fragen
Stack und Deployment klärst du immer mit dem Menschen (siehe unten). Alles andere entscheidest du selbst mit sinnvollen Standards und schreibst es als Annahme auf.

- **Stack wird immer im Issue geklärt**, außer der Auftrag oder eine Antwort legt ihn vollständig fest. Frage nach Frontend, Backend (oder keins), Datenhaltung und Login, und schlag einen konkreten Stack vor:
  - Web-App mit Konten oder geteilten Daten → Next.js + TypeScript + Tailwind, Supabase (Datenbank + Login), Vitest + Playwright. Stack-Packs `nextjs`, `supabase`.
  - Web-App ohne Konten, Daten nur im Browser → Next.js + TypeScript + Tailwind, localStorage, Vitest + Playwright. Stack-Pack `nextjs`.
  - API oder Datenverarbeitung ohne Oberfläche → Python mit `uv`, FastAPI falls HTTP, pytest.
  - Vorgaben des Menschen gelten immer, z. B. „Angular und Flask“, auch ohne Stack-Pack. Dann die Konventionen des Frameworks in `docs/stack.md` selbst festhalten.
  - Nennt der Mensch nur einen Teil (z. B. „Angular“), frag nach dem Rest (Backend nötig? welches? Datenbank?).
- **Design:** Ohne Vorgabe ein schlichtes, gut lesbares System vorschlagen (eine Akzentfarbe, Systemschrift, mobil zuerst).
- **Deployment wird immer im Issue geklärt**, außer der Auftrag oder eine Antwort legt es schon fest: Wo soll die App später laufen? Optionen z. B. „noch offen (nur Image bauen)“, „VPS mit Docker und Watchtower“, „NAS/Homelab“, „Vercel o. ä.“ (passend zum Stack), mit deiner Empfehlung. Das Image baut die CI ohnehin (`.github/workflows/ci.yml` aus dem Template).
- **Weitere Rückfrage nötig**, wenn z. B. unklar ist, ob Nutzer-Konten gebraucht werden, ob Daten geteilt werden, oder wenn der Auftrag nur aus einem Wort besteht.
- Fragen stellst du in **einer** Runde (höchstens 3, jede mit Vorschlag, Format wie im Skill `spec-interview`):
  `factory-report question "<was du verstanden hast, 2–3 Sätze>" --question "<Fragen>"` und beenden.
  Erst fragen, dann bauen: kein halbes Grundgerüst pushen. Bei „Alle Vorschläge übernehmen“ gelten deine Empfehlungen.

## 3. Dokumente schreiben
Sprache: wie der Auftrag (Standard Deutsch). Halte dich an die Vorlagen im Repo.
1. `docs/briefing.md`: der Auftrag aus dem Issue, wörtlich, plus Antworten aus den Kommentaren.
2. `docs/PRD.md`: Vision, Zielgruppe, Kernfunktionen (2–3 Sätze), Erfolgskriterien, Rahmenbedingungen (mit `Datenschutz:` und `Hosting:`), Nicht-Ziele.
3. `docs/stack.md`: jede Zeile der Vorlage. Unter **Stack-Packs** nur Namen, die unter `/factory/workflows/starter-kit/stacks/` existieren, sonst „keine" und die Konventionen direkt darunter. Umgebungsvariablen auflisten, die die App erwartet.
4. `docs/design-system.md`
5. `features/INDEX.md`: Feature-Karte (je Feature eine test- und auslieferbare Einheit, Status `Roadmap`), **Bau-Reihenfolge**, „Nächste freie ID". Projekt-Einrichtung ist kein Feature, Login schon.
6. `README.md` **ersetzen** (die Template-README gehört nicht ins Projekt):
   ```
   # <App-Name>

   <2–3 Sätze aus der Vision: was, für wen>

   ## Funktionen

   <!-- factory:features:start -->
   _Noch keine Funktionen gemergt._
   <!-- factory:features:end -->

   Geplant: siehe [features/INDEX.md](features/INDEX.md). Die Liste oben pflegt die Factory nach jedem Merge.

   ## Lokal starten
   <Befehle aus .factory/setup.json, z. B. npm ci, npm run dev>

   ## Build und Deployment
   <CI: Checks bei jedem PR; bei jedem Push auf main je Dockerfile ein Image (ghcr.io/<org>/<repo> bzw. <repo>-<ordner>); Deployment-Ziel aus der Rückfrage; Start mit docker run bzw. docker compose up>

   ## Technik und Datenschutz
   <Stack in einer Zeile, Datenhaltung, Verweis auf docs/stack.md>

   ## Entwicklung
   Läuft über die Software Factory, siehe [CLAUDE.md](CLAUDE.md).
   ```
7. `CLAUDE.md`: direkt unter der Überschrift einen Abschnitt `## Dieses Projekt` einfügen (3–5 Zeilen): was die App ist, Stack und Datenhaltung in einem Satz, wo der Code liegt (z. B. `src/app`, `src/components`, `src/lib`), wichtigste Befehle. Den Rest der Datei unverändert lassen.

## 4. Grundgerüst
1. Stack mit dem offiziellen Generator ins Repo-Verzeichnis legen, ohne `docs/`, `features/`, `.factory/`, `CLAUDE.md`, `README.md` zu überschreiben. Generatoren, die ein leeres Verzeichnis verlangen: in einen temporären Ordner erzeugen und die Dateien hineinkopieren. Beispiel Next.js:
   `npx create-next-app@latest /tmp/app --ts --tailwind --eslint --app --src-dir --use-npm --yes` und dann `rsync -a --exclude .git /tmp/app/ /work/repo/` (README.md danach aus dem Template wiederherstellen).
2. Test-Framework aus der Stack-Entscheidung mit **einem grünen Beispieltest**.
3. `.factory/setup.json` füllen (`_hinweis` entfernen). Alle Befehle müssen auf einem frischen Linux nach `install` laufen, `dev` und `preview` auf `$PORT` und `0.0.0.0`:
   ```json
   {
     "install": "npm ci",
     "dev": "npm run dev -- -p $PORT -H 0.0.0.0",
     "preview": "npm run build && npm run start -- -p $PORT -H 0.0.0.0",
     "checks": { "lint": "npm run lint", "typecheck": "npx tsc --noEmit", "test": "npm test", "build": "npm run build" }
   }
   ```
4. **Mehrere Teile** (z. B. Angular-Frontend und Flask-Backend): je Teil ein Ordner im Hauptordner (`frontend/`, `backend/`), jeder mit eigenem `Dockerfile`. Die CI baut daraus je ein Image: `ghcr.io/<org>/<repo>-frontend`, `ghcr.io/<org>/<repo>-backend`. Dazu:
   - `docker-compose.yml` im Hauptordner: je Teil ein Dienst mit `build: ./<ordner>` **und** `image: ghcr.io/<org>/<repo>-<ordner>:main` (Vorschau baut aus dem Code, Deployment zieht die Images). Nur der Dienst nach außen (meist das Frontend) veröffentlicht einen Port, und zwar genau so: `ports: ["${APP_PORT:-8080}:<port im Container>"]`. Die anderen Dienste veröffentlichen nichts; sie sind über ihren Dienstnamen erreichbar. Verbindungen stehen als Umgebungsvariablen im Compose, z. B. `BACKEND_URL: http://backend:5000` (Frontend-Image mit Reverse-Proxy `/api` → `$BACKEND_URL`, z. B. nginx mit envsubst). Secrets nur als Platzhalter `${NAME:-}`, keine echten Werte.
   - **Die Vorschau der Factory startet genau diese `docker-compose.yml`** (mit `APP_PORT`). Nicht erlaubt und von der Factory abgelehnt: `privileged`, `network_mode: host`, `pid`/`ipc: host`, `cap_add`, `devices`, Host-Ordner außerhalb des Repos, `env_file` außerhalb des Repos, weitere veröffentlichte Ports.
   - `.factory/setup.json`: `install` und `checks` decken **beide** Teile ab (z. B. `"lint-frontend": "cd frontend && npm run lint"`, `"test-backend": "cd backend && uv run pytest"`). `dev` startet **beide** Teile ohne Docker (die Abnahme testet damit im Job-Container) und macht alles unter `$PORT` erreichbar, `/api` an das Backend (z. B. Angular-Proxy-Konfiguration oder Startskript `.factory/dev.sh`). `preview` kann entfallen.
   - Ein Teil ohne Node (z. B. Python) läuft im Job-Image (Node + Python mit `uv`). Andere Laufzeiten brauchen `.factory/Dockerfile` (Schritt 6).
5. **Produktions-Image:** `Dockerfile` im Hauptordner (mehrstufig, ohne Root, Port 3000, startet die gebaute App), dazu `.dockerignore`. Bei Next.js `output: "standalone"` in `next.config.*` und im Image `node server.js`. Die CI aus dem Template baut daraus bei jedem Push auf main `ghcr.io/<org>/<repo>:main`. Das Deployment-Ziel aus der Rückfrage in `docs/stack.md` (Abschnitt „Deployment“) und in der README („Build und Deployment“) festhalten.
6. Laufzeit, die das Job-Image nicht hat (es hat Node und Python mit `uv`): `.factory/Dockerfile` auf Basis von `software-factory-job:latest` anlegen. Die Checks laufen dann erst beim ersten Bau; das ist in Ordnung.
7. `package-lock.json` (bzw. die Lock-Datei des Stacks) committen, `node_modules` nie.
8. Keine Zugangsdaten anlegen und keine Konten bei Drittanbietern erstellen. Was der Mensch selbst einrichten muss (z. B. Supabase-Projekt, Keys), kommt als Checkliste in die Abschlussmeldung und in `docs/stack.md`.

## 5. Prüfen und pushen
1. Alles committen: `chore: Projekt eingerichtet (PRD, Stack, Design-System, Feature-Karte, Grundgerüst)`
2. `factory-verify` (ohne `.factory/Dockerfile` Pflicht). Rot → beheben, neu committen, erneut prüfen (maximal drei Runden, dann `failed`).
3. `git push origin main`. In dieser Phase ist der direkte Push auf `main` erlaubt: Das Repo ist neu und hat noch keinen Inhalt außer dem Template.
4. Nach dem Push nichts mehr committen. Sonst passt das Prüfergebnis nicht mehr zum Stand auf `main`.

## 6. Abschluss
`factory-report ready "<3–6 Sätze: Stack, Datenhaltung, erste 3 Features laut Bau-Reihenfolge, getroffene Annahmen, ggf. Checkliste für den Menschen>"` und beenden.
