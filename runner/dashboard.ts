// Dashboard der Software Factory: eine Seite mit allen Vorschauen, Repos, offenen PRs und Issues.
// Nur Darstellung (ohne Netzwerk), damit sie sich testen lässt. Daten und Server liegen in main.ts.

export type DashPreview = {
  repo: string; kind: "main" | "pr"; issue: number; link: string; sha: string; ready: boolean;
  title?: string; prUrl?: string; issueUrl?: string; stoppable?: boolean;
};
export type DashItem = { number: number; title: string; url: string; stage?: string };
export type DashRepo = {
  repo: string; url: string; mainLink?: string; mainMode: "always" | "on-demand" | "off";
  previewIssue?: DashItem; prs: DashItem[]; issues: DashItem[];
  env?: { set: number; total: number; missing: string[] };
};

/** Eine Variable aus .env.example (Name, Beschreibung aus den Kommentarzeilen davor, Beispielwert). */
export type EnvVar = { name: string; description: string; example: string; secret: boolean };
const SECRET_NAME = /(PASS|SECRET|TOKEN|KEY|HASH|CREDENTIAL|PRIVATE)/i;

/** Liest .env.example: `# Beschreibung` über `NAME=beispiel`. Leere Zeile trennt Beschreibungen. */
export function parseEnvExample(text: string): EnvVar[] {
  const out: EnvVar[] = [];
  let comment: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) { comment = []; continue; }
    if (line.startsWith("#")) { comment.push(line.replace(/^#+\s?/, "")); continue; }
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (m && !out.some((v) => v.name === m[1])) {
      const example = m[2].replace(/\s+#.*$/, "").replace(/^(['"])(.*)\1$/, "$2");
      out.push({ name: m[1], description: comment.join(" "), example, secret: SECRET_NAME.test(m[1]) });
    }
    comment = [];
  }
  return out;
}
export type DashData = {
  updatedAt: string; previews: DashPreview[]; repos: DashRepo[]; loading?: boolean;
  hub?: { repo: string; url: string; issues: DashItem[] };
  board?: string; message?: string; token: string;
};

const STAGE_TEXT: Record<string, string> = {
  new: "Neu", checking: "In Prüfung", question: "Rückfrage", blocked: "Wartet", rejected: "Abgelehnt",
  approved: "Freigegeben", working: "In Arbeit", accepting: "Abnahme", review: "Review", done: "Fertig", failed: "Fehlgeschlagen",
};

export const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

// Android öffnet Links aus einem eingebetteten Browser (z. B. aus dem Claude-Chat) nicht in der GitHub-App,
// sondern bleibt im Tab, wo GitHub nicht angemeldet ist (404 bei privaten Repos). Ein intent://-Link startet
// die App direkt und fällt ohne App auf die normale Adresse zurück. Nur für Seiten, die die App öffnen kann.
const APP_PATH = /^https:\/\/github\.com\/[^/?#]+\/[^/?#]+(\/(issues|pulls?)(\/\d+)?)?\/?$/;
export function githubHref(href: string, android = false): string {
  if (!android || !APP_PATH.test(href)) return href;
  return `intent://${href.slice("https://".length)}#Intent;scheme=https;package=com.github.android;` +
    `S.browser_fallback_url=${encodeURIComponent(href)};end`;
}
let android = false;
// GitHub-Links ohne neuen Tab, damit das Handy sie an die App übergibt. Vorschauen öffnen in einem neuen Tab.
const a = (href: string, text: string) => /^https:\/\/github\.com\//.test(href)
  ? `<a href="${esc(githubHref(href, android))}">${esc(text)}</a>`
  : `<a href="${esc(href)}" target="_blank" rel="noopener">${esc(text)}</a>`;
const stage = (s?: string) => s ? `<span class="tag t-${esc(s)}">${esc(STAGE_TEXT[s] ?? s)}</span>` : "";
const form = (action: string, token: string, fields: Record<string, string>, label: string, cls = "") =>
  `<form method="post" action="${esc(action)}">` +
  `<input type="hidden" name="token" value="${esc(token)}">` +
  Object.entries(fields).map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join("") +
  `<button class="${cls}">${esc(label)}</button></form>`;

function itemList(items: DashItem[], empty: string): string {
  if (!items.length) return `<p class="muted">${esc(empty)}</p>`;
  return `<ul>${items.map((i) => `<li>${a(i.url, `#${i.number}`)} ${esc(i.title)} ${stage(i.stage)}</li>`).join("")}</ul>`;
}

const pageHead = (title: string) => `<!DOCTYPE html>
<html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>
  :root { color-scheme: light dark; --bg: #f6f7f9; --card: #fff; --fg: #1d2330; --muted: #6b7280; --line: #e5e7eb; --accent: #5b3fd6; }
  @media (prefers-color-scheme: dark) { :root { --bg: #0f1115; --card: #171a21; --fg: #e6e8ee; --muted: #9aa3b2; --line: #2a2f3a; --accent: #9d8bff; } }
  .live::before { content: ""; display: inline-block; width: .55em; height: .55em; border-radius: 50%; background: var(--muted); margin-right: .35em; vertical-align: .05em; }
  .live.on::before { background: #22c55e; }
  body { margin: 0; font: 15px/1.45 system-ui, -apple-system, Segoe UI, sans-serif; background: var(--bg); color: var(--fg); }
  main { max-width: 1100px; margin: 0 auto; padding: 16px; }
  h1 { font-size: 20px; margin: 4px 0 2px; } h2 { font-size: 16px; margin: 24px 0 8px; } h3 { margin: 0 0 6px; font-size: 16px; } h4 { margin: 12px 0 4px; font-size: 13px; color: var(--muted); }
  a { color: var(--accent); } .muted { color: var(--muted); } code { font-size: 13px; }
  table { width: 100%; border-collapse: collapse; background: var(--card); border-radius: 10px; overflow: hidden; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--line); vertical-align: top; } th { font-size: 12px; color: var(--muted); }
  .grid { display: grid; gap: 12px; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 12px 14px; }
  ul { margin: 0; padding-left: 18px; } li { margin: 2px 0; }
  button { background: var(--accent); color: #fff; border: 0; border-radius: 8px; padding: 8px 12px; font: inherit; cursor: pointer; min-height: 40px; }
  button.secondary { background: transparent; color: var(--accent); border: 1px solid var(--accent); min-height: 32px; padding: 4px 10px; }
  form { margin: 6px 0; } .msg { background: var(--card); border-left: 4px solid var(--accent); padding: 8px 12px; border-radius: 6px; }
  .tag { font-size: 11px; padding: 1px 6px; border-radius: 10px; border: 1px solid var(--line); color: var(--muted); white-space: nowrap; }
  .t-question, .t-review { border-color: #d4a017; color: #d4a017; } .t-failed, .t-rejected { border-color: #d93f0b; color: #d93f0b; } .t-working, .t-accepting, .t-checking { border-color: var(--accent); color: var(--accent); }
  label { display: block; margin: 12px 0 4px; font-weight: 600; } input[type=text], input[type=password] { width: 100%; box-sizing: border-box; padding: 8px; font: inherit; border: 1px solid var(--line); border-radius: 8px; background: var(--bg); color: var(--fg); }
  .hint { font-size: 13px; color: var(--muted); margin: 2px 0; } .warn { color: #d4a017; }
  @media (max-width: 640px) { th:nth-child(4), td:nth-child(4) { display: none; } }
</style></head>`;

export function renderDashboard(d: DashData, opts: { android?: boolean } = {}): string {
  android = !!opts.android;
  const previews = d.previews.length
    ? `<table><thead><tr><th>Repo</th><th>Was</th><th>Vorschau</th><th>Stand</th><th></th></tr></thead><tbody>${d.previews.map((p) => `
      <tr>
        <td>${esc(p.repo.split("/")[1] ?? p.repo)}</td>
        <td>${p.kind === "main" ? "main" : `PR ${p.prUrl ? a(p.prUrl, "öffnen") : ""}`}${p.title ? `<div class="muted">${esc(p.title)}</div>` : ""}${p.issueUrl ? `<div>${a(p.issueUrl, "Issue")}</div>` : ""}</td>
        <td>${p.ready ? a(p.link + "/", p.link.replace(/^https?:\/\//, "")) : `<span class="muted">startet …</span>`}</td>
        <td><code>${esc(p.sha.slice(0, 7))}</code></td>
        <td>${p.stoppable && p.issueUrl ? form("/preview/stop", d.token, { repo: p.repo, issue: String(p.issue) }, "Stoppen", "secondary") : ""}</td>
      </tr>`).join("")}</tbody></table>`
    : `<p class="muted">Keine Vorschau läuft.</p>`;

  const repos = d.repos.map((r) => {
    let main = "";
    if (r.mainLink) main = `<p>main: ${a(r.mainLink + "/", "Vorschau öffnen")}${r.previewIssue ? ` · ${a(r.previewIssue.url, `Issue #${r.previewIssue.number}`)}` : ""}</p>`;
    else if (r.previewIssue) main = `<p>main: <span class="muted">Vorschau startet …</span> · ${a(r.previewIssue.url, `Issue #${r.previewIssue.number}`)}</p>`;
    else if (r.mainMode === "on-demand") main = form("/preview/start", d.token, { repo: r.repo }, "Vorschau von main starten");
    else if (r.mainMode === "off") main = `<p class="muted">Vorschau von main ist ausgeschaltet.</p>`;
    return `<section class="card">
      <h3>${a(r.url, r.repo.split("/")[1] ?? r.repo)}</h3>
      ${main}
      ${r.env ? `<p>Umgebung: ${r.env.missing.length ? `<span class="warn">${r.env.set}/${r.env.total} gesetzt</span>` : `${r.env.set}/${r.env.total} gesetzt`} · <a href="/env?repo=${encodeURIComponent(r.repo)}">bearbeiten</a></p>` : `<p><a href="/env?repo=${encodeURIComponent(r.repo)}">Umgebung für Vorschauen</a></p>`}
      <h4>Offene Pull Requests (${r.prs.length})</h4>${itemList(r.prs, "Keine")}
      <h4>Offene Issues (${r.issues.length})</h4>${itemList(r.issues, "Keine")}
    </section>`;
  }).join("");

  const hub = d.hub ? `<section class="card"><h3>${a(d.hub.url, "Neue Apps (" + (d.hub.repo.split("/")[1] ?? d.hub.repo) + ")")}</h3>
    ${itemList(d.hub.issues, "Keine offenen Aufträge")}
    <p>${a(d.hub.url + "/issues/new?labels=new-app&title=" + encodeURIComponent("Neue App: "), "Neue App anlegen")}</p></section>` : "";

  return `${pageHead("Software Factory")}
<body><main>
  <h1>Software Factory</h1>
  <p class="muted">Stand ${esc(d.updatedAt)} · <span id="live" class="live">verbinde …</span>${d.board ? ` · ${a(d.board, "Board")}` : ""}</p>
  ${d.message ? `<p class="msg">${d.message}</p>` : ""}
  <h2>Laufende Vorschauen</h2>
  ${previews}
  <h2>Repos</h2>
  ${d.loading ? `<p class="muted">Repos werden geladen …</p>` : ""}
  <div class="grid">${hub}${repos}</div>
</main>
<script>
// Live: Der Server meldet Änderungen (Webhook, Vorschau gestartet/fertig) per Server-Sent Events,
// dann wird nur der Inhalt neu geholt. Ohne Verbindung lädt die Seite alle 2 Minuten neu.
(() => {
  const set = (t, ok) => { const el = document.getElementById("live"); if (el) { el.textContent = t; el.className = ok ? "live on" : "live"; } };
  let busy = false, again = false;
  async function update() {
    if (busy) { again = true; return; }
    busy = true;
    try {
      const html = await (await fetch(location.pathname, { cache: "no-store", credentials: "same-origin" })).text();
      const main = new DOMParser().parseFromString(html, "text/html").querySelector("main");
      if (main) document.querySelector("main").innerHTML = main.innerHTML;
      set("live", true);
    } catch { /* nächster Versuch beim nächsten Ereignis */ }
    busy = false;
    if (again) { again = false; update(); }
  }
  let lastOk = Date.now();
  if (!window.EventSource) { setInterval(() => location.reload(), 120000); return; }
  const es = new EventSource("/events");
  es.onopen = () => { lastOk = Date.now(); set("live", true); };
  es.onmessage = () => { lastOk = Date.now(); update(); };
  es.addEventListener("ping", () => { lastOk = Date.now(); });
  es.onerror = () => set("getrennt, verbinde neu …", false);
  setInterval(() => { if (Date.now() - lastOk > 120000) location.reload(); }, 30000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) update(); });
})();
</script></body></html>`;
}

export type EnvPageData = {
  repo: string; token: string; vars: EnvVar[]; values: Record<string, string>; fromConfig: string[];
  exampleFound: boolean; message?: string;
};

/** Seite zum Setzen der Umgebungsvariablen für Vorschauen eines Repos. Geheime Werte werden nie angezeigt. */
export function renderEnvPage(d: EnvPageData): string {
  const known = new Set(d.vars.map((v) => v.name));
  const extra = Object.keys(d.values).filter((k) => !known.has(k)).map((name) => ({ name, description: "", example: "", secret: SECRET_NAME.test(name) }));
  const field = (v: EnvVar) => {
    const has = v.name in d.values;
    const value = has && !v.secret ? d.values[v.name] : "";
    return `<div class="card" style="margin:8px 0">
      <label for="v-${esc(v.name)}"><code>${esc(v.name)}</code> ${has ? `<span class="tag">gesetzt</span>` : d.fromConfig.includes(v.name) ? `<span class="tag">aus config.json</span>` : `<span class="tag t-question">fehlt</span>`}</label>
      ${v.description ? `<p class="hint">${esc(v.description)}</p>` : ""}
      <input type="${v.secret ? "password" : "text"}" id="v-${esc(v.name)}" name="v:${esc(v.name)}" value="${esc(value)}" autocomplete="off"
        placeholder="${esc(has && v.secret ? "gesetzt (leer lassen = unverändert)" : v.example ? `z. B. ${v.example}` : "")}">
      ${has ? `<p class="hint"><label style="display:inline;font-weight:400"><input type="checkbox" name="del:${esc(v.name)}"> entfernen</label></p>` : ""}
    </div>`;
  };
  return `${pageHead(`Umgebung · ${d.repo}`)}
<body><main>
  <p><a href="/">← Dashboard</a></p>
  <h1>Umgebung für Vorschauen: ${esc(d.repo)}</h1>
  <p class="muted">Die Werte liegen nur auf der Factory-VM und gelten nur für Vorschauen (PR und main), nicht fürs Deployment. Speichern startet laufende Vorschauen neu.</p>
  ${d.message ? `<p class="msg">${d.message}</p>` : ""}
  ${d.exampleFound ? "" : `<p class="msg">Das Repo hat keine <code>.env.example</code>. Die Factory legt sie an, sobald die App Umgebungsvariablen braucht. Bis dahin kannst du Variablen unten frei hinzufügen.</p>`}
  <form method="post" action="/env">
    <input type="hidden" name="token" value="${esc(d.token)}">
    <input type="hidden" name="repo" value="${esc(d.repo)}">
    ${[...d.vars, ...extra].map(field).join("")}
    <div class="card" style="margin:8px 0">
      <label for="new-name">Weitere Variable</label>
      <input type="text" id="new-name" name="new:name" placeholder="NAME" autocomplete="off" style="margin-bottom:6px">
      <input type="password" name="new:value" placeholder="Wert" autocomplete="off">
    </div>
    <button>Speichern</button>
  </form>
</main></body></html>`;
}
