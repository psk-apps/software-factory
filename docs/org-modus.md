# Organisations-Modus: neue Apps vom Handy

Mit diesem Modus brauchst du für eine neue App **keine Einrichtung mehr von Hand**: kein Repo anlegen, keinen Bot einladen, kein `add-repo.sh`, kein lokales `/init`. Du schreibst ein Issue, die Factory legt das Repo an und richtet es ein.

## Ablauf

1. Im Steuer-Repo (z. B. `psk-apps/factory-hub`) ein Issue anlegen, Label **`new-app`**:
   - Titel: `Neue App: Einkaufsliste`
   - Text: ein paar Sätze, was die App können soll und für wen. Optional: gewünschter Stack, `Repo: anderer-name`.
2. Die Factory **klärt zuerst im Issue** (Phase Planung, noch ohne Repo): Repo-Name, Stack (Frontend, Backend, Datenhaltung, Login), Umfang der ersten Version und Deployment. Offene Punkte fragt sie mit Vorschlag nach, bis alles ausdrücklich beantwortet ist („Alle Vorschläge übernehmen“ geht auch). Eine Antwort auf eine Frage gilt nicht als Zustimmung zu den anderen.
3. Dann meldet sie „✅ Alles geklärt“ und
   - legt das Repo mit dem vereinbarten Namen aus dem Template an (privat, Topic `factory-app`, Labels, Board),
   - richtet es nach den Entscheidungen ein (Skill `setup`): PRD, Stack, Design-System, Feature-Karte, Grundgerüst, `.factory/setup.json`, Dockerfile(s), Checks, Push auf `main`,
   - meldet „Projekt steht“ mit Link und schließt das Issue.
4. Ab jetzt ist das neue Repo ganz normal an die Factory angebunden: `/write-spec` und `/to-factory` direkt im neuen Repo, z. B. in Claude Code auf dem Handy. Die beiden Skills liegen im Template unter `.claude/skills/`.

Nur Personen aus `allowedUsers` (und der Factory-Account selbst) dürfen neue Apps in Auftrag geben. Bestehende Repos werden nie überschrieben: Gibt es den Namen schon, fragt die Factory nach einem anderen.

## Einmalige Einrichtung

**GitHub**
1. Organisation anlegen (kostenlos), z. B. `psk-apps`.
2. Factory-Account (Bot) als Mitglied einladen und annehmen.
3. Organisation → Settings → Member privileges:
   - **Base permissions: Write** (der Bot darf in allen Repos arbeiten)
   - **Repository creation: Private** erlaubt (der Bot legt neue Repos an)
4. Template ins Konto der Organisation kopieren (z. B. `psk-apps/factory-template`) und als **Template repository** markieren.
5. Steuer-Repo anlegen (z. B. `psk-apps/factory-hub`, mit README).
6. Board in der Organisation anlegen und dem Bot **Admin** darauf geben.

**Server** (`/etc/software-factory/config.json`, als root):

```json
{
  "repos": [],
  "org": { "name": "psk-apps", "topic": "factory-app" },
  "hub": { "repo": "psk-apps/factory-hub", "template": "psk-apps/factory-template", "visibility": "private" },
  "project": { "owner": "psk-apps", "number": 1 },
  "allowedUsers": ["DEIN-GITHUB-NAME"]
}
```

(Nur die geänderten Schlüssel, der Rest der Config bleibt.) Danach:

```bash
cd /opt/software-factory
git remote set-url origin https://github.com/psk-apps/software-factory.git   # einmalig: auf deinen Fork umstellen
factory-rollout
```

`factory-rollout` baut das Job-Image neu (neuer Skill `setup`, neue Phase) und startet den Runner neu.

## Bestehende Repos anbinden

Repo in die Organisation verschieben (oder dort anlegen) und das Topic `factory-app` setzen (Repo-Startseite → ⚙ neben „About" → Topics). Die Factory findet es innerhalb von 5 Minuten. `repos` in der Config gilt weiterhin zusätzlich, z. B. für Repos außerhalb der Organisation.

## Grenzen

- Die Einrichtung pusht als einzige Phase direkt auf `main` (das Repo ist neu und leer). Alles danach läuft wie gewohnt über Pull Requests.
- Konten bei Drittanbietern (z. B. Supabase) legt die Factory nicht an. Was du selbst tun musst, steht in der Abschlussmeldung und in `docs/stack.md`.
- Stacks mit eigener Laufzeit (`.factory/Dockerfile`) werden bei der Einrichtung nicht geprüft, sondern beim ersten Bau.
