// Öffentliche Freigabe einer Vorschau: Ein langer Zugangscode, nach 3 Fehlversuchen ist alles gesperrt.
// Reine Logik und der Gateway-Handler ohne Abhängigkeit von Bun, damit beides testbar ist.
import { createHash, randomInt, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const MAX_FAILURES = 3;
export const COOKIE = "sf_share";
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/** Eine Freigabe. Vom Zugangscode wird nur der Hash gespeichert: Er ist nur beim Erzeugen sichtbar. */
export type Share = { id: string; repo: string; issue: number; hash: string; createdAt: number; expiresAt: number };
export type ShareState = { locked: boolean; failures: number; lockedAt?: number; shares: Share[] };

export const emptyState = (): ShareState => ({ locked: false, failures: 0, shares: [] });
export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
/** 40 Zeichen aus 62 = rund 238 Bit. Nicht erratbar, auch ohne Sperre. */
export const newToken = (length = 40) => Array.from({ length }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");

export function loadShares(file: string): ShareState {
  try {
    const s = JSON.parse(readFileSync(file, "utf8")) as ShareState;
    return { locked: !!s.locked, failures: Number(s.failures) || 0, lockedAt: s.lockedAt, shares: Array.isArray(s.shares) ? s.shares : [] };
  } catch { return emptyState(); }
}
export function saveShares(file: string, state: ShareState) {
  if (!existsSync(dirname(file))) mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file + ".tmp", JSON.stringify(state, null, 2), { mode: 0o600 });
  renameSync(file + ".tmp", file);
}

/** Abgelaufene Freigaben entfernen. */
export const prune = (state: ShareState, now: number): ShareState =>
  state.shares.some((s) => s.expiresAt <= now) ? { ...state, shares: state.shares.filter((s) => s.expiresAt > now) } : state;

/** Neue Freigabe. Hebt eine Sperre auf und setzt den Fehlerzähler zurück (so verlangt: nach der Sperre neu freigeben). */
export function createShare(state: ShareState, opts: { repo: string; issue: number; hours: number; now: number }):
  { state: ShareState; token: string; share: Share } {
  const token = newToken();
  const share: Share = { id: newToken(10), repo: opts.repo, issue: opts.issue, hash: hashToken(token), createdAt: opts.now,
    expiresAt: opts.now + Math.round(opts.hours * 3600_000) };
  return { token, share, state: { locked: false, failures: 0, shares: [...prune(state, opts.now).shares, share] } };
}

export const revokeShare = (state: ShareState, id: string): ShareState => ({ ...state, shares: state.shares.filter((s) => s.id !== id) });

/** Gültige Freigabe zum Zugangscode (Vergleich der Hashes in konstanter Zeit). Gesperrt: nie. */
export function findShare(state: ShareState, token: string, now: number): Share | null {
  if (state.locked || !token) return null;
  const given = Buffer.from(hashToken(token), "hex");
  let found: Share | null = null;
  for (const s of state.shares) {
    const ok = timingSafeEqual(given, Buffer.from(s.hash, "hex")) && s.expiresAt > now;
    if (ok) found = s; // alle durchlaufen, nicht beim ersten Treffer aufhören
  }
  return found;
}

/** Falscher Code: Zähler hoch. Beim dritten Mal wird gesperrt und jede Freigabe widerrufen. */
export function recordFailure(state: ShareState, now: number): ShareState {
  const failures = state.failures + 1;
  return failures >= MAX_FAILURES ? { locked: true, failures, lockedAt: now, shares: [] } : { ...state, failures };
}

// ---------- Gateway ----------

export type GatewayDeps = {
  get(): ShareState;
  set(state: ShareState): void;
  /** Interner Port der Vorschau zur Freigabe, null wenn sie gerade nicht läuft */
  port(share: Share): Promise<number | null>;
  /** Öffentlicher Host (z. B. "software-factory.tail1234.ts.net:8443"). Tailscale Funnel setzt den Host-Header nicht verlässlich auf die Adresse des Browsers. */
  publicHost?: string;
  fetch?: typeof fetch;
  now?: () => number;
  log?: (event: string, data?: Record<string, unknown>) => void;
};

const html = (body: string, status = 200, extra: Record<string, string> = {}) =>
  new Response(`<!DOCTYPE html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>Zugang</title><style>
body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.5 system-ui,sans-serif;background:#0f1115;color:#e8eaf0;padding:16px}
main{width:100%;max-width:420px}input,button{width:100%;box-sizing:border-box;padding:12px;font:inherit;border-radius:10px;border:1px solid #333a48;margin-top:10px}
input{background:#171a21;color:inherit}button{background:#a594ff;color:#15121f;font-weight:600;border:0;cursor:pointer}.err{color:#ff7a59}.muted{color:#98a1b3}
</style></head><body><main>${body}</main></body></html>`,
    { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex", ...extra } });

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

const loginPage = (error?: string, status = 200) => html(
  `<h1 style="font-size:20px">Zugangscode</h1>${error ? `<p class="err">${esc(error)}</p>` : `<p class="muted">Dieser Link ist geschützt. Bitte den Code eingeben, den du bekommen hast.</p>`}
<form method="post" action="/unlock"><input type="password" name="code" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Code" autofocus required><button>Öffnen</button></form>`, status);

const lockedPage = () => html(`<h1 style="font-size:20px">Gesperrt</h1><p class="muted">Der Zugang wurde nach zu vielen Fehlversuchen gesperrt. Der Besitzer muss eine neue Freigabe erzeugen.</p>`, 423);

const cookieOf = (req: Request, name: string) =>
  (req.headers.get("cookie") ?? "").split(/;\s*/).map((c) => c.split("=")).find(([k]) => k === name)?.slice(1).join("=") ?? "";

/** Im Cookie stehen alle in diesem Browser freigeschalteten Codes, der aktive zuerst (höchstens 10). */
const MAX_CODES = 10;
const setCookie = (tokens: string[], maxExpiry: number, now: number) =>
  `${COOKIE}=${tokens.slice(0, MAX_CODES).join(",")}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.max(60, Math.floor((maxExpiry - now) / 1000))}`;
const tokensOf = (req: Request) => cookieOf(req, COOKIE).split(",").map((t) => decodeURIComponent(t)).filter((t) => /^[A-Za-z0-9]{8,200}$/.test(t)).slice(0, MAX_CODES);

const HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "host", "content-length"]);

export function createGateway(deps: GatewayDeps) {
  const doFetch = deps.fetch ?? fetch;
  const nowOf = () => (deps.now ?? Date.now)();
  const log = deps.log ?? (() => {});

  /** Falscher Code: zählen, speichern, sperren. */
  function fail(): Response {
    const state = recordFailure(prune(deps.get(), nowOf()), nowOf());
    deps.set(state);
    log("share:failed", { failures: state.failures, locked: state.locked });
    return state.locked ? lockedPage() : loginPage(`Falscher Code (${state.failures} von ${MAX_FAILURES} Versuchen).`, 403);
  }
  /** Gültige Freigaben aus dem Cookie, in Cookie-Reihenfolge. */
  function unlocked(req: Request, state: ShareState) {
    const out: { token: string; share: Share }[] = [];
    for (const token of tokensOf(req)) {
      const share = findShare(state, token, nowOf());
      if (share && !out.some((o) => o.share.id === share.id)) out.push({ token, share });
    }
    return out;
  }
  function withCookie(list: { token: string; share: Share }[], to: string): Response {
    const maxExp = Math.max(...list.map((o) => o.share.expiresAt));
    return new Response(null, { status: 303, headers: { location: to, "set-cookie": setCookie(list.map((o) => o.token), maxExp, nowOf()), "cache-control": "no-store" } });
  }
  /** Code ist richtig: er wird die aktive App, bereits freigeschaltete bleiben im Cookie. */
  function grant(req: Request, token: string, to: string): Response {
    const state = prune(deps.get(), nowOf());
    const share = findShare(state, token, nowOf());
    if (!share) return fail();
    // Derselbe Code-Platz pro App: ein neuerer Code für dieselbe Vorschau ersetzt den alten
    const others = unlocked(req, state).filter((o) => o.share.id !== share.id && !(o.share.repo === share.repo && o.share.issue === share.issue));
    return withCookie([{ token, share }, ...others], to);
  }
  const canvasPage = (list: { token: string; share: Share }[], error?: string) => html(
    `<h1 style="font-size:20px">Freigegebene Vorschauen</h1>${error ? `<p class="err">${esc(error)}</p>` : ""}
${list.map((o, i) => `<form method="post" action="/_share/select" style="margin:0"><input type="hidden" name="id" value="${esc(o.share.id)}"><button${i === 0 ? "" : ` style="background:#171a21;color:#a594ff;border:1px solid #333a48"`}>${esc(o.share.repo.split("/")[1] ?? o.share.repo)} · ${o.share.issue === 0 ? "main" : "PR #" + o.share.issue}${i === 0 ? " (aktiv)" : ""}</button></form>`).join("")}
<p class="muted" style="margin-top:20px">Weitere App freischalten:</p>
<form method="post" action="/unlock"><input type="password" name="code" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Code" required><button>Hinzufügen</button></form>
<p><a href="/" style="color:#a594ff">Zur aktiven App</a></p>
<p class="muted" style="font-size:13px">Tipp: Diese Seite (/_share) als Lesezeichen speichern. Alle Apps teilen sich im Browser die Cookies, melde dich in der anderen App nach dem Wechsel gegebenenfalls neu an.</p>`);

  return async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const state = prune(deps.get(), nowOf());
    if (state !== deps.get()) deps.set(state);

    // Zugangscode per Link: /s/<code>
    const link = url.pathname.match(/^\/s\/([A-Za-z0-9]{8,200})\/?$/);
    if (link && req.method === "GET") return state.locked ? lockedPage() : grant(req, link[1], "/");
    // Zugangscode aus dem Formular
    if (url.pathname === "/unlock" && req.method === "POST") {
      if (state.locked) return lockedPage();
      const code = String((await req.formData().catch(() => null))?.get("code") ?? "").trim();
      return code ? grant(req, code, "/") : loginPage("Bitte den Code eingeben.", 400);
    }

    const list = unlocked(req, state);
    // Übersicht (Canvas): zwischen freigeschalteten Vorschauen wechseln, weitere Codes hinzufügen
    if (list.length && url.pathname === "/_share" && req.method === "GET") return canvasPage(list);
    if (list.length && url.pathname === "/_share/select" && req.method === "POST") {
      const id = String((await req.formData().catch(() => null))?.get("id") ?? "");
      const pick = list.find((o) => o.share.id === id);
      return pick ? withCookie([pick, ...list.filter((o) => o !== pick)], "/") : canvasPage(list, "Diese Freigabe ist nicht mehr gültig.");
    }
    const share = list[0]?.share;
    if (!share) {
      if (state.locked) return lockedPage();
      // Ohne Code nur die Eingabe zeigen. Das zählt nicht als Fehlversuch (Scanner treffen sonst die Sperre).
      return req.method === "GET" && (req.headers.get("accept") ?? "").includes("text/html") ? loginPage() : new Response("Not found", { status: 404 });
    }

    const port = await deps.port(share);
    if (!port) return html(`<h1 style="font-size:20px">Vorschau läuft nicht</h1><p class="muted">Sie startet gerade oder wurde beendet. Bitte gleich noch einmal versuchen.</p>`, 502, { refresh: "10" });

    const headers = new Headers();
    for (const [k, v] of req.headers) {
      if (HOP.has(k) || k === "accept-encoding") continue;
      if (k === "cookie") { // unser Zugangs-Cookie gehört nicht zur App
        const rest = v.split(/;\s*/).filter((c) => !c.startsWith(`${COOKIE}=`)).join("; ");
        if (rest) headers.set("cookie", rest);
        continue;
      }
      headers.set(k, v);
    }
    headers.set("accept-encoding", "identity"); // unkomprimiert holen: fetch entpackt sonst und Header passen nicht mehr
    headers.set("x-forwarded-proto", "https");
    // Die App sieht denselben Host wie der Browser (Origin-Prüfungen, Weiterleitungen, absolute Links stimmen dann)
    const host = deps.publicHost ?? req.headers.get("host") ?? url.host;
    if (host) { headers.set("host", host); headers.set("x-forwarded-host", host); }

    let body: ArrayBuffer | undefined;
    if (req.method !== "GET" && req.method !== "HEAD") {
      body = await req.arrayBuffer();
      if (body.byteLength > 25 * 1024 * 1024) return new Response("zu groß", { status: 413 });
    }
    let res: Response;
    try {
      res = await doFetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, { method: req.method, headers, body, redirect: "manual", signal: AbortSignal.timeout(60_000) });
    } catch {
      return html(`<h1 style="font-size:20px">Vorschau nicht erreichbar</h1><p class="muted">Bitte gleich noch einmal versuchen.</p>`, 502, { refresh: "10" });
    }

    const out = new Headers();
    for (const [k, v] of res.headers) {
      if (HOP.has(k) || k === "set-cookie") continue;
      if (k === "location") { out.set(k, v.replace(/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/i, "")); continue; } // nie die interne Adresse verraten
      out.set(k, v);
    }
    for (const c of res.headers.getSetCookie?.() ?? []) out.append("set-cookie", c);
    out.set("x-robots-tag", "noindex, nofollow");
    out.set("referrer-policy", "no-referrer");
    return new Response(res.status === 204 || res.status === 304 || req.method === "HEAD" ? null : res.body, { status: res.status, headers: out });
  };
}
