# Test-Branch und Sammel-PR

Mit `"stagingBranch": "test"` in `/etc/software-factory/config.json` (danach `systemctl restart software-factory`) arbeitet die Factory so:

1. **Feature-PRs gehen in den Branch `test`**, nicht nach `main`. Die Factory legt `test` selbst aus `main` an.
2. **Deine Freigabe (`passt`) mergt in `test`.** Status in `features/INDEX.md` und README werden dort nachgezogen.
3. **Die Vorschau „main“ zeigt `test`.** Dort startest du auch die öffentliche Vorschau zum Testen (siehe `docs/oeffentliche-vorschau.md`).
4. **Ein Sammel-PR `test → main`** wird automatisch angelegt und aktuell gehalten (Titel `Release: PROJ-6, PROJ-8`, Liste der enthaltenen PRs). Gibt es nichts zu rollen aus, gibt es keinen PR.
5. **Du mergst den Sammel-PR, wenn du ausrollen willst.** Das löst auf `main` den Build und das Image aus (GitHub Actions, danach holt es z. B. Watchtower).
6. **Danach beginnt das Sammeln neu:** Die Factory holt `main` per Merge zurück in `test` (innerhalb einer Minute). Nichts wird zurückgesetzt oder per force-push überschrieben.

## test und main gleichzeitig ansehen

Mit Sammel-Branch gibt es pro Repo **zwei** Vorschauen mit eigenem Port und eigener Adresse:

- **test** (der Sammelstand, wie bisher „main“-Vorschau) mit „Vorschau von test starten“,
- **main** (der ausgerollte Stand) mit „Vorschau von main starten“.

Beide startest du im Dashboard beim Repo, jeweils auch mit „Starten und öffentlich teilen“. Die main-Vorschau läuft nur bei Bedarf (Issue mit Label `preview-main`, Schließen beendet sie, gleiche Laufzeit wie die andere, `preview.mainHours`). Sie baut nach jedem Release von selbst neu. Voraussetzung ist wie bisher `preview.main = "on-demand"` in der Config.

## Hinweise

- **Specs** gehen wie Features zuerst nach `test` und kommen erst mit dem Sammel-PR nach `main`. Nur die Einrichtung eines neuen Repos geht direkt auf `main`. Hast du eine Spec lokal mit `/write-spec` auf `main` gepusht, übernimmt die Factory sie automatisch in `test`.
- **Neue Repos** (noch ohne `.factory/setup.json`) und das Steuer-Repo bleiben bei `main`.
- **Schutz:** Neue Repos werden beim Anlegen so eingestellt, dass `main` nicht gelöscht oder per force-push überschrieben werden kann und GitHub Branches nach dem Merge behält. `test` bekommt denselben Schutz, sobald die Factory ihn anlegt. Direkte Pushes und PR-Merges bleiben möglich, weil die Factory Specs und Features in `test` und die Einrichtung eines neuen Repos auf `main` pusht. Der Bot braucht dafür Admin-Rechte auf das Repo. Klappt es nicht (z. B. private Repos ohne passenden GitHub-Tarif), steht `branch:protect-failed` im Log, und alles läuft weiter. Bestehende Repos: einmal von Hand schützen.
- **Branch-Löschung abschalten (bestehende Repos):** In den Repo-Einstellungen „Automatically delete head branches“ ausschalten, sonst löscht GitHub `test` beim Merge des Sammel-PRs. (Die Factory legt ihn dann zwar neu an, aber nur sauber, wenn nichts Neues dazwischen kam.)
- **Merge-Art des Sammel-PRs:** „Create a merge commit“ ist am saubersten. Squash geht auch, `test` holt `main` danach ebenfalls zurück.
- **PRs gegen `main`:** Offene Factory-PRs (Branch `factory/<n>`) gegen `main` stellt die Factory automatisch auf `test` um, auch wenn der Agent den falschen Branch erwischt hat. Der Sammel-PR `test → main` bleibt, wie er ist.
- **Ausschalten:** `stagingBranch` aus der Config entfernen. Ab dann gehen PRs wieder nach `main`.
- Der Job-Container braucht das neue Image (`factory-rollout`), weil `image/entrypoint.sh` den Branch übernimmt.
