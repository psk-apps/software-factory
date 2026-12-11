// Dashboard der Software Factory: eine Seite mit allen Vorschauen, Repos, offenen PRs und Issues.
// Nur Darstellung (ohne Netzwerk), damit sie sich testen lässt. Daten und Server liegen in main.ts.

export type DashPreview = {
  repo: string; kind: "main" | "pr"; /** Eigene Vorschau von main neben dem Sammel-Branch */ prod?: boolean; /** Branch der „main“-Vorschau (Standard: main) */ branch?: string; issue: number; link: string; sha: string; ready: boolean;
  title?: string; prUrl?: string; issueUrl?: string; stoppable?: boolean;
  /** Schlüssel für die öffentliche Freigabe: 0 = main, sonst Issue-Nummer des PRs */
  shareIssue?: number;
};
export type DashShare = {
  url: string; locked: boolean; lockedAt?: string; failures: number; max: number;
  active: { id: string; repo: string; what: string; expires: string; link: string }[];
};
export type DashItem = { number: number; title: string; url: string; stage?: string };
export type DashRepo = {
  repo: string; url: string; prodIssue?: DashItem; prodLink?: string; /** Sammel-Branch (z. B. "test"); sonst zeigt die „main“-Vorschau main */ branch?: string; mainLink?: string; mainMode: "always" | "on-demand" | "off";
  previewIssue?: DashItem; prs: DashItem[]; issues: DashItem[];
  env?: { set: number; total: number; missing: string[] };
};

/** Eine Variable aus .env.example (Name, Beschreibung aus den Kommentarzeilen davor, Beispielwert). */
export type HashFormat = "werkzeug" | "bcrypt" | "argon2";
export type EnvVar = { name: string; description: string; example: string; secret: boolean; hash?: HashFormat; base32?: boolean;
  /** Nur in offenen PRs vorhanden, noch nicht in main */ from?: string[] };
const SECRET_NAME = /(PASS|SECRET|TOKEN|KEY|HASH|CREDENTIAL|PRIVATE)/i;
/** Art der Variable aus Name und Beschreibung: Passwort-Hash (mit Format) oder TOTP-Geheimnis (Base32). */
export function envKind(name: string, description = ""): Pick<EnvVar, "hash" | "base32"> {
  const text = `${name} ${description}`;
  if (/_HASH$/i.test(name) || /passwor[dt][- ]?hash/i.test(description)) {
    return { hash: /argon2/i.test(text) ? "argon2" : /bcrypt/i.test(text) ? "bcrypt" : "werkzeug" };
  }
  if (/(TOTP|OTP_SECRET|2FA_SECRET|MFA_SECRET)/i.test(name) || /base32/i.test(description)) return { base32: true };
  return {};
}
const HASH_TEXT: Record<HashFormat, string> = { werkzeug: "Werkzeug/Flask (scrypt)", bcrypt: "bcrypt", argon2: "Argon2id" };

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
      const description = comment.join(" ");
      out.push({ name: m[1], description, example, secret: SECRET_NAME.test(m[1]), ...envKind(m[1], description) });
    }
    comment = [];
  }
  return out;
}
export type DashData = {
  updatedAt: string; previews: DashPreview[]; repos: DashRepo[]; loading?: boolean;
  hub?: { repo: string; url: string; issues: DashItem[] };
  board?: string; message?: string; token: string; version?: string;
  /** Öffentliche Freigaben; nur gesetzt, wenn in der Config eingeschaltet */
  share?: DashShare;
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
const APP_PATH = /^https:\/\/github\.com\/[^/?#]+\/[^/?#]+(\/(issues(\/new)?|pulls?)(\/\d+)?)?\/?(\?[^#]*)?$/;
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
/** Abschnitt „Öffentliche Freigaben“: laufende Freigaben und der Sperrzustand. */
function shareSection(d: DashData): string {
  const sh = d.share;
  if (!sh) return "";
  const lock = sh.locked
    ? `<p class="msg" style="margin:0 0 10px"><b>Gesperrt.</b> Nach ${sh.max} Fehlversuchen${sh.lockedAt ? ` (${esc(sh.lockedAt)})` : ""} sind alle öffentlichen Freigaben widerrufen. Erzeuge bei einer Vorschau unten eine neue Freigabe, dann ist der Zugang wieder offen.</p>`
    : sh.failures ? `<p class="hint">${sh.failures} von ${sh.max} Fehlversuchen seit der letzten Freigabe.</p>` : "";
  const list = sh.active.length
    ? `<ul class="items">${sh.active.map((x) => `<li><span class="title"><b>${esc(x.what)}</b><br><span class="muted">bis ${esc(x.expires)}</span></span>${form("/share/revoke", d.token, { id: x.id }, "Widerrufen", "danger")}</li>`).join("")}</ul>`
    : `<p class="muted empty">Keine öffentliche Freigabe aktiv. Bei einer Vorschau auf „Teilen“ tippen.</p>`;
  return `<h2>Öffentliche Freigaben <span class="n">${sh.active.length}</span></h2><section class="card">${lock}${list}</section>`;
}
const short = (repo: string) => repo.split("/")[1] ?? repo;
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
/** Issues, bei denen du dran bist: Rückfrage beantworten, Review freigeben, Fehler ansehen. */
const NEEDS_YOU = new Set(["question", "review", "failed"]);
const BUSY = new Set(["checking", "working", "accepting", "approved"]);

/** Aufklappbares „Teilen“: Gültigkeit wählen, Link erzeugen. Läuft die Vorschau noch nicht, startet sie dabei. */
const shareDetails = (token: string, repo: string, issue: number, start: boolean) => `<details class="share"><summary class="btn secondary">🔗 Teilen</summary>
  <form method="post" action="/share/create" class="row"><input type="hidden" name="token" value="${esc(token)}"><input type="hidden" name="repo" value="${esc(repo)}"><input type="hidden" name="issue" value="${issue}">${start ? '<input type="hidden" name="start" value="1">' : ""}
  <select name="hours" aria-label="Gültig für"><option value="1">1 Stunde</option><option value="8">8 Stunden</option><option value="24" selected>24 Stunden</option><option value="168">7 Tage</option></select>
  <button>Link erzeugen</button></form></details>`;

function itemList(items: DashItem[], empty: string): string {
  if (!items.length) return `<p class="muted empty">${esc(empty)}</p>`;
  return `<ul class="items">${items.map((i) => `<li><span class="num">${a(i.url, `#${i.number}`)}</span><span class="title">${esc(i.title)}</span>${stage(i.stage)}</li>`).join("")}</ul>`;
}

const pageHead = (title: string) => `<!DOCTYPE html>
<html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#0f1115" media="(prefers-color-scheme: dark)"><meta name="theme-color" content="#f5f6f8" media="(prefers-color-scheme: light)">
<title>${esc(title)}</title>
<style>
  :root { color-scheme: light dark;
    --bg: #f5f6f8; --card: #ffffff; --raised: #f0f1f4; --fg: #1b2030; --muted: #687083; --line: #e3e6eb;
    --accent: #5b3fd6; --accent-soft: #ece8fd; --ok: #1a9a55; --ok-soft: #e3f6ec; --warn: #b7791f; --warn-soft: #fdf3e1; --bad: #cf3d1a; --bad-soft: #fde8e3;
    --radius: 14px; --shadow: 0 1px 2px rgba(16,24,40,.06), 0 1px 3px rgba(16,24,40,.08); }
  @media (prefers-color-scheme: dark) { :root {
    --bg: #0f1115; --card: #171a21; --raised: #1e222b; --fg: #e8eaf0; --muted: #98a1b3; --line: #262b36;
    --accent: #a594ff; --accent-soft: #2a2545; --ok: #3ccf7f; --ok-soft: #173326; --warn: #f0b44c; --warn-soft: #3a2e17; --bad: #ff7a59; --bad-soft: #3d211a;
    --shadow: none; } }
  * { box-sizing: border-box; }
  body { margin: 0; font: 15px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--fg); -webkit-tap-highlight-color: transparent; }
  main { max-width: 1120px; margin: 0 auto; padding: 0 16px calc(32px + env(safe-area-inset-bottom)); }
  a { color: var(--accent); text-decoration: none; } a:hover { text-decoration: underline; }
  code { font: 12px ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--muted); }
  .muted { color: var(--muted); } .empty { margin: 4px 0; font-size: 14px; }

  .top { position: sticky; top: 0; z-index: 5; display: flex; align-items: center; gap: 10px; padding: 14px 16px 12px; margin: 0 -16px 8px;
    background: color-mix(in srgb, var(--bg) 88%, transparent); backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px); border-bottom: 1px solid var(--line); }
  .top h1 { font-size: 18px; margin: 0; letter-spacing: -.01em; flex: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .top .meta { font-size: 12px; color: var(--muted); text-align: right; line-height: 1.3; }
  .live::before { content: ""; display: inline-block; width: 8px; height: 8px; border-radius: 50%; background: var(--muted); margin-right: 5px; vertical-align: 1px; }
  .live.on::before { background: var(--ok); box-shadow: 0 0 0 3px var(--ok-soft); }
  .pill { display: inline-flex; align-items: center; gap: 6px; min-height: 36px; padding: 6px 12px; border-radius: 999px; border: 1px solid var(--line);
    background: var(--card); color: var(--fg); font-size: 14px; font-weight: 500; }

  h2 { font-size: 13px; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); margin: 26px 2px 10px; font-weight: 600; display: flex; gap: 8px; align-items: center; }
  h2 .tag { text-transform: none; letter-spacing: 0; }
  h2 .n { background: var(--raised); color: var(--fg); border-radius: 999px; padding: 0 8px; font-size: 12px; letter-spacing: 0; }
  h3 { margin: 0; font-size: 16px; letter-spacing: -.01em; }

  .stats { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; margin-top: 12px; }
  .stat { background: var(--card); border: 1px solid var(--line); border-radius: var(--radius); padding: 10px 12px; box-shadow: var(--shadow); }
  .stat b { display: block; font-size: 22px; line-height: 1.2; } .stat span { font-size: 12px; color: var(--muted); }
  .stat.hot { border-color: var(--warn); background: var(--warn-soft); } .stat.hot b { color: var(--warn); }
  @media (max-width: 520px) { .stats { grid-template-columns: repeat(2, 1fr); } }

  .grid { display: grid; gap: 12px; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); }
  @media (max-width: 520px) { .grid { grid-template-columns: 1fr; } }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: var(--radius); padding: 14px; box-shadow: var(--shadow); min-width: 0; }
  .card-head { display: flex; align-items: center; gap: 8px; justify-content: space-between; }
  .sub { font-size: 13px; color: var(--muted); margin-top: 2px; overflow-wrap: anywhere; }
  .row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 12px; }
  .row form { margin: 0; }

  .todo { list-style: none; margin: 0; padding: 0; background: var(--card); border: 1px solid var(--line); border-radius: var(--radius); box-shadow: var(--shadow); overflow: hidden; }
  .todo li { display: grid; grid-template-columns: 1fr auto; gap: 2px 10px; padding: 12px 14px; border-top: 1px solid var(--line); }
  .todo li:first-child { border-top: 0; }
  .todo .what { font-weight: 500; overflow-wrap: anywhere; } .todo .where { font-size: 13px; color: var(--muted); grid-column: 1; }
  .todo .tag { grid-row: 1 / span 2; grid-column: 2; align-self: center; }

  .items { list-style: none; margin: 0; padding: 0; }
  .items li { display: flex; gap: 8px; align-items: baseline; padding: 7px 0; border-top: 1px solid var(--line); }
  .items li:first-child { border-top: 0; }
  .items .num { flex: none; font-variant-numeric: tabular-nums; } .items .title { flex: 1; min-width: 0; overflow-wrap: anywhere; }

  details { margin-top: 10px; border-top: 1px solid var(--line); padding-top: 8px; }
  summary { cursor: pointer; list-style: none; display: flex; align-items: center; gap: 8px; font-size: 14px; font-weight: 600; min-height: 32px; }
  summary::-webkit-details-marker { display: none; }
  summary::before { content: "›"; display: inline-block; width: 12px; color: var(--muted); transition: transform .15s; font-size: 18px; line-height: 1; }
  details[open] > summary::before { transform: rotate(90deg); }
  summary .n { margin-left: auto; color: var(--muted); font-weight: 500; font-variant-numeric: tabular-nums; }

  .btn, button { display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 40px; padding: 8px 14px; border-radius: 10px;
    border: 1px solid transparent; font: inherit; font-weight: 600; font-size: 14px; cursor: pointer; text-decoration: none; background: var(--accent); color: #fff; }
  @media (prefers-color-scheme: dark) { .btn, button { color: #15121f; } }
  .btn:hover, button:hover { text-decoration: none; filter: brightness(1.05); }
  button.secondary, .btn.secondary { background: transparent; color: var(--accent); border-color: color-mix(in srgb, var(--accent) 45%, transparent); }
  button.danger { background: transparent; color: var(--bad); border-color: color-mix(in srgb, var(--bad) 45%, transparent); }
  .btn.wide { flex: 1; }
  .waiting { display: inline-flex; align-items: center; gap: 8px; color: var(--muted); font-size: 14px; min-height: 40px; }
  .spin { width: 14px; height: 14px; border-radius: 50%; border: 2px solid var(--line); border-top-color: var(--accent); animation: spin .8s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) { .spin { animation: none; } }

  .tag { flex: none; font-size: 12px; font-weight: 600; padding: 2px 8px; border-radius: 999px; background: var(--raised); color: var(--muted); white-space: nowrap; }
  .t-question, .t-review { background: var(--warn-soft); color: var(--warn); }
  .t-failed, .t-rejected { background: var(--bad-soft); color: var(--bad); }
  .t-working, .t-accepting, .t-checking, .t-approved { background: var(--accent-soft); color: var(--accent); }
  .t-done, .t-ok { background: var(--ok-soft); color: var(--ok); }
  .t-kind { background: var(--raised); color: var(--fg); }
  .env { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; padding: 4px 10px; border-radius: 999px; background: var(--raised); color: var(--fg); }
  .env.missing { background: var(--warn-soft); color: var(--warn); }

  .msg { background: var(--accent-soft); border: 1px solid color-mix(in srgb, var(--accent) 30%, transparent); padding: 10px 14px; border-radius: var(--radius); margin: 12px 0 0; }
  .msg a { font-weight: 600; }
  .loading { display: flex; align-items: center; gap: 10px; color: var(--muted); padding: 12px 2px; }

  label { display: block; margin: 0 0 6px; font-weight: 600; } label.inline { display: inline-flex; gap: 6px; align-items: center; font-weight: 400; margin: 8px 0 0; font-size: 14px; color: var(--muted); }
  input[type=text], input[type=password] { width: 100%; padding: 10px 12px; font: inherit; border: 1px solid var(--line); border-radius: 10px; background: var(--bg); color: var(--fg); }
  input:focus { outline: 2px solid var(--accent); outline-offset: 1px; }
  .hint { font-size: 13px; color: var(--muted); margin: 0 0 8px; } .warn { color: var(--warn); }
  .stack > * + * { margin-top: 10px; }
  select { min-height: 40px; padding: 8px 10px; font: inherit; border: 1px solid var(--line); border-radius: 10px; background: var(--bg); color: var(--fg); }
  .envs { margin-top: 8px; }
  .env-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 10px; padding: 10px 0; border-top: 1px solid var(--line); }
  .env-row:first-child { border-top: 0; }
  .env-name { font-weight: 700; min-width: 44px; }
  .env-state { color: var(--muted); font-size: 14px; display: inline-flex; align-items: center; gap: 6px; }
  .env-state.on { color: var(--ok, #3fb950); }
  .env-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-left: auto; }
  .env-actions form { margin: 0; }
  .env-actions .btn, .env-actions button { min-height: 36px; padding: 6px 12px; font-size: 14px; }
  details.share { margin: 0; border: 0; padding: 0; }
  details.share summary::before { display: none; }
  details.share summary { cursor: pointer; }
  details.share[open] { flex-basis: 100%; }
  details.share form { margin-top: 8px; }
  .rand { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 8px; }
  .rand .len { display: inline-flex; align-items: center; gap: 6px; margin: 0; font-weight: 400; font-size: 14px; color: var(--muted); }
  .rand input[type=number] { width: 72px; padding: 8px; font: inherit; border: 1px solid var(--line); border-radius: 10px; background: var(--bg); color: var(--fg); }
  .rand button { min-height: 36px; padding: 6px 12px; }
  button.ghost { background: transparent; color: var(--muted); border-color: var(--line); font-weight: 500; }
  .qr { margin: 12px 0 8px; } .qr svg { background: #fff; padding: 10px; border-radius: 10px; }
  .actions { padding: 16px 0 calc(8px + env(safe-area-inset-bottom)); }
  .actions button { width: 100%; min-height: 48px; font-size: 16px; }
</style></head>`;

export function renderDashboard(d: DashData, opts: { android?: boolean } = {}): string {
  android = !!opts.android;
  const allIssues = d.repos.flatMap((r) => r.issues.map((i) => ({ ...i, repo: r.repo })));
  const needsYou = allIssues.filter((i) => NEEDS_YOU.has(i.stage ?? ""));
  const busy = allIssues.filter((i) => BUSY.has(i.stage ?? "")).length;
  const openPrs = d.repos.reduce((n, r) => n + r.prs.length, 0);

  const stats = `<div class="stats">
    <div class="stat${needsYou.length ? " hot" : ""}"><b>${needsYou.length}</b><span>Warten auf dich</span></div>
    <div class="stat"><b>${busy}</b><span>In Arbeit</span></div>
    <div class="stat"><b>${openPrs}</b><span>Offene PRs</span></div>
    <div class="stat"><b>${d.previews.length}</b><span>Vorschauen</span></div>
  </div>`;

  const todo = needsYou.length ? `<h2>Warten auf dich <span class="n">${needsYou.length}</span></h2>
    <ul class="todo">${needsYou.map((i) => `<li>
      <span class="what">${a(i.url, `#${i.number}`)} ${esc(i.title)}</span>
      <span class="where">${esc(short(i.repo))}</span>${stage(i.stage)}
    </li>`).join("")}</ul>` : "";

  const previews = d.previews.length
    ? `<div class="grid">${d.previews.map((p) => `
      <section class="card">
        <div class="card-head"><h3>${esc(short(p.repo))}</h3><span class="tag t-kind">${p.kind === "main" ? esc(p.prod ? "main" : p.branch ?? "main") : `PR · #${p.issue}`}</span></div>
        ${p.title ? `<div class="sub">${esc(p.title)}</div>` : ""}
        <div class="row">
          ${p.ready
            ? `<a href="${esc(p.link + "/")}" target="_blank" rel="noopener" class="btn wide">Öffnen ↗</a>`
            : `<span class="waiting"><span class="spin"></span>startet …</span>`}
          ${p.stoppable && p.issueUrl ? form("/preview/stop", d.token, { repo: p.repo, issue: String(p.issue) }, "Stoppen", "danger") : ""}
        </div>
        ${d.share && (p.ready || p.kind === "main") && p.shareIssue !== undefined ? `<div class="row">${shareDetails(d.token, p.repo, p.shareIssue, false)}</div>` : ""}
        <div class="row sub">
          <code>${esc(p.link.replace(/^https?:\/\//, ""))}</code> · <code>${esc(p.sha.slice(0, 7))}</code>
          ${p.prUrl ? ` · ${a(p.prUrl, "PR")}` : ""}${p.issueUrl ? ` · ${a(p.issueUrl, "Issue")}` : ""}
        </div>
      </section>`).join("")}</div>`
    : `<p class="muted empty">Keine Vorschau läuft. Vorschauen starten automatisch für Pull Requests der Factory${d.repos.some((r) => r.mainMode === "on-demand") ? " oder per Knopf beim Repo" : ""}.</p>`;

  const repos = d.repos.map((r) => {
    // Eine Zeile je Umgebung: Name, Status, Aktionen. Mit Sammel-Branch „test“ und „main“, sonst nur „main“.
    const envRow = (label: string, link: string | undefined, building: boolean, canStart: boolean, startFields: Record<string, string>, stopIssue: number | undefined, shareIssue: number) => {
      const state = link ? `<span class="env-state on">● läuft</span>` : building ? `<span class="env-state starting"><span class="spin"></span>startet …</span>` : `<span class="env-state">○ aus</span>`;
      const actions = [
        link ? `<a href="${esc(link + "/")}" target="_blank" rel="noopener" class="btn secondary">Öffnen ↗</a>` : "",
        !link && !building && canStart ? form("/preview/start", d.token, { repo: r.repo, ...startFields }, "Starten", "secondary") : "",
        stopIssue ? form("/preview/stop", d.token, { repo: r.repo, issue: String(stopIssue) }, "Stoppen", "danger") : "",
        d.share && (link || building || canStart) ? shareDetails(d.token, r.repo, shareIssue, !link && !building) : "",
      ].join("");
      return `<div class="env-row"><span class="env-name">${esc(label)}</span>${state}<span class="env-actions">${actions}</span></div>`;
    };
    const onDemand = r.mainMode === "on-demand";
    let main = "";
    if (r.mainMode !== "off") {
      main = envRow(r.branch ?? "main", r.mainLink, !!r.previewIssue || (r.mainMode === "always" && !r.mainLink), onDemand, {}, onDemand ? r.previewIssue?.number : undefined, 0);
      if (r.branch) main += envRow("main", r.prodLink, !!r.prodIssue, true, { prod: "1" }, r.prodIssue?.number, -1);
    }
    const envHref = `/env?repo=${encodeURIComponent(r.repo)}`;
    const env = r.env
      ? `<a class="env${r.env.missing.length ? " missing" : ""}" href="${envHref}" title="${esc(r.env.missing.join(", "))}">⚙ Umgebung ${r.env.set}/${r.env.total} gesetzt</a>`
      : `<a class="env" href="${envHref}">⚙ Umgebung</a>`;
    const attention = r.issues.filter((i) => NEEDS_YOU.has(i.stage ?? "")).length;
    return `<section class="card">
      <div class="card-head"><h3>${a(r.url, short(r.repo))}</h3>${attention ? `<span class="tag t-question">${count(attention, "wartet", "warten")} auf dich</span>` : ""}</div>
      <div class="envs">${main}</div>
      <div class="row">${env}</div>
      <details${r.prs.length && r.prs.length <= 3 ? " open" : ""}><summary>Pull Requests<span class="n">${r.prs.length}</span></summary>${itemList(r.prs, "Keine offenen Pull Requests")}</details>
      <details${r.issues.length && r.issues.length <= 5 ? " open" : ""}><summary>Issues<span class="n">${r.issues.length}</span></summary>${itemList(r.issues, "Keine offenen Issues")}</details>
    </section>`;
  }).join("");

  const hub = d.hub ? `<section class="card">
    <div class="card-head"><h3>${a(d.hub.url, "Neue App")}</h3><span class="sub">${esc(short(d.hub.repo))}</span></div>
    ${d.hub.issues.length ? `<div style="margin-top:8px">${itemList(d.hub.issues, "")}</div>` : `<div class="sub">Keine offenen Aufträge</div>`}
    <div class="row"><a href="${esc(android ? githubHref(d.hub.url + "/issues", true) : d.hub.url + "/issues/new/choose")}"${android ? "" : ' target="_blank" rel="noopener"'} class="btn secondary">+ Neue App anlegen</a></div>
    ${android ? `<p class="hint" style="margin:8px 0 0">In der App ein neues Issue anlegen und die Vorlage „Neue App“ wählen.</p>` : ""}
  </section>` : "";

  return `${pageHead("Software Factory")}
<body><main>
  <header class="top">
    <h1>Software Factory</h1>
    <div class="meta"><span id="live" class="live">verbinde …</span><br>${esc(d.updatedAt)}</div>
    ${d.board ? `<a class="pill" href="${esc(d.board)}">Board</a>` : ""}
  </header>
  ${d.message ? `<p class="msg">${d.message}</p>` : ""}
  ${stats}
  ${todo}
  <h2>Vorschauen <span class="n">${d.previews.length}</span></h2>
  ${previews}
  ${shareSection(d)}
  <h2>Repos <span class="n">${d.repos.length}</span></h2>
  ${d.loading ? `<p class="loading"><span class="spin"></span>Repos werden geladen …</p>` : ""}
  <div class="grid">${hub}${repos}</div>
  ${d.version ? `<p class="muted" style="margin-top:24px;font-size:12px;text-align:center">Factory-Version <code>${esc(d.version)}</code> · aktualisiert sich nach jedem Merge selbst</p>` : ""}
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
  es.onerror = () => set("offline", false);
  setInterval(() => { if (Date.now() - lastOk > 120000) location.reload(); }, 30000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) update(); });
})();
</script></body></html>`;
}

/** Werkzeugzeile unter einem Feld: Länge wählen, Zufallswert erzeugen, anzeigen, kopieren. */
const randomTools = (id: string, base32 = false) => `<div class="rand" data-for="${esc(id)}"${base32 ? ` data-charset="base32"` : ""}>
  <label class="len">Länge <input type="number" min="8" max="256" step="1" value="${base32 ? 32 : 48}" inputmode="numeric"></label>
  <button type="button" class="secondary gen">🎲 Zufallswert</button>
  <button type="button" class="ghost show">anzeigen</button>
  <button type="button" class="ghost copy">kopieren</button>
</div>`;

/** Passwort eingeben, gespeichert wird nur der Hash (berechnet auf der VM beim Speichern). */
const hashTools = (name: string, format: HashFormat) => `<div class="pwhash">
  <label class="inline" for="pw-${esc(name)}" style="margin:10px 0 4px;color:var(--fg);font-weight:600">Passwort eingeben → wird als Hash gespeichert</label>
  <input type="password" id="pw-${esc(name)}" name="pw:${esc(name)}" autocomplete="new-password" minlength="8" placeholder="neues Passwort (mind. 8 Zeichen)">
  <p class="hint" style="margin-top:6px">Format: ${esc(HASH_TEXT[format])}. Das Passwort selbst wird nicht gespeichert. Oben steht nur der fertige Hash (falls du ihn schon hast).</p>
  <div class="rand" data-for="pw-${esc(name)}">
    <label class="len">Länge <input type="number" min="12" max="128" step="1" value="20" inputmode="numeric"></label>
    <button type="button" class="secondary gen">🎲 Zufallspasswort</button>
    <button type="button" class="ghost show">anzeigen</button>
    <button type="button" class="ghost copy">kopieren</button>
  </div>
</div>`;

/** Nach dem Erzeugen: Link und QR-Code für die Authenticator-App (SHA1, 6 Ziffern, 30 s – Standard der meisten Apps). */
const totpTools = (name: string, app: string, has: boolean) => `<div class="totp" data-for="v-${esc(name)}" data-issuer="${esc(app)} (Vorschau)" hidden>
  <p class="hint" style="margin:12px 0 8px;color:var(--fg)"><b>In der Authenticator-App einrichten</b>, bevor du speicherst – danach wird das Geheimnis nicht mehr angezeigt.</p>
  <div class="row" style="margin-top:0"><a class="btn secondary otp-link" href="#">In Authenticator-App öffnen</a></div>
  <div class="qr" aria-label="QR-Code für die Authenticator-App"></div>
  <p class="hint">Am Handy: Knopf antippen. Am Rechner: QR-Code mit der App scannen.</p>
</div>${has ? `<p class="hint" style="margin-top:8px">Schon gesetzt. Zum Neu-Einrichten: Zufallswert erzeugen, in der App einrichten, speichern.</p>` : ""}`;

export type EnvPageData = {
  repo: string; token: string; vars: EnvVar[]; values: Record<string, string>; fromConfig: string[];
  exampleFound: boolean; message?: string;
};

/** Seite zum Setzen der Umgebungsvariablen für Vorschauen eines Repos. Geheime Werte werden nie angezeigt. */
export function renderEnvPage(d: EnvPageData): string {
  const known = new Set(d.vars.map((v) => v.name));
  const extra = Object.keys(d.values).filter((k) => !known.has(k)).map((name): EnvVar => ({ name, description: "", example: "", secret: SECRET_NAME.test(name), ...envKind(name) }));
  const field = (v: EnvVar) => {
    const has = v.name in d.values;
    const value = has && !v.secret ? d.values[v.name] : "";
    const status = has ? `<span class="tag t-ok">gesetzt</span>` : d.fromConfig.includes(v.name) ? `<span class="tag">aus config.json</span>` : `<span class="tag t-question">fehlt</span>`;
    return `<section class="card">
      <div class="card-head"><label for="v-${esc(v.name)}" style="margin:0"><code style="color:var(--fg);font-size:14px">${esc(v.name)}</code></label><span>${v.from ? `<span class="tag t-working">neu in ${esc(v.from.join(", "))}</span> ` : ""}${status}</span></div>
      ${v.description ? `<p class="hint" style="margin-top:4px">${esc(v.description)}</p>` : `<div style="height:8px"></div>`}
      <input type="${v.secret ? "password" : "text"}" id="v-${esc(v.name)}" name="v:${esc(v.name)}" value="${esc(value)}" autocomplete="off" autocapitalize="off" spellcheck="false"
        placeholder="${esc(has && v.secret ? "•••••• gesetzt (leer lassen = unverändert)" : v.example ? `z. B. ${v.example}` : "")}">
      ${v.hash ? hashTools(v.name, v.hash) : v.secret ? randomTools(`v-${v.name}`, v.base32) : ""}
      ${v.base32 ? totpTools(v.name, short(d.repo), has) : ""}
      ${has ? `<label class="inline"><input type="checkbox" name="del:${esc(v.name)}"> entfernen</label>` : ""}
    </section>`;
  };
  const all = [...d.vars, ...extra];
  const missing = all.filter((v) => !(v.name in d.values) && !d.fromConfig.includes(v.name)).length;
  return `${pageHead(`Umgebung · ${short(d.repo)}`)}
<body><main>
  <header class="top">
    <a class="pill" href="/">← Zurück</a>
    <h1>Umgebung · ${esc(short(d.repo))}</h1>
  </header>
  <p class="muted" style="margin:8px 2px 0;font-size:14px">Gilt für alle Vorschauen dieses Repos (PRs und main), nicht fürs Deployment. Die Werte liegen nur auf der Factory-VM; Passwörter werden nie wieder angezeigt. Speichern startet alle laufenden Vorschauen des Repos mit den neuen Werten neu. Variablen „neu in PR“ gibt es in main noch nicht; dort werden sie einfach ignoriert, bis der PR gemergt ist.</p>
  ${d.message ? `<p class="msg">${d.message}</p>` : ""}
  ${d.exampleFound ? "" : `<p class="msg">Das Repo hat noch keine <code>.env.example</code>. Die Factory legt sie an, sobald die App Umgebungsvariablen braucht. Bis dahin kannst du unten frei Variablen hinzufügen.</p>`}
  <form method="post" action="/env">
    <input type="hidden" name="token" value="${esc(d.token)}">
    <input type="hidden" name="repo" value="${esc(d.repo)}">
    ${all.length ? `<h2>Variablen <span class="n">${all.length}</span>${missing ? `<span class="tag t-question">${missing} fehlen</span>` : ""}</h2>` : ""}
    <div class="stack">${all.map(field).join("")}</div>
    <h2>Weitere Variable</h2>
    <section class="card stack">
      <input type="text" id="new-name" name="new:name" placeholder="NAME" autocomplete="off" autocapitalize="characters" spellcheck="false">
      <input type="password" id="new-value" name="new:value" placeholder="Wert" autocomplete="off">
      ${randomTools("new-value")}
    </section>
    <div class="actions"><button>Speichern</button></div>
  </form>
</main>
<script>
// Zufallswerte im Browser erzeugen (crypto.getRandomValues, ohne Verzerrung). Nichts verlässt das Gerät bis zum Speichern.
(() => {
  const SETS = { alnum: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789", base32: "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567" };
  function random(n, abc) {
    const limit = 256 - (256 % abc.length); // nur Bytes unter einem Vielfachen der Länge: gleichverteilt
    let out = "";
    const buf = new Uint8Array(n * 2);
    while (out.length < n) {
      crypto.getRandomValues(buf);
      for (const b of buf) { if (b < limit && out.length < n) out += abc[b % abc.length]; }
    }
    return out;
  }
  document.querySelectorAll(".rand").forEach((box) => {
    const input = document.getElementById(box.dataset.for);
    const len = box.querySelector("input[type=number]");
    const show = box.querySelector(".show");
    box.querySelector(".gen").addEventListener("click", () => {
      const n = Math.min(+len.max || 256, Math.max(+len.min || 8, parseInt(len.value, 10) || 48));
      len.value = n;
      input.value = random(n, SETS[box.dataset.charset] || SETS.alnum);
      input.type = "text"; show.textContent = "verbergen";
      input.dispatchEvent(new Event("input"));
    });
    show.addEventListener("click", () => {
      const hidden = input.type === "password";
      input.type = hidden ? "text" : "password";
      show.textContent = hidden ? "verbergen" : "anzeigen";
    });
    box.querySelector(".copy").addEventListener("click", async (e) => {
      if (!input.value) return;
      try { await navigator.clipboard.writeText(input.value); }
      catch { input.type = "text"; input.select(); document.execCommand("copy"); }
      e.target.textContent = "kopiert ✓"; setTimeout(() => { e.target.textContent = "kopieren"; }, 1500);
    });
  });
  // TOTP: otpauth-Link und QR-Code, sobald ein gültiges Base32-Geheimnis im Feld steht
  // QR-Code-Bibliothek liegt in der Factory (runner/vendor/qrcode.js, MIT): kein CDN, das Geheimnis bleibt im Browser
  let qrLib = null;
  const loadQr = () => qrLib || (qrLib = new Promise((ok) => {
    if (window.qrcode) return ok(true);
    const sc = document.createElement("script");
    sc.src = "/vendor/qrcode.js";
    sc.onload = () => ok(!!window.qrcode); sc.onerror = () => ok(false);
    document.head.appendChild(sc);
  }));
  document.querySelectorAll(".totp").forEach((box) => {
    const input = document.getElementById(box.dataset.for);
    const link = box.querySelector(".otp-link");
    const qr = box.querySelector(".qr");
    async function update() {
      const secret = input.value.replace(/\s/g, "").toUpperCase();
      if (!/^[A-Z2-7]{16,}$/.test(secret)) { box.hidden = true; return; }
      const issuer = box.dataset.issuer;
      const url = "otpauth://totp/" + encodeURIComponent(issuer + ":admin") + "?secret=" + secret +
        "&issuer=" + encodeURIComponent(issuer) + "&algorithm=SHA1&digits=6&period=30";
      link.href = url;
      box.hidden = false;
      qr.innerHTML = "";
      if (await loadQr()) { const q = qrcode(0, "M"); q.addData(url); q.make(); qr.innerHTML = q.createSvgTag({ cellSize: 4, margin: 2, scalable: false }); }
      else qr.innerHTML = '<p class="hint">QR-Code nicht verfügbar. Der Knopf oben funktioniert trotzdem.</p>';
    }
    input.addEventListener("input", update);
  });
})();
</script></body></html>`;
}

/** Ergebnis von „Öffentlich teilen“: Link und Code werden nur hier angezeigt (gespeichert wird nur ein Hash). */
export function renderSharePage(d: { repo: string; what: string; link: string; token: string; expires: string; back: string }): string {
  return `${pageHead("Freigabe")}
<body><main>
  <header class="top"><a class="pill" href="${esc(d.back)}">← Zurück</a><h1>Öffentlich geteilt</h1></header>
  <p class="msg"><b>Nur jetzt sichtbar.</b> Der Code wird nicht gespeichert, nur sein Hash. Verlierst du ihn, erzeuge eine neue Freigabe.</p>
  <section class="card stack" style="margin-top:12px">
    <div><b>${esc(d.what)}</b> · ${esc(d.repo)}<div class="sub">gültig bis ${esc(d.expires)} · gesperrt nach 3 Fehlversuchen</div></div>
    <div><label for="link">Link (enthält den Code)</label><input type="text" id="link" value="${esc(d.link)}" readonly onfocus="this.select()"></div>
    <div><label for="code">Nur der Code</label><input type="text" id="code" value="${esc(d.token)}" readonly onfocus="this.select()"></div>
    <div class="row"><button type="button" id="copy-link" class="wide">Link kopieren</button><button type="button" id="copy-code" class="secondary wide">Code kopieren</button></div>
    <p class="hint">Wer den Link hat, kommt direkt rein. Wer nur die Adresse kennt, muss den Code eintippen.</p>
  </section>
<script>
for (const [btn, input] of [["copy-link","link"],["copy-code","code"]]) {
  const b = document.getElementById(btn), i = document.getElementById(input);
  b.addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(i.value); } catch { i.select(); document.execCommand("copy"); }
    const t = b.textContent; b.textContent = "kopiert ✓"; setTimeout(() => { b.textContent = t; }, 1500);
  });
}
</script>
</main></body></html>`;
}
