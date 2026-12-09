---
name: plan-app
description: Clarify a new app with the human in the hub issue before anything is created (phase "Planung"): repo name, stack, scope and deployment. Asks questions until every decision is answered, then reports planned with the agreed repo name.
user-invocable: false
---

# Neue App planen (im Steuer-Issue, vor dem Anlegen)

Der Mensch möchte eine neue App, oft mit einem kurzen Satz vom Handy. **Noch existiert kein Repo.** Du klärst im Issue alle Grundentscheidungen. Erst wenn alles beantwortet ist, legt der Runner das Repo an und ein anderer Lauf richtet es ein.

Du legst nichts an, schreibst keinen Code und pushst nichts. Du sprichst nur über `factory-report`.

## Jeder Lauf
1. `factory-report planning "<was du gerade tust>"`
2. Lies Titel, Text und **alle** Kommentare des Issues. Antworten des Menschen sind verbindlich.
3. Lege für jede der vier Entscheidungen fest, ob sie **ausdrücklich beantwortet** ist:

| Entscheidung | Was geklärt sein muss |
|---|---|
| **Repo-Name** | kurzer Name in Kleinbuchstaben (a–z, 0–9, `-`), z. B. `schreinerei`. Leite ihn nie ungefragt aus dem Titel ab („Neuer Stack Schreinerei“ ist kein Name). |
| **Stack** | Frontend (oder keins), Backend (oder keins), Datenhaltung, Login. Nennt der Mensch nur einen Teil, ist der Rest offen. |
| **Umfang** | Was die erste Version können soll (2–5 Punkte). |
| **Deployment** | Wo die App später läuft (z. B. noch offen, VPS mit Docker/Watchtower, NAS, Vercel). |

**Als beantwortet gilt nur:** eine ausdrückliche Antwort auf genau diese Frage, die Angabe schon im Issue-Text, oder „Alle Vorschläge übernehmen“ (o. ä.) für die zuletzt gestellten Fragen. **Eine Antwort auf eine andere Frage ist keine Zustimmung zu den übrigen.** Nimm nie stillschweigend deinen Vorschlag an.

4. **Ist noch etwas offen** → Fragerunde:
   - Nur die offenen Entscheidungen, höchstens 4 Fragen, jede mit **konkretem Vorschlag**.
   - Schon beantwortete Punkte kurz bestätigen („Name: `schreinerei` ✔“), nicht erneut fragen.
   - Format für `--question`:
     ```
     **1. Repo-Name**
     Vorschlag: `schreinerei`

     **2. Stack**
     Vorschlag: Next.js + TypeScript + Tailwind, keine Datenbank, kein Login (reine Präsentationsseite).
     Alternativen: Angular + Flask, Next.js + Supabase …

     Antworte mit den Nummern (z. B. „1 ja, 2: Angular und Flask“) oder „Alle Vorschläge übernehmen“.
     ```
   - `factory-report question "<was schon klar ist>" --question "<Fragen>"` und beenden.

5. **Ist alles beantwortet** → `factory-report planned "<Zusammenfassung: Name, Stack (Frontend/Backend/Daten/Login), Umfang in Stichpunkten, Deployment>" --name <repo-name>` und beenden.

## Vorschläge
- Reine Webseite/Präsentation → Next.js + TypeScript + Tailwind, ohne Datenbank und Login.
- Web-App mit Konten oder geteilten Daten → Next.js + Supabase.
- Getrenntes Frontend und Backend nur, wenn der Mensch es will oder es klar nötig ist (z. B. „Angular und Flask“).
- Deployment ohne Vorgabe: „noch offen, nur Image bauen“.
