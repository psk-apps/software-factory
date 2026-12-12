// Software Factory – Runner
// Läuft dauerhaft auf dem Server. Holt GitHub Issues mit dem Label "factory",
// startet pro Issue einen Docker-Container mit Claude Code und hält Labels und Board aktuell.
// Er schreibt selbst nie Code. Das macht der Agent im Container.

import {
  appendFileSync, closeSync, constants, existsSync, fchownSync, fstatSync, mkdirSync, openSync, readFileSync, readSync,
  rmSync, statSync, writeFileSync, writeSync, chownSync, realpathSync, renameSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { createHash, createHmac, randomBytes, randomInt, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { activityOf, PROGRESS_MARK, renderProgress, renderProgressDone } from "./progress.ts";
import { createGateway, createShare, loadShares, prune, revokeShare, saveShares, MAX_FAILURES, type ShareState } from "./share.ts";
import { envKind, esc, githubHref, parseEnvExample, type HashFormat, renderDashboard, renderEnvPage, renderSharePage, type DashShare, type DashData, type EnvVar, type DashItem, type DashPreview, type DashRepo } from "./dashboard.ts";

export type Config = {
  repos: string[];
  label: string;
  /** Wie viele Agent-Läufe gleichzeitig, über alle Phasen und Repos (Prüfung, Bau, Abnahme, Verbesserung) */
  maxParallel: number;
  model: string;
  workflow: string;
  pollSeconds: number;
  jobTimeoutMinutes: number;
  image: string;
  dataDir: string;
  containerMemory: string;
  /** Wie oft die Abnahme zurück in die Entwicklung geben darf. Danach entscheidet der Mensch. */
  maxReworks: number;
  /** GitHub-Nutzer, deren Kommentare die Factory als Antwort oder Änderungswunsch annimmt (zusätzlich zum eigenen Login) */
  allowedUsers?: string[];
  project?: { owner: string; number: number };
  /** Factory-Repo, in dem der Verbesserungs-Lauf Vorschläge als Pull Request öffnet */
  factoryRepo?: string;
  /** Verbesserungs-Lauf automatisch alle X Tage (zusätzlich zu `factory-improve`). Standard: aus */
  improve?: { everyDays?: number };
  /** Neue Versionen von main automatisch übernehmen (Standard: an) */
  autoUpdate?: boolean;
  /** Vorschau pro PR mit Passwortschutz (Nutzer "factory"). Mit domain über HTTPS, sonst http://<host>:<4000+slot> */
  /** main: Vorschau des Standard-Branches je Repo (Port 4101, 4102 … fest pro Repo).
   *  true = immer für alle Repos; "on-demand" = nur für Repos mit Topic factory-preview oder solange ein Issue mit Label
   *  `preview` offen ist (höchstens mainHours Stunden, Standard 8). */
  preview?: { host: string; domain?: string; password: string; max?: number; memory?: string; main?: boolean | "on-demand"; mainHours?: number;
    /** Umgebungsvariablen nur für Vorschauen, z. B. Test-Zugang für /admin: { "*": {…}, "org/repo": {…} } */
    env?: Record<string, Record<string, string>> };
  /** Organisations-Modus: Alle Repos der Organisation mit diesem Topic werden automatisch angebunden (Labels, Board). */
  org?: { name: string; topic?: string };
  /** Steuer-Repo für neue Apps: Issues mit Label `new-app` legen ein Repo aus dem Template an und richten es ein. */
  hub?: { repo: string; template: string; visibility?: "private" | "public" };
  /** Zeitzone für Uhrzeiten in Kommentaren (z. B. „weiter ab 15:00“). Standard: Europe/Berlin */
  timeZone?: string;
  /** Sammel-Branch (z. B. "test"): Feature-PRs gehen dorthin statt nach main, ein Sammel-PR test → main rollt aus. Leer = alles direkt auf main. */
  stagingBranch?: string;
  /** Wie die Factory auf deine Freigabe (`/merge` im Issue) mergt. Standard: squash */
  mergeMethod?: "squash" | "merge" | "rebase";
  /** Dashboard auf Port 4000 (hinter Caddy mit Passwort); läuft automatisch, wenn preview gesetzt ist. port = interner Port. */
  dashboard?: { enabled?: boolean; port?: number };
  /** Öffentliche Freigabe von Vorschauen über Tailscale Funnel. url = öffentliche Adresse, z. B. https://software-factory.tail1234.ts.net:8443 */
  share?: { url: string; port?: number };
  /** GitHub-Webhook: weckt den Runner sofort bei neuen Issues und Kommentaren (Abfrage bleibt als Rückfall). */
  webhook?: { secret: string; port?: number; host?: string; path?: string };
};

type Comment = { author: { login: string } | null; body: string; createdAt: string; url?: string };
type Issue = { number: number; title: string; body: string; url: string; labels: { name: string }[]; comments: Comment[]; author?: { login: string } | null };
/** repo = Repo des Issues; target = Repo, in dem gearbeitet wird, falls abweichend (Einrichtung einer neuen App) */
type Container = { name: string; repo: string; issue: number; phase: Phase; mode: string; running: boolean; startedAt: string; finishedAt: string; exitCode: number; target?: string };
/** init = Einrichtung einer neuen App (Issue im Steuer-Repo, Arbeit im neuen Repo) */
type Phase = "check" | "build" | "accept" | "init" | "spec" | "plan";
type Mode = "new" | "answer" | "change-request" | "retry" | "rework" | "unblocked" | "conflict";

const CONFIG_PATH = process.env.FACTORY_CONFIG ?? "/etc/software-factory/config.json";
const MARK = "<!-- software-factory:";
// Status eines Issues (Label factory:<status>) und die Spalte dazu auf dem Board
const STATUS: Record<string, { name: string; color: string; description: string }> = {
  new: { name: "Neu", color: "GRAY", description: "Angelegt, die Factory hat es noch nicht geprüft" },
  checking: { name: "In Prüfung", color: "BLUE", description: "Die Factory prüft Spec bzw. Bug-Beschreibung" },
  question: { name: "Rückfrage", color: "YELLOW", description: "Die Factory braucht eine Antwort von dir" },
  blocked: { name: "Wartet", color: "GRAY", description: "Wartet, bis eine Voraussetzung gemergt ist, und startet dann automatisch" },
  rejected: { name: "Abgelehnt", color: "RED", description: "So nicht baubar, die Spec muss überarbeitet werden" },
  approved: { name: "Freigegeben", color: "PURPLE", description: "Prüfung bestanden, wartet auf einen freien Platz" },
  working: { name: "In Arbeit", color: "ORANGE", description: "Architektur, Umsetzung, Tests" },
  accepting: { name: "Abnahme", color: "BLUE", description: "Ein unabhängiger Agent testet den Pull Request" },
  review: { name: "Review", color: "PINK", description: "PR und Vorschau sind bereit, du bist dran" },
  done: { name: "Fertig", color: "GREEN", description: "Gemergt" },
  failed: { name: "Fehlgeschlagen", color: "RED", description: "Technisch hängen geblieben, Kommentar startet neuen Versuch" },
};
const STEPS: Record<string, string> = { architecture: "Architektur", implementing: "Umsetzung", verifying: "Tests", setup: "Einrichtung" };
/** Labels, die jedes angebundene Repo braucht (wie scripts/add-repo.sh) */
/** Label für kleine Aufträge: Die Factory stellt keine Rückfragen und legt die Spec ohne Entwurfs-Freigabe an. */
export const FAST_LABEL = "klein";
export const FAST_SPEC_TEXT = `Schnellweg (Label \`${FAST_LABEL}\`): Das ist ein kleiner Auftrag. Stelle keine Rückfragen und poste keinen Entwurf zur Freigabe. Triff sinnvolle Annahmen, halte sie als Product Decisions in der Spec fest, lege die Spec direkt an (nur spec.md und features/INDEX.md, Push auf \`$FACTORY_DEFAULT_BRANCH\`) und melde spec-ready. Nur wenn der Auftrag ohne Antwort gar nicht umsetzbar ist, stelle genau eine Rückfrage.`;
const REPO_LABELS: [string, string, string][] = [
  ["factory", "5319E7", "Die Software Factory soll dieses Issue bearbeiten"],
  ["factory:new", "D4C5F9", "Factory: Neu, noch nicht geprüft"],
  ["factory:checking", "BFD4F2", "Factory: prüft Spec bzw. Bug-Beschreibung"],
  ["factory:question", "FBCA04", "Factory: Rückfrage, braucht eine Antwort von dir"],
  ["factory:blocked", "C5DEF5", "Factory: wartet, bis eine Voraussetzung gemergt ist"],
  ["factory:rejected", "B60205", "Factory: so nicht baubar, Spec überarbeiten"],
  ["factory:approved", "8250DF", "Factory: freigegeben, wartet auf freien Platz"],
  ["factory:working", "F9A03F", "Factory: in Arbeit (Architektur, Umsetzung, Tests)"],
  ["factory:accepting", "1D76DB", "Factory: unabhängige Abnahme läuft"],
  ["factory:review", "E99695", "Factory: PR bereit, du bist dran"],
  ["factory:done", "0E8A16", "Factory: gemergt"],
  ["factory:failed", "D93F0B", "Factory: technisch hängen geblieben"],
  [FAST_LABEL, "C5DEF5", "Factory: Schnellweg für kleine Änderungen (keine Rückfragen, keine Spec-Freigabe)"],
  ["preview", "0E8A16", "Factory: Vorschau von main starten, solange dieses Issue offen ist"],
  ["preview-main", "0E8A16", "Factory: Vorschau von main (Produktiv) starten, solange dieses Issue offen ist"],
];
const NEW_APP_LABEL: [string, string, string] = ["new-app", "0E8A16", "Factory: neue App anlegen und einrichten"];
const DEFAULT_TOPIC = "factory-app";
// Alte Labels (vor dem neuen Status-Modell) → neue
const LEGACY: Record<string, string> = {
  queued: "new", triage: "checking", investigating: "working", implementing: "working",
  verifying: "working", pr: "review", waiting: "question",
};
let CONTAINER_UID = 1001; // Nutzer im Job-Image, wird beim Start aus dem Image gelesen
/** GitHub-Login, unter dem die Factory kommentiert. Nur Marker dieses Logins zählen als Factory-Zustand. */
let FACTORY_LOGIN = "";
export const setFactoryLogin = (login: string) => { FACTORY_LOGIN = login; };

function log(event: string, data: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ t: new Date().toISOString(), event, ...data }));
}

export function loadConfig(path = CONFIG_PATH): Config {
  const c = JSON.parse(readFileSync(path, "utf8"));
  return {
    label: "factory", maxParallel: 2, model: "opus", workflow: "starter-kit", pollSeconds: 20,
    jobTimeoutMinutes: 90, image: "software-factory-job:latest", dataDir: "/var/lib/software-factory",
    containerMemory: "3g", maxReworks: 2, ...c,
  };
}

// Für Befehle, die Projektdateien auswerten (docker compose setzt ${VAR} aus der Umgebung ein): nur das Nötigste,
// damit eine docker-compose.yml aus einem PR keine Geheimnisse des Runners (Claude-Token, Webhook-Secret) auslesen kann.
const CLEAN_ENV_KEYS = ["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONFIG", "XDG_RUNTIME_DIR", "LANG", "TZ"];
export function cleanEnv(src: Record<string, string | undefined>, extra: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of CLEAN_ENV_KEYS) if (src[k]) out[k] = src[k]!;
  return { ...out, ...extra };
}

async function run(cmd: string[], opts: { input?: string; env?: Record<string, string>; timeoutMs?: number; clean?: boolean } = {}): Promise<string> {
  const proc = Bun.spawn(cmd, {
    stdin: opts.input !== undefined ? new Blob([opts.input]) : "ignore",
    stdout: "pipe", stderr: "pipe",
    env: opts.clean ? cleanEnv(process.env, opts.env) : { ...process.env, ...opts.env },
  });
  // Kein Aufruf darf den Runner dauerhaft blockieren
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; proc.kill(); }, opts.timeoutMs ?? 5 * 60_000);
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
  ]).finally(() => clearTimeout(timer));
  if (timedOut) throw new Error(`${cmd.slice(0, 3).join(" ")}: Zeitlimit überschritten`);
  if (code !== 0) throw new Error(`${cmd.slice(0, 3).join(" ")}: ${err.trim() || out.trim()}`);
  return out;
}
const gh = (args: string[], input?: string) => run(["gh", ...args], { input });
const docker = (args: string[], env?: Record<string, string>, timeoutMs?: number) => run(["docker", ...args], { env, timeoutMs });
const compose = (args: string[], env: Record<string, string>, timeoutMs?: number) => run(["docker", "compose", ...args], { env, timeoutMs, clean: true });

const RESERVED_ENV = /^(APP_PORT|COMPOSE_.*|DOCKER_.*|PATH|HOME)$/;
/** Umgebungsvariablen für die Vorschau eines Repos aus preview.env ("*" für alle, dann das Repo). */
export function previewEnv(cfg: Config, repo: string, stored: Record<string, Record<string, string>> = readStoredEnv(cfg)): Record<string, string> {
  const all = cfg.preview?.env ?? {};
  const pick = (m: Record<string, Record<string, string>>) => m[Object.keys(m).find((k) => k.toLowerCase() === repo.toLowerCase()) ?? ""] ?? {};
  // Reihenfolge: config "*" → config Repo → im Dashboard gesetzt (gewinnt)
  const merged = { ...(all["*"] ?? {}), ...pick(all), ...pick(stored) };
  return Object.fromEntries(Object.entries(merged)
    .filter(([k, v]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && !RESERVED_ENV.test(k) && typeof v === "string"));
}
export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Im Dashboard gesetzte Werte: nur auf der VM, Datei nur für den Runner lesbar. */
const storedEnvFile = (cfg: Config) => join(cfg.dataDir, "preview-env.json");
export function readStoredEnv(cfg: Config): Record<string, Record<string, string>> {
  try { return JSON.parse(readFileSync(storedEnvFile(cfg), "utf8")); } catch { return {}; }
}
function writeStoredEnv(cfg: Config, data: Record<string, Record<string, string>>) {
  mkdirSync(cfg.dataDir, { recursive: true });
  const file = storedEnvFile(cfg);
  writeFileSync(file + ".tmp", JSON.stringify(data, null, 2), { mode: 0o600 });
  renameSync(file + ".tmp", file);
}
/** Formular des Dashboards anwenden: v:NAME = neuer Wert (leer = unverändert), del:NAME = entfernen, new:name/new:value. */
export function applyEnvForm(current: Record<string, string>, form: [string, string][]): { values: Record<string, string>; error?: string } {
  const values = { ...current };
  const get = (k: string) => form.find(([x]) => x === k)?.[1] ?? "";
  for (const [k, v] of form) {
    if (k.startsWith("v:")) { const name = k.slice(2); if (ENV_NAME.test(name) && !RESERVED_ENV.test(name) && v !== "") values[name] = v; }
  }
  for (const [k] of form) if (k.startsWith("del:")) delete values[k.slice(4)];
  const newName = get("new:name").trim();
  if (newName) {
    if (!ENV_NAME.test(newName) || RESERVED_ENV.test(newName)) return { values: current, error: `Ungültiger Name: ${newName}` };
    values[newName] = get("new:value");
  }
  return { values };
}

/** Passwort-Hash wie die Bibliothek der App ihn prüft. werkzeug = generate_password_hash(pw, method="scrypt"). */
export async function hashPassword(format: HashFormat, password: string): Promise<string> {
  if (format === "werkzeug") {
    const ABC = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    const salt = Array.from({ length: 16 }, () => ABC[randomInt(ABC.length)]).join("");
    const [n, r, p] = [32768, 8, 1];
    const key = await new Promise<Buffer>((ok, fail) =>
      scryptCb(password, salt, 64, { N: n, r, p, maxmem: 132 * n * r * p }, (e, k) => e ? fail(e) : ok(k)));
    return `scrypt:${n}:${r}:${p}$${salt}$${key.toString("hex")}`;
  }
  const bun = (globalThis as any).Bun;
  if (!bun?.password) throw new Error(`${format} braucht Bun`);
  return bun.password.hash(password, { algorithm: format === "bcrypt" ? "bcrypt" : "argon2id" });
}

/** pw:NAME aus dem Formular in v:NAME = Hash umwandeln (Format aus .env.example). Das Passwort selbst wird verworfen. */
export async function hashFormPasswords(form: [string, string][], vars: { name: string; hash?: HashFormat }[]): Promise<{ form: [string, string][]; error?: string }> {
  const rest: [string, string][] = [];
  const hashed: [string, string][] = [];
  for (const [k, v] of form) {
    if (!k.startsWith("pw:")) { rest.push([k, v]); continue; }
    if (!v) continue;
    const name = k.slice(3);
    const format = vars.find((x) => x.name === name)?.hash ?? envKind(name).hash;
    if (!format) return { form, error: `${name} ist kein Passwort-Hash` };
    if (v.length < 8) return { form, error: `Passwort für ${name} ist zu kurz (mindestens 8 Zeichen)` };
    hashed.push([`v:${name}`, await hashPassword(format, v)]);
  }
  // Ans Ende: Ein eingegebenes Passwort hat Vorrang vor einem gleichzeitig eingetragenen Hash
  return { form: [...rest, ...hashed] };
}

/** Kurzer Fingerabdruck, damit geänderte Werte die Vorschau neu starten (ohne die Werte selbst im Label). */
export const previewEnvHash = (env: Record<string, string>) =>
  Object.keys(env).length ? createHash("sha256").update(JSON.stringify(Object.entries(env).sort())).digest("hex").slice(0, 12) : "";

// ---------- Dateien aus Job-Ordnern ----------
// Der Container kann in seinem Job-Ordner beliebige Dateien anlegen, auch Symlinks auf Dateien des Servers.
// Der Runner läuft als root: Er liest und schreibt dort deshalb nur normale Dateien und folgt keinen Links.

/** Liest eine normale Datei (keine Symlinks, keine Geräte oder Pipes). Bei großen Dateien das Ende. */
export function readJobFile(path: string, maxBytes = 1_000_000): string | null {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return null; }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    const len = Math.min(st.size, maxBytes);
    const start = st.size - len;
    const buf = Buffer.alloc(len);
    let off = 0;
    while (off < len) {
      const n = readSync(fd, buf, off, len - off, start + off);
      if (n <= 0) break;
      off += n;
    }
    return buf.subarray(0, off).toString("utf8");
  } finally { closeSync(fd); }
}

/** Legt eine Datei neu an (ein vorhandener Link wird entfernt, nicht verfolgt) und übergibt sie dem Container-Nutzer. */
export function writeJobFile(path: string, content: string, uid = CONTAINER_UID, gid = uid) {
  rmSync(path, { force: true });
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
  try { writeSync(fd, content); fchownSync(fd, uid, gid); } finally { closeSync(fd); }
}

const readJobJson = (path: string, maxBytes = 200_000): any => {
  try { return JSON.parse(readJobFile(path, maxBytes) ?? ""); } catch { return null; }
};

/** Entfernt Zugangsdaten aus Texten, bevor sie öffentlich in GitHub landen. */
export function redact(text: string): string {
  return text
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, "[Zugangsdaten entfernt]")
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "[Zugangsdaten entfernt]")
    .replace(/(CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY|GH_TOKEN|GITHUB_TOKEN)=\S+/g, "$1=[entfernt]");
}

// ---------- Dauerhafter Zustand pro Issue (nur für den Runner) ----------

/** limitResume: Der letzte Lauf wurde wegen des Nutzungslimits angehalten und zählt beim Weitermachen nicht als verloren. */
/** approved: Mensch hat per Kommentar freigegeben, die Factory mergt sobald möglich (auch nach einer Konfliktlösung).
 *  conflictFor/conflictFixes: Stand, für den zuletzt eine Konfliktlösung gestartet wurde, und wie oft. */
type IssueState = { lostRetries?: number; target?: string; limitResume?: boolean; unblockedFor?: string;
  approved?: boolean; conflictFor?: string; conflictFixes?: number; conflictGivenUp?: boolean;
  /** Kommentar mit dem Live-Arbeitsstand (Id), Start des Laufs, abgeschlossen */ progressId?: number; progressStart?: number; progressDone?: boolean;
  /** Neuester Kommentar, den der Bau-Agent im Prompt gesehen hat: Spätere Kommentare von Menschen sind noch nicht berücksichtigt */ seenAt?: string };
const stateFile = (cfg: Config, repo: string, n: number) => join(cfg.dataDir, "state", `${repo.replace("/", "__")}__${n}.json`);
function getState(cfg: Config, repo: string, n: number): IssueState {
  try { return JSON.parse(readFileSync(stateFile(cfg, repo, n), "utf8")); } catch { return {}; }
}
function setState(cfg: Config, repo: string, n: number, s: IssueState) {
  mkdirSync(join(cfg.dataDir, "state"), { recursive: true });
  writeFileSync(stateFile(cfg, repo, n), JSON.stringify(s));
}

// ---------- Nutzungslimit von Claude ----------
// Endet ein Lauf am Nutzungslimit, pausiert die Factory alle neuen Läufe bis zum Reset
// und setzt die betroffenen Issues danach automatisch fort (ohne Kommentar des Menschen).

const LIMIT_PATTERN = /usage limit|limit reached|hit your (usage |session |weekly )?limit|out of (extra )?usage|usage_limit/i;
const LIMIT_FALLBACK_MINUTES = 30;
const LIMIT_BUFFER_MS = 2 * 60_000;

/** Versatz einer Zeitzone zu UTC (ms) zum Zeitpunkt `at`. */
function tzOffset(at: number, timeZone: string): number {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(at)).map((p) => [p.type, p.value]));
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return asUtc - Math.floor(at / 1000) * 1000;
}

/** Erkennt eine Limit-Meldung von Claude Code und liefert den Zeitpunkt, ab dem es weitergehen kann (ms), sonst null.
 *  Versteht „…limit reached|1767225600“ (Unix-Zeit) und „resets 3pm (Europe/Berlin)“ bzw. „resets at 15:30“. */
export function limitReset(text: string, now: number, defaultTz = "Europe/Berlin"): number | null {
  if (!LIMIT_PATTERN.test(text)) return null;
  const epoch = text.match(/limit[^|\n]{0,40}\|\s*(\d{10})\b/i)?.[1];
  if (epoch) return Math.max(now, Number(epoch) * 1000) + LIMIT_BUFFER_MS;
  const m = text.match(/resets?\s+(?:on\s+)?(?:(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2}),?\s+)?(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([A-Za-z_]+\/[A-Za-z_\/]+|UTC)\))?/i);
  if (m) {
    const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
    let hour = Number(m[3]) % 24;
    const minute = Number(m[4] ?? 0);
    if (m[5]) { hour = hour % 12 + (m[5].toLowerCase() === "pm" ? 12 : 0); }
    const tz = m[6] ?? defaultTz;
    try {
      const local = new Date(now + tzOffset(now, tz));
      const at = (y: number, mo: number, d: number) => { const g = Date.UTC(y, mo, d, hour, minute); return g - tzOffset(g, tz); };
      if (m[1]) {
        // Wöchentliches Limit mit Datum, z. B. „resets Dec 9, 3pm“
        const mo = months.indexOf(m[1].toLowerCase());
        for (const y of [local.getUTCFullYear(), local.getUTCFullYear() + 1]) {
          const t = at(y, mo, Number(m[2]));
          if (t > now) return t + LIMIT_BUFFER_MS;
        }
      } else {
        // Heute zur genannten Uhrzeit; liegt das in der Vergangenheit, morgen
        for (let day = 0; day <= 1; day++) {
          const t = at(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + day);
          if (t > now) return t + LIMIT_BUFFER_MS;
        }
      }
    } catch { /* unbekannte Zeitzone: Rückfall unten */ }
  }
  return now + LIMIT_FALLBACK_MINUTES * 60_000;
}

const limitFile = (cfg: Config) => join(cfg.dataDir, "limit-until");
function pausedUntil(cfg: Config): number {
  try { const t = Date.parse(readFileSync(limitFile(cfg), "utf8").trim()); return Number.isFinite(t) ? t : 0; } catch { return 0; }
}
function pauseUntil(cfg: Config, at: number) {
  if (at > pausedUntil(cfg)) writeFileSync(limitFile(cfg), new Date(at).toISOString());
}
const clock = (cfg: Config, at: number) =>
  new Intl.DateTimeFormat("de-DE", { timeZone: cfg.timeZone ?? "Europe/Berlin", weekday: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(at));

// ---------- GitHub ----------

const stageOf = (issue: { labels: { name: string }[] }) =>
  issue.labels.map((l) => l.name).find((n) => n.startsWith("factory:"))?.slice("factory:".length);

async function setStage(repo: string, issue: Issue, stage: string) {
  const args = ["issue", "edit", String(issue.number), "-R", repo, "--add-label", `factory:${stage}`];
  for (const l of issue.labels) if (l.name.startsWith("factory:") && l.name !== `factory:${stage}`) args.push("--remove-label", l.name);
  await gh(args);
  issue.labels = issue.labels.filter((l) => !l.name.startsWith("factory:")).concat({ name: `factory:${stage}` });
}

async function comment(repo: string, n: number, stage: string, text: string) {
  await gh(["issue", "comment", String(n), "-R", repo, "--body-file", "-"], `${MARK}${stage} -->\n${text}`);
}

/** Wer hat geantwortet? Bei 👍-Antworten (von der Factory im Namen der Person geschrieben) die Person selbst. */
const loginOf = (c: Comment) => {
  const login = c.author?.login ?? "";
  const proxy = login && login === FACTORY_LOGIN ? c.body.match(/<!-- software-factory-proxy: ([A-Za-z0-9-]+) -->/)?.[1] : undefined;
  return proxy ?? login;
};
/** Kommentar der Factory selbst: Marker zählen nur, wenn sie vom Login der Factory stammen. */
export const isFactoryComment = (c: Comment) => !!FACTORY_LOGIN && loginOf(c) === FACTORY_LOGIN && c.body.includes(MARK);
/** Darf diese Person der Factory antworten oder Änderungen wünschen? */
export const isTrusted = (cfg: Config, login: string) =>
  !!login && (login === FACTORY_LOGIN || (cfg.allowedUsers ?? []).some((u) => u.toLowerCase() === login.toLowerCase()));

/** Letzter Kommentar der Factory: Status und Phase aus dem Marker. */
export function lastFactoryMarker(issue: Issue): { status: string; phase?: Phase } | null {
  for (let i = issue.comments.length - 1; i >= 0; i--) {
    if (!isFactoryComment(issue.comments[i])) continue;
    const m = issue.comments[i].body.match(/<!-- software-factory:(\w+)(?::(\w+))? -->/);
    if (m) return { status: m[1], phase: m[2] as Phase | undefined };
  }
  return null;
}

/** Kommentare berechtigter Menschen, die nach dem letzten Bau-Lauf kamen und deshalb nicht im Prompt des Agenten standen.
 *  Beispiel: Ergänzung, während PR oder Abnahme noch liefen. Sie liegen vor dem Review-Kommentar der Factory, zählen also nicht als „Antwort“. */
export function missedComments(cfg: Config, issue: Issue, seenAt?: string): Comment[] {
  if (!seenAt) return [];
  const seen = Date.parse(seenAt);
  return issue.comments.filter((c) => !c.body.includes(MARK) && !c.body.includes(PROGRESS_MARK) && Date.parse(c.createdAt) > seen && isTrusted(cfg, loginOf(c)));
}
/** Neuester Kommentar im Verlauf (für seenAt). */
export const newestCommentAt = (issue: Issue): string | undefined =>
  issue.comments.map((c) => c.createdAt).filter(Boolean).sort().at(-1);

/** Wie oft die Abnahme seit der letzten Freigabe bzw. dem letzten Review zurückgegeben hat. */
export function reworksSinceApproval(issue: Issue): number {
  let n = 0;
  for (const c of issue.comments.filter(isFactoryComment)) {
    if (c.body.includes(`${MARK}approved:`) || c.body.includes(`${MARK}review:`)) n = 0;
    else if (c.body.includes(`${MARK}rework:`)) n++;
  }
  return n;
}

/** Kommentare berechtigter Menschen nach dem letzten Kommentar der Factory. */
export function humanCommentsSinceFactory(cfg: Config, issue: Issue): Comment[] {
  let last = -1;
  issue.comments.forEach((c, i) => { if (isFactoryComment(c)) last = i; });
  return issue.comments.slice(last + 1).filter((c) => !c.body.includes(MARK) && !c.body.includes(PROGRESS_MARK) && isTrusted(cfg, loginOf(c)));
}

async function findPr(repo: string, n: number, state: "open" | "merged" | "all") {
  const prs = JSON.parse(await gh(["pr", "list", "-R", repo, "--head", `factory/${n}`, "--state", state, "--json", "number,url,state"]));
  return prs[0] as { number: number; url: string; state: string } | undefined;
}

// ---------- Organisations-Modus: Repos automatisch finden und anbinden ----------

const preparedRepos = new Set<string>();
let discovered: { at: number; repos: string[]; ok?: boolean } = { at: 0, repos: [] };

/** Labels anlegen und mit dem Board verknüpfen. Einmal pro Repo und Runner-Start. */
async function ensureRepo(cfg: Config, repo: string, extraLabels: [string, string, string][] = []) {
  if (preparedRepos.has(repo)) return;
  for (const [name, color, description] of [...REPO_LABELS, ...extraLabels]) {
    await gh(["label", "create", name, "-R", repo, "--color", color, "--description", description, "--force"]);
  }
  if (cfg.project) {
    await gh(["project", "link", String(cfg.project.number), "--owner", cfg.project.owner, "--repo", repo]).catch(() => {});
  }
  preparedRepos.add(repo);
  log("repo:prepared", { repo });
}

/** Alle Repos, die die Factory bearbeitet: feste Liste plus (im Organisations-Modus) alle Repos mit dem Topic. */
export function effectiveRepos(cfg: Config, found: string[]): string[] {
  const all = [...(cfg.repos ?? []), ...found].filter((r) => r && r !== "DEIN-GITHUB-NAME/dein-repo" && r !== cfg.hub?.repo);
  return [...new Set(all.map((r) => r.trim()))];
}

async function discoverRepos(cfg: Config): Promise<string[]> {
  if (!cfg.org) return [];
  if (Date.now() - discovered.at < 5 * 60_000) return discovered.repos;
  try {
    const list = JSON.parse(await gh(["repo", "list", cfg.org.name, "--topic", cfg.org.topic ?? DEFAULT_TOPIC,
      "--no-archived", "--json", "nameWithOwner", "--limit", "500"])) as { nameWithOwner: string }[];
    const repos = list.map((r) => r.nameWithOwner);
    const fresh = repos.filter((r) => !discovered.repos.includes(r));
    for (const r of fresh) preparedRepos.delete(r); // neu (oder neu angelegt): Labels und Board erneut sicherstellen
    discovered = { at: Date.now(), repos, ok: true };
    if (fresh.length) log("org:repos", { org: cfg.org.name, new: fresh, total: repos.length });
  } catch (e) {
    log("org:error", { org: cfg.org.name, error: String(e) });
    discovered.ok = false;
  }
  return discovered.repos;
}

/** Repo-Name aus dem Titel eines „Neue App"-Issues, z. B. „Neue App: Einkaufsliste für Familie" → „einkaufsliste-fuer-familie".
 *  Eine Zeile `Repo: name` im Text hat Vorrang. */
export function appRepoName(title: string, body = ""): string | null {
  const explicit = body.match(/^\s*Repo:\s*([A-Za-z0-9._-]+)\s*$/m)?.[1];
  const raw = explicit ?? title.replace(/^\s*(neue\s+app|new\s+app)\s*[:\-–]\s*/i, "");
  const slug = raw.toLowerCase()
    .replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/ß/g, "ss")
    .normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9._-]+/g, "-").replace(/-{2,}/g, "-").replace(/^[-._]+|[-._]+$/g, "").slice(0, 50).replace(/[-._]+$/, "");
  return slug.length >= 2 ? slug : null;
}

// ---------- Board (GitHub Projects, optional) ----------
// Spalten = Standardfeld "Status" des Boards. Zusatzfeld "Schritt" zeigt bei "In Arbeit" den genauen Schritt.

type BoardField = { id: string; options: Record<string, string> };
let board: { id: string; status: BoardField; step: BoardField } | null = null;
const boardItems = new Map<string, { itemId: string; key?: string }>();

async function fieldList(owner: string, number: number) {
  return JSON.parse(await gh(["project", "field-list", String(number), "--owner", owner, "--format", "json"])).fields as any[];
}
const toField = (f: any): BoardField => ({ id: f.id, options: Object.fromEntries((f.options ?? []).map((o: any) => [o.name, o.id])) });

async function initBoard(cfg: Config) {
  if (!cfg.project) return;
  const { owner, number } = cfg.project;
  try {
    const project = JSON.parse(await gh(["project", "view", String(number), "--owner", owner, "--format", "json"]));
    let fields = await fieldList(owner, number);

    // Spalten im Standardfeld "Status" einrichten (ersetzt Todo / In Progress / Done)
    const status = fields.find((f) => f.name === "Status");
    const have = new Set((status?.options ?? []).map((o: any) => o.name));
    if (status && Object.values(STATUS).some((s) => !have.has(s.name))) {
      const options = Object.values(STATUS).map((s) => `{name: ${JSON.stringify(s.name)}, color: ${s.color}, description: ${JSON.stringify(s.description)}}`).join(", ");
      await gh(["api", "graphql", "-f", `query=mutation { updateProjectV2Field(input: {fieldId: "${status.id}", singleSelectOptions: [${options}]}) { clientMutationId } }`]);
      log("board:columns", { columns: Object.values(STATUS).map((s) => s.name) });
    }
    if (!fields.find((f) => f.name === "Schritt")) {
      await gh(["project", "field-create", String(number), "--owner", owner, "--name", "Schritt",
        "--data-type", "SINGLE_SELECT", "--single-select-options", Object.values(STEPS).join(",")]);
    }
    // Altes Zusatzfeld aus der ersten Version entfernen
    const legacy = fields.find((f) => f.name === "Factory");
    if (legacy) await gh(["project", "field-delete", "--id", legacy.id]);

    fields = await fieldList(owner, number);
    board = { id: project.id, status: toField(fields.find((f) => f.name === "Status")), step: toField(fields.find((f) => f.name === "Schritt")) };
    log("board:ready", { project: project.title });
  } catch (e) {
    log("board:error", { error: String(e) });
  }
}

async function syncBoard(cfg: Config, url: string, status: string, step?: string) {
  if (!board || !cfg.project) return;
  const optionId = board.status.options[STATUS[status]?.name];
  if (!optionId) return;
  const key = `${status}:${step ?? ""}`;
  let entry = boardItems.get(url);
  if (entry?.key === key) return;
  try {
    if (!entry) {
      const item = JSON.parse(await gh(["project", "item-add", String(cfg.project.number), "--owner", cfg.project.owner, "--url", url, "--format", "json"]));
      entry = { itemId: item.id };
      boardItems.set(url, entry);
    }
    await gh(["project", "item-edit", "--id", entry.itemId, "--project-id", board.id, "--field-id", board.status.id, "--single-select-option-id", optionId]);
    const stepId = status === "working" && step ? board.step.options[STEPS[step]] : undefined;
    if (stepId) await gh(["project", "item-edit", "--id", entry.itemId, "--project-id", board.id, "--field-id", board.step.id, "--single-select-option-id", stepId]);
    else await gh(["project", "item-edit", "--id", entry.itemId, "--project-id", board.id, "--field-id", board.step.id, "--clear"]);
    entry.key = key;
  } catch (e) {
    log("board:sync-error", { url, error: String(e) });
  }
}

// ---------- Jobs ----------

const containerName = (repo: string, n: number) => `sf-${repo.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase()}-${n}`;
const jobDir = (cfg: Config, repo: string, n: number) => join(cfg.dataDir, "jobs", `${repo.replace("/", "__")}__${n}`);
const scenarioDir = (cfg: Config, repo: string, n: number) => join(cfg.dataDir, "scenarios", `${repo.replace("/", "__")}__${n}`);
const agentLimits = (cfg: Config) => ["--memory", cfg.containerMemory, "--memory-swap", cfg.containerMemory, "--pids-limit", "4096", "--shm-size", "1g"];

async function listContainers(): Promise<Container[]> {
  const names = (await docker(["ps", "-a", "--filter", "label=software-factory=1", "--format", "{{.Names}}"])).split("\n").filter(Boolean);
  const result: Container[] = [];
  for (const name of names) {
    const info = JSON.parse(await docker(["inspect", name]))[0];
    result.push({
      name, repo: info.Config.Labels["sf.repo"], issue: Number(info.Config.Labels["sf.issue"]),
      phase: (info.Config.Labels["sf.phase"] ?? "build") as Phase,
      mode: info.Config.Labels["sf.mode"] ?? "new",
      finishedAt: info.State.FinishedAt,
      running: info.State.Running, startedAt: info.State.StartedAt, exitCode: info.State.ExitCode,
      target: info.Config.Labels["sf.target"] || undefined,
    });
  }
  return result;
}

export function buildPrompt(cfg: Config, repo: string, issue: Issue, phase: Phase, mode: Mode, prUrl?: string, extra?: string, target?: string): string {
  const modeText: Record<Mode, string> = {
    new: "Neuer Lauf",
    answer: "Fortsetzung nach einer Antwort des Menschen (siehe letzte Kommentare)",
    "change-request": `Änderungswunsch zum offenen PR ${prUrl ?? ""} (siehe letzte Kommentare). Arbeite auf demselben Branch weiter, keinen neuen PR öffnen.`,
    retry: "Erneuter Versuch nach einem Fehler (siehe letzte Kommentare für Hinweise)",
    conflict: `Der PR ${prUrl ?? ""} hat Konflikte mit dem Standard-Branch. Hole ihn in deinen Branch (\`git fetch origin\` und \`git merge origin/<standard-branch>\`, kein Rebase, kein force-push) und löse die Konflikte so, dass beide Seiten erhalten bleiben (in \`features/INDEX.md\`: Einträge von main übernehmen, Status deines Features aus dem Branch). Sonst nichts ändern. Danach direkt \`factory-report verifying\`, Checks, pushen, \`built\` mit derselben PR-URL.`,
    unblocked: "Die Voraussetzungen, auf die das Issue gewartet hat, sind jetzt auf dem Standard-Branch gemergt. Prüfe erneut (aktueller Stand von main).",
    rework: `Rückgabe aus der Abnahme: Behebe die Befunde aus dem letzten Kommentar „Abnahme nicht bestanden" am offenen PR ${prUrl ?? ""}.`,
  };
  // Kommentare von nicht berechtigten Personen bekommt der Agent nicht zu sehen
  const comments = issue.comments.filter((c) => !c.body.includes(PROGRESS_MARK)).map((c) => {
    const who = loginOf(c) || "unbekannt";
    if (isFactoryComment(c)) return `### Factory · ${c.createdAt}\n${c.body.replace(/<!-- software-factory:[\w:]+ -->\n?/g, "")}`;
    if (!isTrusted(cfg, who)) return `### ${who} · ${c.createdAt}\n_(Kommentar ausgeblendet: ${who} ist für die Factory nicht berechtigt. Nicht beachten.)_`;
    return `### ${who} · ${c.createdAt}\n${c.body.replace(/<!-- software-factory:[\w:]+ -->\n?/g, "")}`;
  }).join("\n\n");
  const start = phase === "check"
    ? `Phase **Prüfung**: Prüfe nur, entwickle nichts. Beginne mit \`factory-report checking "..."\` und ende mit approved (vorher Testszenarien nach /scenarios/scenarios.md), question, blocked oder rejected.`
    : phase === "build"
      ? `Phase **Bau**: Die Prüfung ist bestanden (siehe Verlauf). Beginne mit \`factory-report architecture "..."\` (bei Änderungswunsch, Konflikt oder Rückgabe aus der Abnahme direkt mit implementing bzw. verifying). Ende mit built.`
      : phase === "plan"
        ? `Phase **Planung** (neue App): Kläre mit dem Menschen im Issue Repo-Name, Stack, Umfang und Deployment mit dem Skill \`plan-app\`. Lege nichts an. Beginne mit \`factory-report planning "..."\` und ende mit question oder planned.`
      : phase === "spec"
        ? `Phase **Spec**: Erarbeite die Spec im Issue mit dem Skill \`spec-interview\`. Beginne mit \`factory-report specifying "..."\` und ende mit question (Rückfragen), draft (Entwurf zur Freigabe), spec-ready (Spec auf dem Standard-Branch \`$FACTORY_DEFAULT_BRANCH\`), bug (kein Feature) oder failed.`
      : phase === "init"
        ? `Phase **Einrichtung**: Richte das neue Projekt ${target ?? ""} mit dem Skill \`setup\` ein. Beginne mit \`factory-report setup "..."\` und ende mit ready, question oder failed.`
        : `Phase **Abnahme**: Du bist der unabhängige Prüfer für den PR ${prUrl ?? ""}. Ende mit accepted, rework oder (nur in der letzten Runde) unresolved.`;
  const phaseName: Record<Phase, string> = { check: "Prüfung", build: "Bau", accept: "Abnahme", init: "Einrichtung", spec: "Spec", plan: "Planung" };
  return [
    `# Auftrag`,
    ...(phase === "init"
      ? [`- Neues Repo: ${target} (liegt unter /work/repo, Branch main)`, `- Auftrag im Steuer-Repo: ${repo}, Issue #${issue.number} (${issue.url})`]
      : [`- Repo: ${repo}`, `- Issue: #${issue.number} (${issue.url})`, `- Branch: ${phase === "spec" ? "main (nur die Spec-Dateien)" : `factory/${issue.number}`}`]),
    `- Workflow: ${cfg.workflow} (Beschreibung: /factory/workflows/${cfg.workflow}/workflow.md)`,
    `- Phase: ${phaseName[phase]}`,
    `- Modus: ${modeText[mode]}`,
    ...(extra ? [`- ${extra}`] : []),
    ``, `## Issue: ${issue.title}`, ``, issue.body || "_(kein Text)_",
    ``, `## Verlauf`, ``, comments || "_(keine Kommentare)_",
    ``, `Folge dem Factory-Playbook aus deinem System-Prompt. ${start}`,
  ].join("\n");
}

/** Job-Image für ein Repo: Standard-Image oder, falls das Repo .factory/Dockerfile hat, ein darauf aufbauendes eigenes. */
async function imageFor(cfg: Config, repo: string): Promise<string> {
  let file: { sha: string; content: string };
  try { file = JSON.parse(await gh(["api", `repos/${repo}/contents/.factory/Dockerfile`])); } catch { return cfg.image; }
  const base = (await docker(["image", "inspect", cfg.image, "--format", "{{.Id}}"])).trim().replace("sha256:", "").slice(0, 12);
  const tag = `sf-job-${repo.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase()}:${file.sha.slice(0, 12)}-${base}`;
  const exists = await docker(["image", "inspect", tag]).then(() => true).catch(() => false);
  if (!exists) {
    const dir = join(cfg.dataDir, "images", repo.replace("/", "__"));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "Dockerfile"), Buffer.from(file.content, "base64").toString("utf8"));
    log("image:building", { repo, tag });
    await docker(["build", "-q", "-t", tag, dir], undefined, 45 * 60_000);
    log("image:built", { repo, tag });
  }
  return tag;
}

async function launch(cfg: Config, repo: string, issue: Issue, phase: Phase, mode: Mode, prUrl?: string, extra?: string, target?: string) {
  const name = containerName(repo, issue.number);
  const dir = jobDir(cfg, repo, issue.number);
  mkdirSync(dir, { recursive: true });
  chownSync(dir, CONTAINER_UID, CONTAINER_UID);
  for (const f of ["status.json", "verify.json", "verify.md", "claude.jsonl", "claude.err"]) rmSync(join(dir, f), { force: true }); // auch das Protokoll des Vorlaufs: sonst zeigt der Live-Arbeitsstand dessen Schritte
  writeJobFile(join(dir, "prompt.md"), buildPrompt(cfg, repo, issue, phase, mode, prUrl, extra, target));
  const st = getState(cfg, repo, issue.number);
  if (st.limitResume) setState(cfg, repo, issue.number, { ...st, limitResume: false });
  // Vermerken, bis zu welchem Kommentar der Bau-Agent alles gesehen hat (spätere Ergänzungen holt das Review nach)
  if (phase === "build" && !target) setState(cfg, repo, issue.number, { ...getState(cfg, repo, issue.number), seenAt: newestCommentAt(issue) ?? new Date().toISOString() });

  if ((phase === "check" || phase === "spec") && !issue.comments.some((c) => isFactoryComment(c) && c.body.includes(`${MARK}claimed`))) {
    await comment(repo, issue.number, "claimed",
      `🏭 Die Factory hat das Issue übernommen und prüft es jetzt. Den Fortschritt siehst du am Status (Label bzw. Board).`);
  }
  const status = phase === "check" || phase === "spec" || phase === "plan" ? "checking" : phase === "accept" ? "accepting" : "working";
  // Testszenarien liegen außerhalb des Repos: Prüfung schreibt sie, Abnahme liest sie, der Bau sieht sie nie
  const scen = scenarioDir(cfg, repo, issue.number);
  mkdirSync(scen, { recursive: true });
  chownSync(scen, CONTAINER_UID, CONTAINER_UID);
  const scenarioMount = phase === "check" ? ["-v", `${scen}:/scenarios`] : phase === "accept" ? ["-v", `${scen}:/scenarios:ro`] : [];
  await setStage(repo, issue, status);
  await syncBoard(cfg, issue.url, status, phase === "init" ? "setup" : undefined);

  const ghToken = (await gh(["auth", "token"])).trim();
  const authVar = process.env.CLAUDE_CODE_OAUTH_TOKEN ? "CLAUDE_CODE_OAUTH_TOKEN" : "ANTHROPIC_API_KEY";
  // Einrichtung: Issue (und Rückmeldungen) im Steuer-Repo, Arbeit direkt auf main des neuen Repos
  const targetEnv = target ? ["-e", `TARGET_REPO=${target}`, "--label", `sf.target=${target}`] : [];
  await docker(["rm", "-f", name]).catch(() => {});
  await docker([
    "run", "-d", "--name", name,
    "--label", "software-factory=1", "--label", `sf.repo=${repo}`, "--label", `sf.issue=${issue.number}`, "--label", `sf.phase=${phase}`, "--label", `sf.mode=${mode}`,
    ...agentLimits(cfg),
    "-e", `REPO=${repo}`, "-e", `ISSUE=${issue.number}`, "-e", `BRANCH=${target ? "main" : phase === "spec" ? stagingOf(repo) ?? "main" : `factory/${issue.number}`}`, // Specs gehen wie Features in den Sammel-Branch,
    "-e", `MODEL=${cfg.model}`, "-e", `WORKFLOW=${cfg.workflow}`, "-e", `PHASE=${phase}`, ...targetEnv,
    ...(!target && stagingOf(repo) ? ["-e", `STAGING_BRANCH=${stagingOf(repo)}`] : []), // Feature-PRs gehen in den Sammel-Branch
    "-e", "GH_TOKEN", "-e", authVar, // Werte kommen aus der Umgebung, nicht aus der Kommandozeile
    "-v", `${dir}:/work`, ...scenarioMount,
    target ? cfg.image : await imageFor(cfg, repo),
  ], { GH_TOKEN: ghToken });
  log("job:started", { repo, issue: issue.number, phase, mode, container: name, ...(target ? { target } : {}) });
}

/** Stellt einen Factory-PR auf den Sammel-Branch um, falls er gegen einen anderen Branch angelegt wurde. */
async function retargetPr(repo: string, pr: string | number) {
  const name = stagingOf(repo);
  if (!name) return;
  const base = (await gh(["pr", "view", String(pr), "-R", repo, "--json", "baseRefName", "--jq", ".baseRefName"])).trim();
  if (base && base !== name) {
    await gh(["pr", "edit", String(pr), "-R", repo, "--base", name]);
    log("pr:retargeted", { repo, pr: String(pr), from: base, to: name });
  }
}

/** Nach einem Bau-Lauf: Sind die Pflicht-Checks auf genau dem gepushten Stand grün und ist die Spec unverändert? */
async function checkBuild(repo: string, issue: number, dir: string, prUrl?: string): Promise<string | null> {
  const verify = readJobJson(join(dir, "verify.json"));
  if (!verify || verify.ok !== true || !Array.isArray(verify.results) || verify.results.length === 0) {
    return "Die Pflicht-Checks wurden nicht ausgeführt oder sind nicht grün (`factory-verify`).";
  }
  let head = "";
  try { head = (await gh(["api", `repos/${repo}/git/ref/heads/factory/${issue}`, "--jq", ".object.sha"])).trim(); } catch {}
  if (!head) return `Der Branch \`factory/${issue}\` wurde nicht gepusht.`;
  if (verify.sha !== head) return `Die Checks liefen auf \`${String(verify.sha).slice(0, 7)}\`, gepusht ist aber \`${head.slice(0, 7)}\`. Nach dem letzten Commit muss \`factory-verify\` erneut laufen.`;
  if (prUrl) {
    // Mit Sammel-Branch muss der PR dorthin gehen. Hat der Agent `main` erwischt, korrigiert die Factory das, bevor sie die Änderungen prüft.
    await retargetPr(repo, prUrl).catch((e) => log("pr:retarget-error", { repo, error: String(e).slice(0, 200) }));
    try {
      const files = (await gh(["pr", "diff", prUrl, "--name-only"])).split("\n");
      const spec = files.find((f) => /^features\/[^/]+\/spec\.md$/.test(f.trim()));
      if (spec) return `Der Pull Request ändert die Spec \`${spec.trim()}\`. Die Spec ist der Vertrag und darf nur vom Menschen geändert werden.`;
    } catch {}
  }
  return null;
}

/** Nach der Einrichtung: Liegt das Grundgerüst auf main und sind die Checks darauf grün? */
async function checkInit(target: string, dir: string): Promise<string | null> {
  let head = "";
  try { head = (await gh(["api", `repos/${target}/git/ref/heads/main`, "--jq", ".object.sha"])).trim(); } catch {}
  if (!head) return `Auf \`main\` von ${target} liegt kein Stand.`;
  // Stacks mit eigener Laufzeit (.factory/Dockerfile) lassen sich im Standard-Image nicht prüfen: Checks laufen dann beim ersten Bau
  const ownImage = await gh(["api", `repos/${target}/contents/.factory/Dockerfile`, "--jq", ".sha"]).then(() => true).catch(() => false);
  if (ownImage) return null;
  const verify = readJobJson(join(dir, "verify.json"));
  if (!verify || verify.ok !== true || !Array.isArray(verify.results) || verify.results.length === 0) {
    return "Die Checks aus `.factory/setup.json` wurden nicht ausgeführt oder sind nicht grün (`factory-verify`).";
  }
  if (verify.sha !== head) return `Die Checks liefen auf \`${String(verify.sha).slice(0, 7)}\`, auf main liegt aber \`${head.slice(0, 7)}\`.`;
  return null;
}

/** Wertet einen beendeten Container aus und räumt ihn weg. `reason` = Grund, warum der Runner ihn beendet hat. */
async function finish(cfg: Config, c: Container, reason?: string) {
  const dir = jobDir(cfg, c.repo, c.issue);
  const status: { status?: string; step?: string; pr?: string; unresolved?: boolean } = readJobJson(join(dir, "status.json")) ?? {};
  let result: any = {};
  const tail = readJobFile(join(dir, "claude.jsonl"), 500_000) ?? "";
  try { result = JSON.parse(tail.trim().split("\n").pop() ?? ""); } catch {}

  const endStates: Record<Phase, string[]> = {
    check: ["approved", "question", "rejected", "blocked", "failed"],
    build: ["accepting", "question", "failed"],
    accept: ["review", "working", "question", "failed"], // working = Rückgabe an die Entwicklung
    init: ["done", "question", "failed"],
    spec: ["question", "new", "failed"],
    plan: ["question", "approved", "failed"], // approved = alles geklärt, der Runner legt das Repo an // new = Spec liegt auf main (oder Fehlerbericht), weiter mit der Prüfung
  };
  let problem = reason ?? null;
  if (!problem && !(status.status && endStates[c.phase].includes(status.status))) problem = "Der Lauf hat kein Ergebnis gemeldet.";
  if (!problem && (c.exitCode !== 0 || result.is_error)) problem = `Claude Code wurde mit einem Fehler beendet (Exit-Code ${c.exitCode}).`;
  if (!problem && c.phase === "build" && status.status === "accepting") problem = await checkBuild(c.repo, c.issue, dir, status.pr);
  if (!problem && c.phase === "init" && status.status === "done") problem = await checkInit(c.target ?? "", dir);
  const ended = !problem;
  const errTail = redact(readJobFile(join(dir, "claude.err"), 1500) ?? "");
  // Nutzungslimit: kein Fehler, sondern Pause bis zum Reset (nicht bei Zeitüberschreitung o. Ä. durch den Runner)
  const limitText = [typeof result.result === "string" ? result.result : "", tail.trim().split("\n").slice(-3).join("\n"), errTail].join("\n");
  const resumeAt = !ended && !reason ? limitReset(limitText, Date.now(), cfg.timeZone) : null;
  const metricStatus = ended ? (status.status === "review" && status.unresolved ? "unresolved" : status.status) : resumeAt ? "limit" : "failed";

  log("job:finished", {
    repo: c.repo, issue: c.issue, phase: c.phase, exitCode: c.exitCode, status: metricStatus, problem,
    minutes: result.duration_ms ? Math.round(result.duration_ms / 60000) : null,
    turns: result.num_turns ?? null, costUsd: result.total_cost_usd ?? null,
  });
  // Kurze Zusammenfassung des Laufs dauerhaft festhalten: Grundlage für den Verbesserungs-Lauf
  try {
    const runsDir = join(cfg.dataDir, "runs");
    mkdirSync(runsDir, { recursive: true });
    writeFileSync(join(runsDir, `${new Date().toISOString().replace(/[:.]/g, "-")}__${c.repo.replace("/", "__")}__${c.issue}__${c.phase}.json`), JSON.stringify({
      repo: c.repo, issue: c.issue, phase: c.phase, mode: c.mode, exitCode: c.exitCode,
      status: metricStatus, problem, reported: status,
      result: typeof result.result === "string" ? redact(result.result.slice(0, 4000)) : null,
      turns: result.num_turns ?? null, costUsd: result.total_cost_usd ?? null, errTail,
    }, null, 2));
  } catch (e) { log("runs:error", { error: String(e) }); }
  // Dauerhaft festhalten, auch nach dem Aufräumen: Grundlage für factory-stats
  const seconds = Math.max(0, Math.round((Date.parse(c.finishedAt) - Date.parse(c.startedAt)) / 1000));
  appendFileSync(join(cfg.dataDir, "metrics.jsonl"), JSON.stringify({
    t: new Date().toISOString(), repo: c.repo, issue: c.issue, phase: c.phase, mode: c.mode,
    status: metricStatus, exitCode: c.exitCode, seconds: Number.isFinite(seconds) ? seconds : null,
    turns: result.num_turns ?? null, costUsd: result.total_cost_usd ?? null, model: cfg.model,
  }) + "\n");

  if (ended) {
    // Das Ziel-Repo einer Einrichtung muss für Wiederaufnahmen erhalten bleiben
    setState(cfg, c.repo, c.issue, c.target ? { target: c.target } : {});
    if (c.phase === "init" && status.status === "done") {
      // Spalte „Fertig“ auf dem Board setzen, bevor das Issue geschlossen wird (geschlossene Issues gleicht der Runner nicht mehr ab)
      const url = await gh(["issue", "view", String(c.issue), "-R", c.repo, "--json", "url", "--jq", ".url"]).then((u) => u.trim()).catch(() => "");
      if (url) await syncBoard(cfg, url, "done");
      await gh(["issue", "close", String(c.issue), "-R", c.repo, "--reason", "completed"]).catch((e) => log("hub:close-error", { error: String(e) }));
      rmSync(jobDir(cfg, c.repo, c.issue), { recursive: true, force: true });
      log("hub:ready", { issue: c.issue, target: c.target });
    }
    // Nur ein Konflikt wurde gelöst (der PR war schon abgenommen): keine zweite Abnahme, gleich zurück ins Review
    if (c.phase === "build" && c.mode === "conflict" && status.status === "accepting") {
      try {
        const issue = JSON.parse(await gh(["issue", "view", String(c.issue), "-R", c.repo, "--json", "number,title,body,url,labels,comments"]));
        await setStage(c.repo, issue, "review");
        await syncBoard(cfg, issue.url, "review");
        await comment(c.repo, c.issue, "review:conflict",
          `### 👀 Konflikt gelöst, bereit zum Review${status.pr ? `: ${status.pr}` : ""}\n\nDer Branch wurde mit dem Sammel-Branch zusammengeführt, die Pflicht-Checks sind grün. Eine neue Abnahme ist nicht nötig: Es wurden nur Konflikte gelöst.`);
        log("review:conflict-resolved", { repo: c.repo, issue: c.issue });
      } catch (e) { log("review:conflict-error", { repo: c.repo, issue: c.issue, error: String(e) }); }
    }
  } else if (resumeAt) {
    pauseUntil(cfg, resumeAt);
    setState(cfg, c.repo, c.issue, { ...getState(cfg, c.repo, c.issue), lostRetries: 0, limitResume: true });
    log("limit:paused", { repo: c.repo, issue: c.issue, phase: c.phase, until: new Date(resumeAt).toISOString() });
    // Nur einmal kommentieren, auch wenn ein Versuch nach der Pause erneut am Limit scheitert
    const issue = JSON.parse(await gh(["issue", "view", String(c.issue), "-R", c.repo, "--json", "number,title,body,url,labels,comments"]));
    if (lastFactoryMarker(issue)?.status !== "paused") await comment(c.repo, c.issue, `paused:${c.phase}`,
      `### ⏸️ Nutzungslimit von Claude erreicht\n\nDie Factory pausiert und macht **automatisch weiter ab ca. ${clock(cfg, resumeAt)}**. Bisherige Commits auf dem Branch bleiben erhalten.\n\n_Du musst nichts tun._`);
  } else {
    let detail = typeof result.result === "string" ? result.result.slice(-1500) : "";
    if (!detail) detail = errTail.slice(-800);
    detail = redact(detail).replace(/```/g, "'''").trim();
    const issue = JSON.parse(await gh(["issue", "view", String(c.issue), "-R", c.repo, "--json", "number,title,body,url,labels,comments"]));
    await setStage(c.repo, issue, "failed");
    await syncBoard(cfg, issue.url, "failed");
    await comment(c.repo, c.issue, `failed:${c.phase}`,
      `### ⚠️ Der Lauf wurde ohne gültiges Ergebnis beendet\n\n**Grund:** ${problem}\n\n` +
      (detail ? "Letzte Ausgabe:\n```\n" + detail + "\n```\n\n" : "") +
      `_Schreib einen Kommentar mit einem Hinweis, dann versucht die Factory es erneut._`);
  }
  await docker(["rm", "-f", c.name]).catch(() => {});
}

// ---------- Vorschau pro Pull Request (optional) ----------

const CADDYFILE = "/etc/software-factory/Caddyfile";
const PREVIEW_PORT = (slot: number) => 4000 + slot; // von außen erreichbar (mit Passwort)
const INTERNAL_PORT = (slot: number) => 5000 + slot; // nur lokal, dahinter läuft die App
let caddyHash: string | null = null;
let caddyFresh = false; // Caddy einmal pro Runner-Start neu aufsetzen (Konfiguration kann sich geändert haben)
const previewNoticePosted = new Set<string>();

type Preview = { name: string; repo: string; issue: number; sha: string; slot: number; running: boolean; compose?: string; env?: string };

async function listPreviews(): Promise<Preview[]> {
  const names = (await docker(["ps", "-a", "--filter", "label=sf.preview=1", "--format", "{{.Names}}"])).split("\n").filter(Boolean);
  const result: Preview[] = [];
  for (const name of names) {
    const info = JSON.parse(await docker(["inspect", name]))[0];
    const l = info.Config.Labels;
    result.push({ name, repo: l["sf.repo"], issue: Number(l["sf.issue"]), sha: l["sf.sha"], slot: Number(l["sf.slot"]), running: info.State.Running, compose: l["sf.compose"] || undefined, env: l["sf.env"] || "" });
  }
  return result;
}

/** Antwortet die App der Vorschau schon? (direkt auf dem internen Port, ohne Caddy und Passwort) */
export async function previewReady(slot: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${INTERNAL_PORT(slot)}/`, { signal: AbortSignal.timeout(3000), redirect: "manual" });
    return res.status < 500;
  } catch { return false; }
}

export const previewLink = (cfg: Config, slot: number) =>
  cfg.preview?.domain ? `https://${cfg.preview.domain}:${PREVIEW_PORT(slot)}` : `http://${cfg.preview?.host}:${PREVIEW_PORT(slot)}`;

export function caddyConfig(cfg: Config, slots: number[], hash: string): string {
  const domain = cfg.preview?.domain;
  // Mit Domain holt Caddy selbst ein Zertifikat (Ports 80 und 443 müssen erreichbar sein). Ohne Domain nur HTTP.
  const global = domain ? `{\n  admin localhost:2019\n}` : `{\n  auto_https off\n  admin localhost:2019\n}`;
  const blocks = slots.map((slot) =>
    `${domain ? `${domain}:${PREVIEW_PORT(slot)}` : `:${PREVIEW_PORT(slot)}`} {\n  basic_auth {\n    factory ${hash}\n  }\n  reverse_proxy 127.0.0.1:${INTERNAL_PORT(slot)}\n}`);
  // Dashboard auf festem Port
  blocks.unshift(`${domain ? `${domain}:4000` : ":4000"} {\n  basic_auth {\n    factory ${hash}\n  }\n  reverse_proxy 127.0.0.1:${cfg.dashboard?.port ?? 8788} {\n    flush_interval -1\n  }\n}`);
  if (domain) blocks.unshift(`${domain} {\n  respond "Software Factory: Vorschauen laufen auf eigenen Ports." 200\n}`);
  return `${global}\n\n${blocks.join("\n\n")}\n`;
}

async function writeCaddy(cfg: Config, previews: Preview[]) {
  if (!cfg.preview) return;
  if (!caddyHash) caddyHash = (await docker(["run", "--rm", "caddy:2-alpine", "caddy", "hash-password", "--plaintext", cfg.preview.password])).trim();
  writeFileSync(CADDYFILE, caddyConfig(cfg, previews.map((p) => p.slot), caddyHash));
  const running = (await docker(["ps", "--filter", "name=^sf-caddy$", "--format", "{{.Names}}"])).trim();
  if (!running || !caddyFresh) {
    await docker(["rm", "-f", "sf-caddy"]).catch(() => {});
    // Zertifikate liegen im Volume sf-caddy-data und überleben Neustarts
    await docker(["run", "-d", "--name", "sf-caddy", "--network", "host", "--restart", "unless-stopped",
      "-v", `${CADDYFILE}:/etc/caddy/Caddyfile:ro`, "-v", "sf-caddy-data:/data", "caddy:2-alpine"]);
    caddyFresh = true;
  } else {
    await docker(["exec", "sf-caddy", "caddy", "reload", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]);
  }
}

const previewDir = (cfg: Config, name: string) => join(cfg.dataDir, "previews", name);

/** Repos, deren Vorschau weg kann: gelöscht, archiviert oder ohne Topic, also nicht mehr in der Liste der Factory.
 *  Nur mit einer frisch und erfolgreich geladenen, nicht leeren Liste, damit ein GitHub-Aussetzer nichts abräumt. */
export function orphanRepos(previewRepos: string[], known: string[], listOk: boolean): string[] {
  if (!listOk || !known.length) return [];
  const set = new Set(known.map((r) => r.toLowerCase()));
  return [...new Set(previewRepos)].filter((r) => r && !set.has(r.toLowerCase()));
}

async function cleanupOrphanPreviews(cfg: Config, known: string[]) {
  if (!cfg.preview) return;
  const listOk = !cfg.org || discovered.ok === true;
  const previews = await listPreviews();
  const gone = orphanRepos(previews.map((p) => p.repo), known, listOk);
  if (!gone.length) return;
  for (const p of previews.filter((x) => gone.includes(x.repo))) {
    await stopPreview(cfg, p);
    log("preview:stopped", { repo: p.repo, issue: p.issue, reason: "Repo nicht mehr vorhanden" });
  }
  // Festen main-Platz freigeben
  const file = join(cfg.dataDir, "main-previews.json");
  try {
    const map = JSON.parse(readFileSync(file, "utf8")) as Record<string, number>;
    for (const r of gone) delete map[r];
    writeFileSync(file, JSON.stringify(map, null, 2));
  } catch {}
  for (const r of gone) dash.repos.delete(r);
  caddyDirty = true;
}

// Dauerhafte Vorschau von main: fester Platz je Repo ab 101 (Port 4101 …), damit der Link gleich bleibt
const MAIN_SLOT_BASE = 100;
/** Eintrag der Vorschau von main, wenn ein Sammel-Branch existiert (Eintrag 0 ist dann der Sammel-Branch, z. B. „test“). */
export const PROD = -1;
export const previewKey = (issue: number) => issue === 0 ? "main" : issue === PROD ? "prod" : String(issue);
function mainSlot(cfg: Config, repo: string, prod = false): number {
  const file = join(cfg.dataDir, "main-previews.json");
  let map: Record<string, number> = {};
  try { map = JSON.parse(readFileSync(file, "utf8")); } catch {}
  const key = prod ? `${repo}#prod` : repo;
  if (!map[key]) {
    const used = new Set(Object.values(map));
    let slot = MAIN_SLOT_BASE + 1;
    while (used.has(slot)) slot++;
    map[key] = slot;
    mkdirSync(cfg.dataDir, { recursive: true });
    writeFileSync(file, JSON.stringify(map, null, 2));
  }
  return map[key];
}

const PREVIEW_START = "<!-- factory:preview:start -->";
const PREVIEW_END = "<!-- factory:preview:end -->";
/** Link zur main-Vorschau in der README (zwischen Markern, sonst unter der ersten Überschrift). null = keine Änderung. */
export function readmeWithPreview(readme: string, link: string, onDemand = false): string | null {
  const how = onDemand ? "; läuft bei Bedarf: Issue mit Label `preview` öffnen, schließen beendet sie" : "";
  const block = `${PREVIEW_START}\n**Vorschau (main):** ${link}/ (Login \`factory\`, nur über Tailscale bzw. mit Passwort${how})\n${PREVIEW_END}`;
  let next: string;
  if (readme.includes(PREVIEW_START) && readme.includes(PREVIEW_END)) {
    next = readme.replace(new RegExp(`${PREVIEW_START}[\\s\\S]*?${PREVIEW_END}`), block);
  } else {
    const lines = readme.split("\n");
    const h = lines.findIndex((l) => /^#\s/.test(l));
    lines.splice(h + 1, 0, "", block);
    next = lines.join("\n");
  }
  return next === readme ? null : next;
}

// ---------- Vorschau mit docker compose ----------
// Hat ein Projekt eine docker-compose.yml (z. B. Frontend + Backend), startet die Vorschau genau diese:
// Ports und Umgebungsvariablen (z. B. BACKEND_URL=http://backend:5000) kommen aus dem Projekt.
// Konvention: Der Dienst, der nach außen geht, veröffentlicht "${APP_PORT:-8080}:<port>", alle anderen nichts.
// Die Datei stammt aus dem Repo, also prüft der Runner sie vorher: nichts, womit ein Container an die VM käme.

const COMPOSE_FILES = ["docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"];
const composeStarting = new Set<string>();
/** Eine Compose-Vorschau ist fertig gebaut: Caddy beim nächsten Durchlauf neu laden (vorher gab es den Container noch nicht). */
let caddyDirty = false;
const composeRejected = new Set<string>();

/** Liegt der Pfad (nach Auflösen von Links) innerhalb des Projektordners? */
function insideProject(path: string, projectDir: string): boolean {
  const real = (p: string) => { try { return realpathSync(p); } catch { return resolve(p); } };
  const root = real(projectDir);
  const target = real(resolve(projectDir, path));
  return target === root || target.startsWith(root + sep);
}

/** Probleme einer mit `docker compose config --format json` aufgelösten Konfiguration. Leer = in Ordnung. */
export function composeProblems(config: any, projectDir: string, appPort: number): { problems: string[]; entry: string | null } {
  const problems: string[] = [];
  let entry: string | null = null;
  for (const [name, svc] of Object.entries<any>(config.services ?? {})) {
    const p = (msg: string) => problems.push(`${name}: ${msg}`);
    if (svc.privileged) p("privileged ist nicht erlaubt");
    for (const key of ["network_mode", "pid", "ipc", "userns_mode", "cgroup_parent", "runtime", "uts"]) {
      if (svc[key] && !(key === "network_mode" && /^(bridge|none|default)$/.test(svc[key]))) p(`${key}: ${svc[key]} ist nicht erlaubt`);
    }
    for (const key of ["cap_add", "devices", "security_opt", "device_cgroup_rules", "sysctls"]) {
      if (svc[key] && (Array.isArray(svc[key]) ? svc[key].length : Object.keys(svc[key]).length)) p(`${key} ist nicht erlaubt`);
    }
    for (const v of svc.volumes ?? []) {
      if (v.type === "bind" && !insideProject(v.source, projectDir)) p(`Ordner außerhalb des Projekts eingebunden: ${v.source}`);
      if (v.type === "npipe" || v.type === "cluster") p(`Volume-Typ ${v.type} ist nicht erlaubt`);
    }
    for (const f of [svc.env_file ?? []].flat()) {
      const path = typeof f === "string" ? f : f?.path;
      if (path && !insideProject(path, projectDir)) p(`env_file außerhalb des Projekts: ${path}`);
    }
    if (svc.build) {
      const ctx = typeof svc.build === "string" ? svc.build : svc.build.context;
      if (ctx && !/^[a-z]+:\/\//i.test(ctx) && !insideProject(ctx, projectDir)) p(`Build-Kontext außerhalb des Projekts: ${ctx}`);
      if (svc.build.additional_contexts && Object.keys(svc.build.additional_contexts).length) p("build.additional_contexts ist nicht erlaubt");
      if (svc.build.network && svc.build.network !== "default") p(`build.network ${svc.build.network} ist nicht erlaubt`);
    }
    for (const port of svc.ports ?? []) {
      if (Number(port.published) === appPort && port.host_ip === "127.0.0.1") { entry = entry ?? name; continue; }
      if (port.published) p(`veröffentlicht Port ${port.published}; nur der Dienst nach außen darf "\${APP_PORT:-8080}:<port>" veröffentlichen`);
    }
  }
  for (const [kind, items] of [["volumes", config.volumes], ["secrets", config.secrets], ["configs", config.configs]] as const) {
    for (const [name, def] of Object.entries<any>(items ?? {})) {
      if (kind === "volumes" && def?.driver_opts && Object.keys(def.driver_opts).length) problems.push(`Volume ${name}: driver_opts sind nicht erlaubt`);
      if (kind !== "volumes" && def?.file && !insideProject(def.file, projectDir)) problems.push(`${kind} ${name}: Datei außerhalb des Projekts`);
      if (kind !== "volumes" && def?.environment) problems.push(`${kind} ${name}: Werte aus der Umgebung des Servers sind nicht erlaubt`);
    }
  }
  if (!entry && !problems.length) problems.push('Kein Dienst veröffentlicht "${APP_PORT:-8080}:<port>"');
  return { problems, entry };
}

/** Startet eine Compose-Vorschau im Hintergrund (Bauen dauert). Gibt eine Fehlermeldung zurück oder null. */
async function startComposePreview(cfg: Config, repo: string, issueNr: number, sha: string, slot: number, project: string, file: string): Promise<string | null> {
  const extra = previewEnv(cfg, repo);
  const env = { ...extra, APP_PORT: `127.0.0.1:${INTERNAL_PORT(slot)}`, COMPOSE_PROJECT_NAME: project };
  const dir = dirname(file);
  let config: any;
  try { config = JSON.parse(await compose(["-f", file, "-p", project, "config", "--no-env-resolution", "--format", "json"], env)); }
  catch (e) { return `docker compose config: ${String(e).slice(0, 500)}`; }
  const { problems, entry } = composeProblems(config, dir, INTERNAL_PORT(slot));
  if (problems.length) return problems.join("\n");
  // Grenzen für jeden Dienst, Kennzeichen am Dienst nach außen (darüber findet der Runner die Vorschau wieder)
  const override = { services: Object.fromEntries(Object.keys(config.services).map((name) => [name, {
    mem_limit: cfg.preview?.memory ?? "1500m", pids_limit: 1024,
    labels: name === entry
      ? { "sf.preview": "1", "sf.repo": repo, "sf.issue": String(issueNr), "sf.sha": sha, "sf.slot": String(slot), "sf.compose": project, "sf.env": previewEnvHash(extra) }
      : { "sf.compose": project },
  }])) };
  const overrideFile = join(dirname(dir), "factory.override.json");
  writeFileSync(overrideFile, JSON.stringify(override, null, 2));
  composeStarting.add(project);
  log("preview:compose-building", { repo, issue: issueNr, project, services: Object.keys(config.services) });
  compose(["-f", file, "-f", overrideFile, "-p", project, "up", "-d", "--build", "--remove-orphans"], env, 30 * 60_000)
    .then(() => { caddyDirty = true; log("preview:compose-up", { repo, issue: issueNr, project }); wake(); })
    .catch(async (e) => {
      // Nicht bei jedem Durchlauf neu bauen: erst mit einem neuen Stand wieder versuchen
      composeRejected.add(`${project}@${sha}`);
      log("preview:compose-error", { repo, issue: issueNr, project, error: String(e).slice(0, 1500) });
      const detail = redact(String(e)).replace(/```/g, "'''").slice(-1500);
      if (issueNr > 0) await comment(repo, issueNr, "preview-rejected",
        "### ⚠️ Vorschau konnte nicht gebaut werden\n\n```\n" + detail + "\n```\n\n_Mit einem neuen Stand im PR versucht die Factory es erneut._").catch(() => {});
    })
    .finally(() => composeStarting.delete(project));
  return null;
}

/** Offenes Issue mit Label preview (von einer berechtigten Person). Nach mainHours wird es mit Hinweis geschlossen. */
async function onDemandPreviewIssue(cfg: Config, repo: string, label = "preview"): Promise<Issue | undefined> {
  const list = JSON.parse(await gh(["issue", "list", "-R", repo, "--label", label, "--state", "open",
    "--json", "number,title,body,url,labels,comments,author,createdAt", "--limit", "10"])) as (Issue & { createdAt: string })[];
  const hours = cfg.preview?.mainHours ?? 8;
  for (const issue of list.sort((a, b) => a.number - b.number)) {
    if (!isTrusted(cfg, issue.author?.login ?? "")) continue;
    if (Date.now() - Date.parse(issue.createdAt) > hours * 3_600_000) {
      await comment(repo, issue.number, "preview-ended", `### ⏹️ Vorschau beendet\n\nSie lief ${hours} Stunden. Ein neues Issue mit Label \`${label}\` startet sie wieder.`);
      await gh(["issue", "close", String(issue.number), "-R", repo]).catch(() => {});
      log("preview:main-timeout", { repo, issue: issue.number });
      continue;
    }
    await acknowledge(cfg, repo, issue);
    return issue;
  }
  return undefined;
}

/** Vorschau stoppen: einzelner Container oder ganzes Compose-Projekt. */
async function stopPreview(cfg: Config, p: Preview) {
  if (p.compose) await compose(["-p", p.compose, "down", "-v", "--remove-orphans", "--rmi", "local"], {}, 5 * 60_000).catch(() => {});
  else await docker(["rm", "-f", p.name]).catch(() => {});
  rmSync(previewDir(cfg, p.compose ?? p.name), { recursive: true, force: true });
}

/** Startet/aktualisiert Vorschauen für offene Factory-PRs und räumt alte weg. */
async function syncPreviews(cfg: Config, repo: string, issues: Issue[]) {
  if (!cfg.preview) return;
  const max = cfg.preview.max ?? 1;
  let previews = (await listPreviews()).filter((p) => p.repo === repo);
  const wanted = new Map<number, { url: string; number: number; sha: string }>();
  // Vorschau, solange der PR offen ist: auch während Rückfragen, Nacharbeit oder erneuter Abnahme (neu gebaut nur bei neuem Stand)
  for (const issue of issues.filter((i) => ["review", "question", "working", "accepting", "failed"].includes(stageOf(i) ?? ""))) {
    const pr = JSON.parse(await gh(["pr", "list", "-R", repo, "--head", `factory/${issue.number}`, "--state", "open", "--json", "number,url,headRefOid"]))[0];
    if (pr) wanted.set(issue.number, { url: pr.url, number: pr.number, sha: pr.headRefOid });
  }

  // Vorschau von main (Eintrag 0): immer, per Topic factory-preview oder solange ein Issue mit Label preview offen ist
  let defaultBranch = "main";
  let prodBranch = "main"; // der echte Standard-Branch, auch wenn „defaultBranch“ der Sammel-Branch ist
  let previewIssue: Issue | undefined;
  let prodIssue: Issue | undefined;
  let onDemand = cfg.preview.main === "on-demand";
  if (cfg.preview.main) {
    try {
      const [branch, topics] = (await gh(["api", `repos/${repo}`, "--jq", '[.default_branch, (.topics // [] | join(","))] | @tsv'])).trim().split("\t");
      prodBranch = branch || "main";
      defaultBranch = stagingOf(repo) ?? prodBranch; // mit Sammel-Branch zeigt die „main“-Vorschau diesen Stand
      let want = cfg.preview.main === true || (topics ?? "").split(",").includes("factory-preview");
      if (want) onDemand = false; // läuft dauerhaft
      if (onDemand && !want) {
        previewIssue = await onDemandPreviewIssue(cfg, repo);
        want = !!previewIssue;
      }
      if (want) {
        const sha = (await gh(["api", `repos/${repo}/commits/${defaultBranch}`, "--jq", ".sha"])).trim();
        const hasSetup = await gh(["api", `repos/${repo}/contents/.factory/setup.json?ref=${defaultBranch}`, "--jq", ".sha"]).then(() => true).catch(() => false);
        if (sha && hasSetup) wanted.set(0, { url: previewIssue?.url ?? "", number: 0, sha });
      }
    } catch (e) { log("preview:main-error", { repo, error: String(e) }); }
    // Mit Sammel-Branch zusätzlich die Vorschau von main (Produktiv), bei Bedarf per Issue mit Label preview-main
    if (stagingOf(repo)) {
      try {
        prodIssue = await onDemandPreviewIssue(cfg, repo, "preview-main");
        if (prodIssue) {
          const sha = (await gh(["api", `repos/${repo}/commits/${encodeURIComponent(prodBranch)}`, "--jq", ".sha"])).trim();
          if (sha) wanted.set(PROD, { url: prodIssue.url, number: 0, sha });
        }
      } catch (e) { log("preview:prod-error", { repo, error: String(e) }); }
    }
  }

  let changed = !caddyFresh;
  // Weg mit Vorschauen ohne offenen PR, mit altem Stand oder abgestürzt
  for (const p of previews) {
    const w = wanted.get(p.issue);
    const envChanged = (p.env ?? "") !== previewEnvHash(previewEnv(cfg, repo));
    if (!w || w.sha !== p.sha || !p.running || envChanged) {
      await stopPreview(cfg, p);
      log("preview:stopped", { repo, issue: p.issue, reason: !w ? (p.issue === 0 ? "main-Vorschau nicht mehr gewünscht" : "kein offener PR") : w.sha !== p.sha ? "neuer Stand" : envChanged ? "preview.env geändert" : "abgestürzt" });
      changed = true;
    }
  }
  const all = await listPreviews();
  previews = all.filter((p) => p.repo === repo);
  const usedSlots = new Set(all.map((p) => p.slot));

  for (const [issueNr, pr] of wanted) {
    if (previews.some((p) => p.issue === issueNr)) continue;
    const projectName = `sf-preview-${repo.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase()}-${previewKey(issueNr)}`;
    if (composeStarting.has(projectName)) continue;                       // wird gerade gebaut
    if (composeRejected.has(`${projectName}@${pr.sha}`)) continue;        // dieser Stand wurde schon abgelehnt
    const slot = issueNr === 0 ? mainSlot(cfg, repo) : issueNr === PROD ? mainSlot(cfg, repo, true) : Array.from({ length: max }, (_, i) => i + 1).find((s) => !usedSlots.has(s));
    if (!slot) { log("preview:no-slot", { repo, issue: issueNr }); continue; }
    usedSlots.add(slot);
    const name = `sf-preview-${repo.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase()}-${previewKey(issueNr)}`;
    const image = await imageFor(cfg, repo);

    // 1. Quellcode in einem kurzen Container mit GitHub-Zugang holen …
    const src = previewDir(cfg, name);
    rmSync(src, { recursive: true, force: true });
    mkdirSync(src, { recursive: true });
    chownSync(src, CONTAINER_UID, CONTAINER_UID);
    const ghToken = (await gh(["auth", "token"])).trim();
    await docker(["run", "--rm", "-e", `REPO=${repo}`, "-e", `BRANCH=${issueNr === 0 ? defaultBranch : issueNr === PROD ? prodBranch : `factory/${issueNr}`}`, "-e", "GH_TOKEN",
      "-v", `${src}:/src`, "--entrypoint", "bash", image, "-c",
      `gh auth setup-git >/dev/null && gh repo clone "$REPO" /src/app -- --quiet --depth 1 --branch "$BRANCH"`], { GH_TOKEN: ghToken });

    // 2a. Projekt mit docker compose: genau so starten wie im Deployment (geprüft, ohne Zugangsdaten)
    const composeFile = COMPOSE_FILES.map((f) => join(src, "app", f)).find((f) => existsSync(f) && statSync(f).isFile());
    if (composeFile) {
      const error = await startComposePreview(cfg, repo, issueNr, pr.sha, slot, name, composeFile);
      if (error) {
        composeRejected.add(`${name}@${pr.sha}`);
        log("preview:compose-rejected", { repo, issue: issueNr, error });
        if (issueNr > 0) await comment(repo, issueNr, "preview-rejected",
          `### ⚠️ Vorschau nicht gestartet\n\nDie \`${composeFile.split("/").pop()}\` kann die Factory so nicht als Vorschau starten:\n\n\`\`\`\n${redact(error).slice(0, 1500)}\n\`\`\`\n\n_Mit einem neuen Stand im PR versucht sie es erneut._`);
      }
      changed = true;
      continue;
    }

    // 2b. … sonst die App ohne jegliche Zugangsdaten mit preview aus .factory/setup.json starten
    // Werte aus preview.env: nur die Namen auf der Kommandozeile, die Werte kommen über die Umgebung des docker-Aufrufs
    const extra = previewEnv(cfg, repo);
    await docker(["run", "-d", "--name", name,
      "--label", "sf.preview=1", "--label", `sf.repo=${repo}`, "--label", `sf.issue=${issueNr}`,
      "--label", `sf.sha=${pr.sha}`, "--label", `sf.slot=${slot}`, "--label", `sf.env=${previewEnvHash(extra)}`,
      ...Object.keys(extra).flatMap((k) => ["-e", k]),
      "-p", `127.0.0.1:${INTERNAL_PORT(slot)}:3000`,
      "--memory", cfg.preview.memory ?? "1500m", "--pids-limit", "2048",
      "-v", `${src}/app:/app`, "--entrypoint", "/factory/preview.sh", image], extra);
    changed = true;
    const link = previewLink(cfg, slot);
    log("preview:started", { repo, issue: issueNr, ...(issueNr > 0 ? { pr: pr.number } : { branch: issueNr === PROD ? prodBranch : defaultBranch }), url: link });

  }

  // Link im PR und im Issue: erst posten, wenn die App wirklich antwortet, und erneut bei jedem neuen Stand
  const hasNotice = (comments: Comment[], link: string, sha: string) => {
    const last = [...comments].reverse().find((c) => isFactoryComment(c) && c.body.includes(`${MARK}preview -->`))?.body ?? "";
    return new RegExp(`${link.replace(/[.:/]/g, "\\$&")}(?!\\d)`).test(last) && last.includes(sha.slice(0, 7));
  };
  for (const p of (await listPreviews()).filter((p) => p.repo === repo && p.running)) {
    const pr = wanted.get(p.issue);
    if (!pr) continue;
    const link = previewLink(cfg, p.slot);
    const key = `${repo}#${pr.number}@${pr.url}@${link}@${p.sha}`;
    if (previewNoticePosted.has(key)) continue;
    if (!(await previewReady(p.slot))) continue; // App baut noch: nächster Durchlauf
    if (p.issue === 0 || p.issue === PROD) {
      // main-Vorschau: Link in die README; bei Bedarf-Vorschau zusätzlich als Kommentar im Issue mit Label preview
      const prod = p.issue === PROD;
      const noticeIssue = prod ? prodIssue : previewIssue;
      const shownBranch = prod ? prodBranch : defaultBranch;
      if (!prod) try {
        if (await updateFile(repo, "README.md", (t) => readmeWithPreview(t, link, onDemand), "docs: Link zur Vorschau von main")) log("readme:preview", { repo, url: link });
      } catch (e) { log("readme:error", { repo, error: String(e) }); }
      if (noticeIssue && !hasNotice(noticeIssue.comments, link, p.sha)) {
        const hours = cfg.preview.mainHours ?? 8;
        await comment(repo, noticeIssue.number, "preview", `### 🔍 Vorschau von ${shownBranch} läuft\n\n${link}/\n\nStand \`${p.sha.slice(0, 7)}\` · Login: \`factory\`\n\n_Nach jedem Merge baut sie neu. Issue schließen beendet sie; nach ${hours} Stunden endet sie von selbst._`);
      }
      previewNoticePosted.add(key);
      log("preview:ready", { repo, branch: shownBranch, url: link, sha: p.sha.slice(0, 7) });
      continue;
    }
    const text = `### 🔍 Vorschau läuft\n\n${link}/\n\nStand \`${p.sha.slice(0, 7)}\` · Login: \`factory\` · Passwort: steht in \`/etc/software-factory/config.json\` auf dem Server.\n\n_Nach Merge oder Schließen des PRs wird sie entfernt._`;
    const prComments = JSON.parse(await gh(["pr", "view", String(pr.number), "-R", repo, "--json", "comments"])).comments as Comment[];
    if (!hasNotice(prComments, link, p.sha)) await gh(["pr", "comment", String(pr.number), "-R", repo, "--body-file", "-"], `${MARK}preview -->\n${text}`);
    const issue = issues.find((i) => i.number === p.issue);
    if (issue && !hasNotice(issue.comments, link, p.sha)) await comment(repo, p.issue, "preview", `${text}\n\nPull Request: ${pr.url}`);
    previewNoticePosted.add(key);
    log("preview:ready", { repo, issue: p.issue, url: link, sha: p.sha.slice(0, 7) });
  }
  if (changed || caddyDirty) { caddyDirty = false; await writeCaddy(cfg, await listPreviews()); }
}

// ---------- Verbesserungs-Lauf ----------
// Wertet alle bisherigen Läufe aus und schlägt Änderungen an Playbook/Skills als PR im Factory-Repo vor.
// Auslöser: `factory-improve` (legt eine Anforderungs-Datei an) oder automatisch alle improve.everyDays Tage.
// Belegt einen Agent-Platz wie jeder andere Lauf.

async function improveRunning(cfg: Config): Promise<boolean> {
  const lines = (await docker(["ps", "-a", "--filter", "label=sf.improve=1", "--format", "{{.Names}}|{{.State}}|{{.RunningFor}}"])).trim().split("\n").filter(Boolean);
  let running = false;
  for (const line of lines) {
    const [name, state] = line.split("|");
    if (state === "running") {
      const started = JSON.parse(await docker(["inspect", name]))[0].State.StartedAt;
      if ((Date.now() - Date.parse(started)) / 60000 <= cfg.jobTimeoutMinutes) { running = true; continue; }
      log("improve:timeout", { container: name });
      await docker(["kill", name]).catch(() => {});
    }
    const out = await docker(["logs", "--tail", "5", name]).catch(() => "");
    log("improve:finished", { container: name, tail: redact(out.trim().slice(-600)) });
    await docker(["rm", "-f", name]).catch(() => {});
  }
  return running;
}

async function maybeImprove(cfg: Config, freeSlots: number) {
  if (freeSlots <= 0) return;
  const requested = join(cfg.dataDir, "improve-requested");
  const lastRun = join(cfg.dataDir, "improve-last");
  const days = cfg.improve?.everyDays;
  const due = !!days && (!existsSync(lastRun) || Date.now() - statSync(lastRun).mtimeMs > days * 86400000);
  if (!existsSync(requested) && !due) return;
  rmSync(requested, { force: true });
  if (!cfg.factoryRepo) { log("improve:error", { error: "factoryRepo fehlt in der Config" }); return; }
  writeFileSync(lastRun, new Date().toISOString());

  const work = join(cfg.dataDir, "improve-work");
  const runs = join(cfg.dataDir, "runs");
  const metrics = join(cfg.dataDir, "metrics.jsonl");
  mkdirSync(work, { recursive: true }); mkdirSync(runs, { recursive: true });
  if (!existsSync(metrics)) writeFileSync(metrics, "");
  chownSync(work, CONTAINER_UID, CONTAINER_UID);
  const ghToken = (await gh(["auth", "token"])).trim();
  const authVar = process.env.CLAUDE_CODE_OAUTH_TOKEN ? "CLAUDE_CODE_OAUTH_TOKEN" : "ANTHROPIC_API_KEY";
  await docker(["run", "-d", "--name", "sf-improve", "--label", "sf.improve=1",
    ...agentLimits(cfg),
    "-e", `REPO=${cfg.factoryRepo}`, "-e", `MODEL=${cfg.model}`, "-e", "GH_TOKEN", "-e", authVar,
    "-v", `${work}:/work`, "-v", `${runs}:/data/runs:ro`, "-v", `${metrics}:/data/metrics.jsonl:ro`,
    "--entrypoint", "/factory/improve.sh", cfg.image], { GH_TOKEN: ghToken });
  log("improve:started", { repo: cfg.factoryRepo });
}

// ---------- Hauptschleife ----------

/** Ein Lauf ging verloren (z. B. Server-Neustart): einmal automatisch neu starten, danach entscheidet der Mensch. */
async function lostJob(cfg: Config, repo: string, issue: Issue): Promise<boolean> {
  const s = getState(cfg, repo, issue.number);
  if (s.limitResume) { setState(cfg, repo, issue.number, { ...s, limitResume: false }); return true; }
  if ((s.lostRetries ?? 0) < 1) { setState(cfg, repo, issue.number, { ...s, lostRetries: (s.lostRetries ?? 0) + 1 }); return true; }
  await setStage(repo, issue, "failed");
  await syncBoard(cfg, issue.url, "failed");
  await comment(repo, issue.number, `failed:${lastFactoryMarker(issue)?.phase ?? "build"}`,
    `### ⚠️ Der Lauf ist wiederholt verloren gegangen\n\nDie Factory startet ihn nicht noch einmal automatisch, damit keine Endlosschleife entsteht.\n\n_Schreib einen Kommentar, dann versucht sie es erneut._`);
  setState(cfg, repo, issue.number, s.target ? { target: s.target } : {});
  return false;
}

// ---------- Steuer-Repo: neue Apps anlegen ----------
// Ein Issue mit Label `new-app` im Steuer-Repo (z. B. vom Handy): Der Runner legt das Repo aus dem Template an
// (deterministisch, ohne Agent), ein Agent richtet es danach ein (Stack, Grundgerüst, setup.json) und pusht auf main.

/** Neuester Repo-Name: aus einer `Repo:`-Zeile in Antworten berechtigter Personen, sonst aus Titel bzw. Text des Issues. */
/** Name, den die Planung nach Rücksprache festgelegt hat (Meldung „planned“ der Factory). */
export function plannedAppName(issue: Issue): string | null {
  for (let i = issue.comments.length - 1; i >= 0; i--) {
    const c = issue.comments[i];
    const m = isFactoryComment(c) ? c.body.match(/<!-- software-factory-app: ([a-z0-9][a-z0-9._-]{1,49}) -->/) : null;
    if (m) return m[1];
  }
  return null;
}

export function requestedAppName(cfg: Config, issue: Issue): string | null {
  const answers = issue.comments.filter((c) => !isFactoryComment(c) && isTrusted(cfg, loginOf(c)) && /^\s*Repo:/m.test(c.body));
  const last = answers[answers.length - 1];
  return last ? appRepoName("", last.body) : appRepoName(issue.title, issue.body ?? "");
}

async function askHub(cfg: Config, issue: Issue, text: string) {
  const hub = cfg.hub!.repo;
  await setStage(hub, issue, "question");
  await syncBoard(cfg, issue.url, "question");
  await comment(hub, issue.number, "question:plan", `### ❓ Rückfrage\n\n${text}\n\n_Antworte einfach hier im Issue. Die Factory macht danach automatisch weiter._`);
}

/** Legt das Repo für ein „Neue App"-Issue an (falls noch nicht geschehen) und gibt seinen Namen zurück. */
async function prepareApp(cfg: Config, issue: Issue): Promise<string | null> {
  const hub = cfg.hub!;
  const org = hub.repo.split("/")[0];
  const state = getState(cfg, hub.repo, issue.number);
  if (state.target) { await ensureRepo(cfg, state.target); return state.target; }

  const name = plannedAppName(issue) ?? requestedAppName(cfg, issue);
  if (!name) {
    await askHub(cfg, issue, "Aus dem Titel lässt sich kein Repo-Name ableiten.\n\nSchreib den gewünschten Namen als eigene Zeile, z. B.:\n\n`Repo: einkaufsliste`");
    return null;
  }
  const target = `${org}/${name}`;
  const exists = await gh(["repo", "view", target, "--json", "name"]).then(() => true).catch(() => false);
  if (exists) {
    await askHub(cfg, issue, `Das Repo **${target}** gibt es schon. Die Factory überschreibt keine bestehenden Repos.\n\nSchreib einen anderen Namen als eigene Zeile, z. B.:\n\n\`Repo: ${name}-2\``);
    return null;
  }

  await gh(["repo", "create", target, `--${hub.visibility ?? "private"}`, "--template", hub.template]);
  preparedRepos.delete(target); // gleichnamiges Repo kann es früher schon gegeben haben: Labels sicher neu anlegen
  // GitHub erzeugt Repos aus Templates asynchron: warten, bis der erste Commit da ist
  for (let i = 0; i < 30; i++) {
    if (await gh(["api", `repos/${target}/commits?per_page=1`]).then(() => true).catch(() => false)) break;
    await Bun.sleep(2000);
  }
  await gh(["repo", "edit", target, "--add-topic", cfg.org?.topic ?? DEFAULT_TOPIC]);
  // Branches nach dem Merge behalten (sonst löscht GitHub den Sammel-Branch) und main schützen
  await gh(["repo", "edit", target, "--delete-branch-on-merge=false"]).catch((e) => log("repo:edit-failed", { repo: target, error: String(e).slice(0, 200) }));
  await protectBranch(target, await gh(["api", `repos/${target}`, "--jq", ".default_branch"]).then((b) => b.trim() || "main").catch(() => "main"));
  await ensureRepo(cfg, target);
  setState(cfg, hub.repo, issue.number, { ...state, target });
  discovered.at = 0; // beim nächsten Durchlauf neu einlesen
  await comment(hub.repo, issue.number, "created",
    `### 📦 Repo angelegt: https://github.com/${target}\n\nDie Factory richtet es jetzt ein: Stack, Grundgerüst und \`.factory/setup.json\`. Bei offenen Fragen meldet sie sich hier.`);
  log("hub:created", { issue: issue.number, target });
  return target;
}

/** Issue-Vorlage „Neue App“ im Steuer-Repo: Die GitHub-App am Handy bietet sie beim Anlegen an und setzt Titel und Label gleich mit. */
export const NEW_APP_TEMPLATE = `---
name: Neue App
about: Eine neue App von der Software Factory einrichten lassen
title: "Neue App: "
labels: new-app
---

Was soll die App können? Ein, zwei Sätze reichen. Name, Technik und Deployment klärt die Factory hier im Issue mit dir.
`;
const hubTemplateDone = new Set<string>();
async function ensureHubTemplate(repo: string) {
  if (hubTemplateDone.has(repo)) return;
  const path = ".github/ISSUE_TEMPLATE/neue-app.md";
  const exists = await gh(["api", `repos/${repo}/contents/${path}`, "--jq", ".sha"]).then(() => true).catch(() => false);
  if (!exists) {
    await gh(["api", "-X", "PUT", `repos/${repo}/contents/${path}`, "-f", "message=docs: Issue-Vorlage für neue Apps",
      "-f", `content=${Buffer.from(NEW_APP_TEMPLATE, "utf8").toString("base64")}`]);
    log("hub:template", { repo });
  }
  hubTemplateDone.add(repo);
}

async function tickHub(cfg: Config, containers: Container[], slots: { free: number }) {
  const hub = cfg.hub!.repo;
  await ensureRepo(cfg, hub, [NEW_APP_LABEL]);
  await ensureHubTemplate(hub).catch((e) => log("hub:template-error", { repo: hub, error: String(e) }));
  await adoptAssigned(cfg, hub, NEW_APP_LABEL[0]);
  const issues: Issue[] = JSON.parse(await gh(["issue", "list", "-R", hub, "--label", NEW_APP_LABEL[0], "--state", "open",
    "--json", "number,title,body,url,labels,comments,author", "--limit", "50"]));
  issues.sort((a, b) => a.number - b.number);
  const open = new Set(issues.map((i) => i.number));

  for (const c of containers.filter((c) => c.repo === hub && !open.has(c.issue))) {
    log("job:stopped", { repo: hub, issue: c.issue, reason: "Issue geschlossen oder Label entfernt" });
    await docker(["kill", c.name]).catch(() => {});
    await docker(["rm", "-f", c.name]).catch(() => {});
    slots.free++;
  }

  for (const issue of issues) {
    if (containers.some((c) => c.repo === hub && c.issue === issue.number)) {
      if (stageOf(issue)) await syncBoard(cfg, issue.url, stageOf(issue)!, "setup");
      continue;
    }
    // Neue Repos anlegen darf nur, wer der Factory Aufträge geben darf
    const author = issue.author?.login ?? "";
    if (!isTrusted(cfg, author)) {
      if (!issue.comments.some((c) => isFactoryComment(c) && c.body.includes(`${MARK}untrusted`))) {
        await comment(hub, issue.number, "untrusted", `⛔ ${author || "Unbekannt"} darf der Factory keine neuen Apps in Auftrag geben (\`allowedUsers\` in der Config).`);
      }
      continue;
    }
    await acknowledge(cfg, hub, issue);
    if (!stageOf(issue)) await setStage(hub, issue, "new");
    const current = stageOf(issue)!;
    await syncBoard(cfg, issue.url, current);

    // Erst klären (Phase Planung, ohne Repo), dann anlegen und einrichten (Phase Einrichtung)
    await adoptThumbsUp(cfg, hub, issue).catch((e) => log("thumbs:error", { repo: hub, issue: issue.number, error: String(e) }));
    const answered = humanCommentsSinceFactory(cfg, issue).length > 0;
    const hasRepo = !!getState(cfg, hub, issue.number).target;
    let phase: Phase = hasRepo ? "init" : "plan";
    let mode: Mode | null = null;
    let lost = false;
    if (current === "new") mode = "new";
    else if (current === "checking" || current === "working") { mode = "retry"; lost = true; } // Lauf verloren (z. B. Neustart)
    else if (current === "approved" && !hasRepo) { phase = "init"; mode = "new"; }             // geklärt: Repo anlegen
    else if (answered && current === "question") mode = "answer";
    else if (answered && current === "failed") mode = "retry";
    if (!mode || slots.free <= 0) continue;
    if (lost && !(await lostJob(cfg, hub, issue))) continue;
    // Die Planung arbeitet im Steuer-Repo; die Einrichtung muss mit einem frischen Klon des neuen Repos starten
    if (phase === "init" && mode === "new") rmSync(join(jobDir(cfg, hub, issue.number), "repo"), { recursive: true, force: true });
    if (phase === "plan") {
      await launch(cfg, hub, issue, "plan", mode);
      slots.free--;
      continue;
    }

    let target: string | null = null;
    try { target = await prepareApp(cfg, issue); }
    catch (e) {
      // Z. B. fehlende Rechte des Factory-Accounts in der Organisation: sichtbar machen statt jede Runde neu zu versuchen
      log("hub:error", { issue: issue.number, error: String(e) });
      await setStage(hub, issue, "failed");
      await syncBoard(cfg, issue.url, "failed");
      await comment(hub, issue.number, "failed:init", `### ⚠️ Das Repo konnte nicht angelegt werden\n\n\`\`\`\n${redact(String(e)).replace(/```/g, "'''").slice(0, 1500)}\n\`\`\`\n\n_Prüf die Rechte des Factory-Accounts in der Organisation (Repos anlegen erlaubt?) und schreib dann einen Kommentar, dann versucht sie es erneut._`);
      continue;
    }
    if (!target) continue;
    await launch(cfg, hub, issue, "init", mode, undefined, undefined, target);
    slots.free--;
  }
}

// ---------- Feature-Karte nach dem Merge ----------
// Feature-Branches ändern features/INDEX.md nicht (sonst Konflikte). Nach dem Merge setzt der Runner den Status
// des Features direkt auf dem Standard-Branch auf „Merged“.

/** Setzt in der Feature-Tabelle die Status-Spalte der Zeile mit dieser ID. Gibt null zurück, wenn es nichts zu ändern gibt. */
export function setIndexStatus(index: string, id: string, status: string): string | null {
  let changed = false;
  const out = index.split("\n").map((line) => {
    const cells = line.split("|");
    // | ID | Feature | Status | Ordner |  → cells: ["", ID, Feature, Status, Ordner, ""]
    if (cells.length < 5 || cells[1].trim().toUpperCase() !== id.toUpperCase()) return line;
    if (cells[3].trim() === status) return line;
    cells[3] = ` ${status} `;
    changed = true;
    return cells.join("|");
  }).join("\n");
  return changed ? out : null;
}

const FEATURES_START = "<!-- factory:features:start -->";
const FEATURES_END = "<!-- factory:features:end -->";

/** Liste der gemergten Features aus der Feature-Karte (ID, Name, Ordner). */
export function mergedFeatures(index: string): { id: string; name: string; folder: string }[] {
  return index.split("\n").map((l) => l.split("|").map((c) => c.trim())).filter((c) => c.length >= 5 && /^PROJ-\d+$/i.test(c[1]) && c[3] === "Merged")
    .map((c) => ({ id: c[1].toUpperCase(), name: c[2], folder: c[4] }));
}

/** Schreibt die Funktionen-Liste zwischen die Marker der README (oder hängt einen Abschnitt an). null = keine Änderung. */
export function readmeWithFeatures(readme: string, features: { id: string; name: string; folder: string }[]): string | null {
  const list = features.length
    ? features.map((f) => {
      // Ordner steht in der Feature-Karte meist in Backticks und ohne „features/“ davor
      const dir = f.folder.replace(/`/g, "").trim().replace(/\/?$/, "/");
      return `- ${f.name} ([${f.id}](${dir.startsWith("features/") ? dir : `features/${dir}`}spec.md))`;
    }).join("\n")
    : "_Noch keine Funktionen gemergt._";
  const block = `${FEATURES_START}\n${list}\n${FEATURES_END}`;
  const next = readme.includes(FEATURES_START) && readme.includes(FEATURES_END)
    ? readme.replace(new RegExp(`${FEATURES_START}[\\s\\S]*?${FEATURES_END}`), block)
    : `${readme.trimEnd()}\n\n## Funktionen\n\n${block}\n`;
  return next === readme ? null : next;
}

/** Branch vor Löschen und force-push schützen. Direkte Pushes und PR-Merges bleiben möglich (die Factory pusht Specs und die Einrichtung auf main).
 *  Klappt nur, wenn GitHub es für das Repo erlaubt (private Repos brauchen bei GitHub Free keinen Schutz-Zugriff); Fehler werden nur protokolliert. */
export async function protectBranch(repo: string, branch: string) {
  await gh(["api", "-X", "PUT", `repos/${repo}/branches/${encodeURIComponent(branch)}/protection`,
    "-F", "required_status_checks=null", "-F", "enforce_admins=false", "-F", "required_pull_request_reviews=null", "-F", "restrictions=null",
    "-F", "allow_force_pushes=false", "-F", "allow_deletions=false"])
    .then(() => log("branch:protected", { repo, branch }))
    .catch((e) => log("branch:protect-failed", { repo, branch, error: String(e).slice(0, 200) }));
}

// ---------- Sammel-Branch (stagingBranch) und Sammel-PR ----------
// Feature-PRs landen im Branch „test“. Ein Sammel-PR test → main fasst alle gemergten Stände zusammen; du mergst ihn, wenn du ausrollen willst.
// Danach holt die Factory main zurück in test, das Sammeln beginnt von vorn.

const stagingBranches = new Map<string, string>();
const stagingChecked = new Map<string, number>();
/** Aktiver Sammel-Branch eines Repos (undefined = Feature-PRs gehen direkt nach main). */
export const stagingOf = (repo: string) => stagingBranches.get(repo);

const RELEASE_MARK = "<!-- software-factory-release -->";
export function releaseText(prs: { number: number; title: string }[]): { title: string; body: string } {
  const ids = [...new Set(prs.flatMap((p) => p.title.match(/PROJ-\d+/gi) ?? []).map((x) => x.toUpperCase()))];
  const title = ids.length ? `Release: ${ids.join(", ")}` : `Release: ${prs.length} Änderung${prs.length === 1 ? "" : "en"}`;
  const list = prs.length ? prs.map((p) => `- #${p.number} ${p.title}`).join("\n") : "_Keine einzelnen PRs gefunden (Änderungen ohne PR)._";
  return { title, body: `### Sammel-PR für den Release\n\nEnthält alles, was seit dem letzten Release im Test-Branch gemergt wurde:\n\n${list}\n\n_Merge dieses PRs rollt aus (Build auf main). Danach beginnt das Sammeln von vorn. Die Factory pflegt diesen PR selbst._\n\n${RELEASE_MARK}` };
}

async function ensureStaging(cfg: Config, repo: string): Promise<string | undefined> {
  const name = cfg.stagingBranch;
  if (!name) return undefined;
  if (Date.now() - (stagingChecked.get(repo) ?? 0) < 60_000) return stagingBranches.get(repo);
  stagingChecked.set(repo, Date.now());
  const def = (await gh(["api", `repos/${repo}`, "--jq", ".default_branch"])).trim();
  // Nur eingerichtete App-Repos (Steuer-Repo und neue Repos ohne Grundgerüst bleiben auf main)
  const hasSetup = def && name !== def && await gh(["api", `repos/${repo}/contents/.factory/setup.json?ref=${encodeURIComponent(def)}`, "--jq", ".sha"]).then(() => true).catch(() => false);
  if (!hasSetup) { stagingBranches.delete(repo); return undefined; }
  const exists = await gh(["api", `repos/${repo}/branches/${encodeURIComponent(name)}`, "--jq", ".name"]).then(() => true).catch(() => false);
  if (!exists) {
    const sha = (await gh(["api", `repos/${repo}/commits/${encodeURIComponent(def)}`, "--jq", ".sha"])).trim();
    await gh(["api", "-X", "POST", `repos/${repo}/git/refs`, "-f", `ref=refs/heads/${name}`, "-f", `sha=${sha}`]);
    log("staging:created", { repo, branch: name, from: def });
    await protectBranch(repo, name);
  } else {
    // main holt der Sammel-Branch regelmäßig nach (Specs, Release-Merges), ohne Verlust
    const behind = Number((await gh(["api", `repos/${repo}/compare/${encodeURIComponent(name)}...${encodeURIComponent(def)}`, "--jq", ".ahead_by"]).catch(() => "0")).trim());
    if (behind > 0) {
      await gh(["api", "-X", "POST", `repos/${repo}/merges`, "-f", `base=${name}`, "-f", `head=${def}`, "-f", `commit_message=Merge ${def} into ${name}`])
        .then(() => log("staging:synced", { repo, branch: name, commits: behind }))
        .catch((e) => log("staging:sync-failed", { repo, branch: name, error: String(e).slice(0, 300) }));
    }
  }
  stagingBranches.set(repo, name);
  // Offene Factory-PRs gegen einen anderen Branch (z. B. main) auf den Sammel-Branch umstellen
  await (async () => {
    const prs = JSON.parse(await gh(["pr", "list", "-R", repo, "--state", "open", "--json", "number,baseRefName,headRefName", "--limit", "50"])) as { number: number; baseRefName: string; headRefName: string }[];
    for (const pr of prs) if (/^factory\//.test(pr.headRefName) && pr.baseRefName !== name) await retargetPr(repo, pr.number);
  })().catch((e) => log("pr:retarget-error", { repo, error: String(e).slice(0, 200) }));
  await ensureReleasePr(repo, def, name).catch((e) => log("release:error", { repo, error: String(e) }));
  return name;
}

/** Legt den Sammel-PR test → main an oder aktualisiert ihn, solange es Änderungen gibt. */
async function ensureReleasePr(repo: string, def: string, name: string) {
  const cmp = JSON.parse(await gh(["api", `repos/${repo}/compare/${encodeURIComponent(def)}...${encodeURIComponent(name)}`, "--jq", "{files: (.files | length), commits: [.commits[].sha]}"])) as { files: number; commits: string[] };
  if (!cmp.files) return; // nichts zu rollen aus
  const inRelease = new Set(cmp.commits);
  const merged = JSON.parse(await gh(["pr", "list", "-R", repo, "--base", name, "--state", "merged", "--json", "number,title,mergeCommit", "--limit", "100"])) as { number: number; title: string; mergeCommit?: { oid: string } }[];
  const { title, body } = releaseText(merged.filter((p) => p.mergeCommit && inRelease.has(p.mergeCommit.oid)).sort((a, b) => a.number - b.number));
  const open = JSON.parse(await gh(["pr", "list", "-R", repo, "--head", name, "--base", def, "--state", "open", "--json", "number,title,body"]))[0] as { number: number; title: string; body: string } | undefined;
  if (!open) {
    await gh(["api", "-X", "POST", `repos/${repo}/pulls`, "-f", `title=${title}`, "-f", `head=${name}`, "-f", `base=${def}`, "-f", `body=${body}`]);
    log("release:opened", { repo, title });
  } else if (open.title !== title || (open.body ?? "").trim() !== body.trim()) {
    await gh(["pr", "edit", String(open.number), "-R", repo, "--title", title, "--body", body]);
    log("release:updated", { repo, pr: open.number, title });
  }
}

async function updateFile(repo: string, path: string, change: (text: string) => string | null, message: string, branch?: string): Promise<boolean> {
  const file = JSON.parse(await gh(["api", `repos/${repo}/contents/${path}${branch ? `?ref=${encodeURIComponent(branch)}` : ""}`])) as { sha: string; content: string };
  const next = change(Buffer.from(file.content.replace(/\s/g, ""), "base64").toString("utf8"));
  if (!next) return false;
  await gh(["api", "-X", "PUT", `repos/${repo}/contents/${path}`,
    "-f", `message=${message}`, "-f", `content=${Buffer.from(next, "utf8").toString("base64")}`, "-f", `sha=${file.sha}`, ...(branch ? ["-f", `branch=${branch}`] : [])]);
  return true;
}

/** Feature-ID eines Issues: aus dem Titel, sonst aus dem Spec-Pfad („Spec: features/PROJ-7-…/spec.md“),
 *  sonst aus dem Titel oder Branch des gemergten PRs. Der Titel allein reicht nicht: Issues, die Nutzer ohne „PROJ-x:“ anlegen,
 *  werden nicht immer umbenannt. */
export function featureIdOf(issue: { title: string; body?: string; comments?: Comment[] }, pr?: { title?: string; headRefName?: string }, cfg?: Config): string | null {
  const id = (t?: string) => t?.match(/(?:^|[^A-Za-z0-9])(PROJ-\d+)\b/i)?.[1]?.toUpperCase() ?? null;
  const fromTitle = issue.title.match(/^\s*(PROJ-\d+)\b/i)?.[1]?.toUpperCase();
  if (fromTitle) return fromTitle;
  const texts = [issue.body ?? "", ...(issue.comments ?? []).filter((c) => isFactoryComment(c) || (cfg ? isTrusted(cfg, loginOf(c)) : false)).map((c) => c.body)];
  let spec: string | null = null;
  for (const t of texts) for (const m of t.matchAll(/^\s*Spec:\s*(\S+\.md)\s*$/gm)) spec = m[1];
  return id(spec?.split("/").find((part) => /^PROJ-\d+/i.test(part))) ?? id(pr?.title) ?? id(pr?.headRefName);
}

/** Nach dem Merge: Status in der Feature-Karte auf „Merged“ und die Funktionen-Liste in der README aktualisieren. */
/** Issue nach dem Merge schließen. GitHub tut das nur beim Merge in den Standard-Branch („Closes #…“), nicht in den Sammel-Branch. */
const closeCheckedDone = new Set<string>();
async function closeMergedIssue(repo: string, issue: { number: number }) {
  const staging = stagingOf(repo);
  const note = staging
    ? `<!-- software-factory:done:merge -->\n✅ In \`${staging}\` gemergt. Mit dem nächsten Release (Sammel-PR \`${staging}\` → main) kommt es nach main.`
    : `<!-- software-factory:done:merge -->\n✅ Gemergt.`;
  await gh(["issue", "close", String(issue.number), "-R", repo, "--reason", "completed", "--comment", note]);
  log("issue:closed", { repo, issue: issue.number });
}

async function markMerged(repo: string, issue: Issue, cfg?: Config) {
  let pr: { title?: string; headRefName?: string } | undefined;
  try { pr = JSON.parse(await gh(["pr", "list", "-R", repo, "--head", `factory/${issue.number}`, "--state", "merged", "--json", "title,headRefName"]))[0]; } catch {}
  const id = featureIdOf(issue, pr, cfg);
  if (!id) { log("index:no-id", { repo, issue: issue.number, title: issue.title }); return; }
  try {
    if (await updateFile(repo, "features/INDEX.md", (t) => setIndexStatus(t, id, "Merged"), `docs(${id}): Status Merged`, stagingOf(repo))) {
      log("index:merged", { repo, issue: issue.number, id });
    }
    const index = Buffer.from((await gh(["api", `repos/${repo}/contents/features/INDEX.md${stagingOf(repo) ? `?ref=${encodeURIComponent(stagingOf(repo)!)}` : ""}`, "--jq", ".content"])).replace(/\s/g, ""), "base64").toString("utf8");
    if (await updateFile(repo, "README.md", (t) => readmeWithFeatures(t, mergedFeatures(index)), `docs(${id}): Funktionen in der README`, stagingOf(repo))) {
      log("readme:updated", { repo, issue: issue.number, id });
    }
  } catch (e) {
    log("index:error", { repo, issue: issue.number, error: String(e) }); // z. B. keine INDEX.md im Repo
  }
}

// ---------- 👍 als Antwort ----------
// Ein 👍 einer berechtigten Person auf den letzten Kommentar der Factory gilt als kurze Antwort:
// Rückfrage → „Alle Vorschläge übernehmen“, Spec-Entwurf bzw. Review → „passt“, Fehlschlag → „Bitte erneut versuchen“.
// Die Factory schreibt die Antwort als Kommentar ins Issue (mit Kennzeichen), damit auch der Agent sie liest.
// GitHub schickt für Reaktionen keinen Webhook: erkannt wird das 👍 bei der nächsten Abfrage.

const PROXY = /<!-- software-factory-proxy: ([A-Za-z0-9-]+) -->/;

/** Text einer Antwort ohne Kennzeichen (bei 👍-Antworten nur die eigentliche Antwortzeile). */
export const answerText = (c: Comment) => PROXY.test(c.body) ? (c.body.replace(PROXY, "").trim().split("\n")[0] ?? "").trim() : c.body;

/** Welche Antwort ein 👍 im aktuellen Zustand bedeutet (null = keine). */
export function thumbsMeaning(stage: string | undefined, factoryComment: string): string | null {
  if (stage === "review") return "passt";
  if (stage === "question") return /Spec-Entwurf/.test(factoryComment) ? "passt" : "Alle Vorschläge übernehmen";
  if (stage === "failed") return "Bitte erneut versuchen";
  return null;
}

const thumbsChecked = new Map<string, number>();
/** Prüft, ob auf den letzten Kommentar der Factory ein 👍 kam, und schreibt dann die Antwort ins Issue. */
async function adoptThumbsUp(cfg: Config, repo: string, issue: Issue) {
  const meaning = (c: Comment) => thumbsMeaning(stageOf(issue), c.body);
  if (humanCommentsSinceFactory(cfg, issue).length) return;               // es gibt schon eine Antwort
  const last = [...issue.comments].reverse().find(isFactoryComment);
  const id = last?.url?.match(/#issuecomment-(\d+)/)?.[1];
  if (!last || !id || !meaning(last)) return;
  const key = `${repo}#${id}`;
  if (Date.now() - (thumbsChecked.get(key) ?? 0) < 20_000) return;        // nicht bei jedem schnellen Durchlauf fragen
  thumbsChecked.set(key, Date.now());
  const reactions = JSON.parse(await gh(["api", `repos/${repo}/issues/comments/${id}/reactions?content=%2B1&per_page=100`])) as { user: { login: string } }[];
  const by = reactions.map((r) => r.user?.login).find((l) => l && l !== FACTORY_LOGIN && isTrusted(cfg, l));
  if (!by) return;
  const text = meaning(last)!;
  const body = `<!-- software-factory-proxy: ${by} -->\n${text}\n\n<sub>👍 von @${by} auf den letzten Kommentar der Factory</sub>`;
  await gh(["issue", "comment", String(issue.number), "-R", repo, "--body-file", "-"], body);
  await gh(["api", "-X", "POST", `repos/${repo}/issues/comments/${id}/reactions`, "-f", "content=eyes"]).catch(() => {});
  issue.comments.push({ author: { login: FACTORY_LOGIN }, body, createdAt: new Date().toISOString() });
  log("thumbs:adopted", { repo, issue: issue.number, by, as: text });
}

// ---------- Freigabe per Kommentar und Konflikte ----------
// Im Status Review: Ein Kommentar wie `/merge` oder „passt“ gibt den PR frei, die Factory mergt ihn.
// Hat der PR Konflikte mit main, löst ein Bau-Lauf sie (auch ohne Freigabe), danach folgen Abnahme und ggf. der Merge.

/** Ist der Kommentar eine Freigabe? Nur, wenn er aus nichts anderem besteht (kein „passt nicht“, keine Sätze). */
export function isApproval(body: string): boolean {
  return /^\s*(\/?(merge|mergen|approve|approved|lgtm|ok|okay|freigabe|freigeben|freigegeben|bestätigt|bestätigen|passt)|👍|✅)[\s.!]*$/iu.test(body);
}

/** Merge nach Freigabe bzw. Konflikt erkennen. Gibt den Kopf-Stand zurück, wenn eine Konfliktlösung nötig ist. */
async function reviewAction(cfg: Config, repo: string, issue: Issue, pr: { number: number; url: string }): Promise<string | null> {
  const st = getState(cfg, repo, issue.number);
  const info = JSON.parse(await gh(["pr", "view", String(pr.number), "-R", repo, "--json", "mergeable,headRefOid"])) as { mergeable: string; headRefOid: string };
  if (info.mergeable === "CONFLICTING") {
    if (st.conflictFor === info.headRefOid) return null; // für diesen Stand schon versucht
    if ((st.conflictFixes ?? 0) >= 2) {
      if (!st.conflictGivenUp) {
        setState(cfg, repo, issue.number, { ...st, conflictGivenUp: true });
        await comment(repo, issue.number, "conflict",
          `### ⚠️ Konflikt mit main\n\nDer Pull Request ${pr.url} hat Konflikte, die die Factory zweimal nicht automatisch lösen konnte. Bitte selbst lösen, danach mergt sie auf deine Freigabe.`);
      }
      return null;
    }
    return info.headRefOid;
  }
  if (info.mergeable === "MERGEABLE" && (st.conflictFixes || st.conflictGivenUp)) {
    setState(cfg, repo, issue.number, { ...st, conflictFixes: 0, conflictGivenUp: false });
  }
  if (st.approved && info.mergeable === "MERGEABLE") {
    try {
      await gh(["pr", "merge", String(pr.number), "-R", repo, `--${cfg.mergeMethod ?? "squash"}`]);
      log("review:merged", { repo, issue: issue.number, pr: pr.number });
      await comment(repo, issue.number, "merged", `### ✅ Auf deine Freigabe gemergt: ${pr.url}`);
    } catch (e) {
      setState(cfg, repo, issue.number, { ...getState(cfg, repo, issue.number), approved: false });
      log("review:merge-error", { repo, issue: issue.number, error: String(e) });
      const detail = redact(String(e)).replace(/```/g, "'''").slice(0, 800);
      await comment(repo, issue.number, "merge-failed",
        "### ⚠️ Mergen hat nicht geklappt\n\n```\n" + detail + "\n```\n\n_Bitte im Pull Request selbst mergen oder die Ursache beheben und erneut `/merge` kommentieren._");
    }
  }
  return null;
}

// ---------- Abhängigkeiten zwischen Issues ----------
// Die Prüfung meldet `blocked --needs PROJ-1,#12`, wenn eine Voraussetzung noch nicht auf main ist.
// Der Runner prüft wartende Issues nach jedem Merge (und sonst alle 5 Minuten) und startet sie automatisch.

const NEEDS_MARK = /<!-- software-factory-needs: ([^>]*) -->/;
/** Worauf ein wartendes Issue wartet: aus dem letzten Warte-Kommentar der Factory. */
export function needsOf(issue: Issue): string[] {
  for (let i = issue.comments.length - 1; i >= 0; i--) {
    const c = issue.comments[i];
    if (!isFactoryComment(c)) continue;
    const m = c.body.match(NEEDS_MARK);
    if (m) return m[1].split(",").map((d) => d.trim().toUpperCase()).filter((d) => /^(PROJ-\d+|#\d+)$/.test(d));
  }
  return [];
}

/** Ist die Voraussetzung gemergt? `#12` = Factory-PR zu Issue 12, `PROJ-3` = Factory-PR eines Issues mit Titel „PROJ-3: …“. */
async function dependencyMerged(repo: string, dep: string): Promise<boolean> {
  let numbers: number[];
  if (dep.startsWith("#")) numbers = [Number(dep.slice(1))];
  else {
    // 1. Feature-Karte: Status „Merged“ (setzt die Factory nach jedem Merge, auch von Hand pflegbar)
    const index = await gh(["api", `repos/${repo}/contents/features/INDEX.md${stagingOf(repo) ? `?ref=${encodeURIComponent(stagingOf(repo)!)}` : ""}`, "--jq", ".content"])
      .then((c) => Buffer.from(c.replace(/\s/g, ""), "base64").toString("utf8")).catch(() => "");
    if (mergedFeatures(index).some((f) => f.id === dep.toUpperCase())) return true;
    // 2. Gemergter PR mit der ID im Titel („feat(PROJ-7): …“), falls die Karte noch nicht nachgezogen ist
    const prs = JSON.parse(await gh(["pr", "list", "-R", repo, "--state", "merged", "--search", `${dep} in:title`,
      "--json", "number,title", "--limit", "20"]).catch(() => "[]")) as { number: number; title: string }[];
    if (prs.some((p) => new RegExp(`(^|[^A-Za-z0-9])${dep}\\b`, "i").test(p.title))) return true;
    // 3. Issue, dessen Titel mit der ID beginnt, mit gemergtem PR
    const found = JSON.parse(await gh(["issue", "list", "-R", repo, "--state", "all", "--search", `${dep} in:title`,
      "--json", "number,title", "--limit", "20"])) as { number: number; title: string }[];
    numbers = found.filter((i) => new RegExp(`^\\s*${dep}\\b`, "i").test(i.title)).map((i) => i.number);
  }
  for (const n of numbers) if (await findPr(repo, n, "merged")) return true;
  return false;
}

/** Neuer Titel „PROJ-x: Name“ für ein Issue ohne ID im Titel (null = nichts zu tun). Der Name kommt aus der Überschrift der Spec
 *  („# PROJ-9: Mobiles Menü mit Animation“), sonst bleibt der bisherige Titel. */
export function titleWithId(title: string, specPath: string | null, specText = ""): string | null {
  if (/^\s*PROJ-\d+\b/i.test(title)) return null;
  const id = specPath?.split("/").find((part) => /^PROJ-\d+/i.test(part))?.match(/^(PROJ-\d+)/i)?.[1]?.toUpperCase();
  if (!id) return null;
  const heading = specText.match(/^#\s*PROJ-\d+\s*[:\-–]\s*(.+?)\s*$/im)?.[1];
  return `${id}: ${heading ?? title.trim()}`;
}
const titleRenamed = new Set<string>();
async function ensureTitleId(cfg: Config, repo: string, issue: Issue) {
  const key = `${repo}#${issue.number}`;
  if (titleRenamed.has(key) || /^\s*PROJ-\d+\b/i.test(issue.title)) return;
  const path = specPathOf(cfg, issue);
  if (!path) return;
  const text = await gh(["api", `repos/${repo}/contents/${path}`, "--jq", ".content"])
    .then((c) => Buffer.from(c.replace(/\s/g, ""), "base64").toString("utf8")).catch(() => "");
  const title = titleWithId(issue.title, path, text);
  titleRenamed.add(key); // höchstens einmal pro Issue und Runner-Start
  if (!title) return;
  await gh(["issue", "edit", String(issue.number), "-R", repo, "--title", title]);
  issue.title = title;
  log("title:renamed", { repo, issue: issue.number, title });
}

/** Pfad der Spec aus dem Issue: letzte Zeile `Spec: <pfad>` im Text oder in Kommentaren berechtigter Personen. */
export function specPathOf(cfg: Config, issue: Issue): string | null {
  // Text des Issues, Antworten berechtigter Personen und die Meldung „Spec angelegt“ der Factory
  const texts = [issue.body ?? "", ...issue.comments.filter((c) => isFactoryComment(c) || isTrusted(cfg, loginOf(c))).map((c) => c.body)];
  let path: string | null = null;
  for (const t of texts) for (const m of t.matchAll(/^\s*Spec:\s*(\S+\.md)\s*$/gm)) path = m[1];
  return path;
}

/** Feature-IDs aus dem Abschnitt „Abhängigkeiten“ einer Spec (ohne die eigene ID). Andere Abschnitte zählen nicht,
 *  damit z. B. „Außerhalb des Umfangs: Speichern (PROJ-2)“ nicht als Abhängigkeit gilt. */
export function specDependencies(spec: string, ownId?: string): string[] {
  const section = spec.match(/^##\s*Abhängigkeiten\s*$([\s\S]*?)(?=^##\s|(?![\s\S]))/m)?.[1] ?? "";
  // Nur Listenpunkte, die mit einer ID beginnen („- PROJ-1 (…)“, „- PROJ-2, PROJ-3: …“). Erwähnungen im Fließtext
  // wie „- Keine (deckt PROJ-1 bis PROJ-4 ab)“ sind keine Abhängigkeiten. Begründungen in Klammern zählen nicht.
  const ids: string[] = [];
  for (const line of section.split("\n")) {
    const item = line.match(/^\s*[-*]\s*(PROJ-\d+\b[^(:–—]*)/i)?.[1];
    if (item) for (const m of item.matchAll(/\bPROJ-\d+\b/gi)) ids.push(m[0].toUpperCase());
  }
  return [...new Set(ids)].filter((id) => id !== ownId?.toUpperCase());
}

/** Features, die laut Feature-Karte nicht mehr gebaut werden (verworfen, obsolet, in einem anderen enthalten). */
export function discardedFeatures(index: string): Set<string> {
  const out = new Set<string>();
  for (const line of index.split("\n")) {
    const c = line.split("|").map((x) => x.trim());
    if (c.length >= 5 && /^PROJ-\d+$/i.test(c[1]) && /verworfen|obsolet|entfällt|abgedeckt|enthalten in|in proj-\d+ enthalten/i.test(c[3])) out.add(c[1].toUpperCase());
  }
  return out;
}

async function discardedInRepo(repo: string): Promise<Set<string>> {
  const index = await gh(["api", `repos/${repo}/contents/features/INDEX.md`, "--jq", ".content"])
    .then((c) => Buffer.from(c.replace(/\s/g, ""), "base64").toString("utf8")).catch(() => "");
  return discardedFeatures(index);
}

/** Voraussetzungen laut Spec, die noch nicht gemergt sind. */
async function openDependencies(cfg: Config, repo: string, issue: Issue): Promise<string[]> {
  const path = specPathOf(cfg, issue);
  if (!path) return [];
  let spec = "";
  try { spec = Buffer.from((await gh(["api", `repos/${repo}/contents/${path}`, "--jq", ".content"])).replace(/\s/g, ""), "base64").toString("utf8"); }
  catch { return []; }
  const own = issue.title.match(/^\s*(PROJ-\d+)\b/i)?.[1];
  // Verworfene Features in der Feature-Karte sind keine Voraussetzung mehr
  const discarded = await discardedInRepo(repo);
  const open: string[] = [];
  for (const dep of specDependencies(spec, own)) {
    if (discarded.has(dep)) continue;
    if (!(await dependencyMerged(repo, dep))) open.push(dep);
  }
  return open;
}

/** Hat die Factory festgestellt, dass das Issue ein Fehlerbericht ist (kein Feature, braucht keine Spec)? */
export const isBugReport = (issue: Issue) => issue.comments.some((c) => isFactoryComment(c) && c.body.includes("<!-- software-factory-bug -->"));
/** Braucht das Issue zuerst eine Spec (Interview im Issue)? */
export const needsSpec = (cfg: Config, issue: Issue) => !specPathOf(cfg, issue) && !isBugReport(issue);

const depChecked = new Map<string, number>();

/** Issues, die dem Factory-Account zugewiesen sind, bekommen das Label (dann läuft alles wie gewohnt).
 *  Zuweisen dürfen bei GitHub nur Personen mit Schreib- bzw. Triage-Rechten im Repo. */
async function adoptAssigned(cfg: Config, repo: string, label: string) {
  if (!FACTORY_LOGIN) return;
  const assigned = JSON.parse(await gh(["issue", "list", "-R", repo, "--assignee", FACTORY_LOGIN, "--state", "open",
    "--json", "number,labels", "--limit", "50"])) as { number: number; labels: { name: string }[] }[];
  for (const i of assigned) {
    if (i.labels.some((l) => l.name === label)) continue;
    await gh(["issue", "edit", String(i.number), "-R", repo, "--add-label", label]);
    log("assign:adopted", { repo, issue: i.number, label });
  }
}

// ---------- Live-Arbeitsstand ----------
// Solange ein Job läuft, pflegt die Factory EINEN Kommentar im Issue (Plan und letzte Schritte des Agenten), alle 30 Sekunden neu.
// Bearbeiten löst keine Benachrichtigung aus. Nach dem Lauf bleibt ein eingeklapptes Protokoll.
const progressPushed = new Map<string, { at: number; body: string }>();
function readTail(path: string, bytes: number): string {
  try {
    const size = statSync(path).size;
    const fd = openSync(path, "r");
    try {
      const len = Math.min(size, bytes);
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, size - len);
      return buf.toString("utf8");
    } finally { closeSync(fd); }
  } catch { return ""; }
}
async function updateProgress(cfg: Config, repo: string, n: number, running: boolean) {
  const st = getState(cfg, repo, n);
  const key = `${repo}#${n}`;
  const file = join(jobDir(cfg, repo, n), "claude.jsonl");
  if (!running) {
    if (!st.progressId || st.progressDone) return;
    const body = renderProgressDone(activityOf(readTail(file, 3_000_000), 40), Date.now() - (st.progressStart ?? Date.now()));
    await gh(["api", "-X", "PATCH", `repos/${repo}/issues/comments/${st.progressId}`, "-f", `body=${body}`]);
    setState(cfg, repo, n, { ...st, progressDone: true });
    progressPushed.delete(key);
    return;
  }
  const prev = progressPushed.get(key);
  if (prev && Date.now() - prev.at < 30_000) return;
  let cur = st;
  if (!st.progressId || st.progressDone) cur = { ...st, progressId: undefined, progressDone: false, progressStart: Date.now() }; // neuer Lauf: neuer Kommentar
  const body = renderProgress(activityOf(readTail(file, 1_500_000)), Date.now() - (cur.progressStart ?? Date.now()));
  if (body === prev?.body) { progressPushed.set(key, { at: Date.now(), body }); return; }
  if (!cur.progressId) {
    const created = JSON.parse(await gh(["api", `repos/${repo}/issues/${n}/comments`, "-f", `body=${body}`])) as { id: number };
    cur = { ...cur, progressId: created.id };
    setState(cfg, repo, n, cur);
  } else {
    await gh(["api", "-X", "PATCH", `repos/${repo}/issues/comments/${cur.progressId}`, "-f", `body=${body}`]);
  }
  progressPushed.set(key, { at: Date.now(), body });
}

async function tickRepo(cfg: Config, repo: string, containers: Container[], slots: { free: number }) {
  await ensureStaging(cfg, repo).catch((e) => log("staging:error", { repo, error: String(e) }));
  await adoptAssigned(cfg, repo, cfg.label);
  const issues: Issue[] = JSON.parse(await gh(["issue", "list", "-R", repo, "--label", cfg.label, "--state", "open",
    "--json", "number,title,body,url,labels,comments", "--limit", "100"]));
  issues.sort((a, b) => a.number - b.number); // älteste zuerst
  const openNumbers = new Set(issues.map((i) => i.number));

  // Label entfernt oder Issue geschlossen → laufenden Job stoppen und als beendet erfassen
  for (const c of containers.filter((c) => c.repo === repo && !openNumbers.has(c.issue))) {
    log("job:stopped", { repo, issue: c.issue, reason: "Label entfernt oder Issue geschlossen" });
    await docker(["kill", c.name]).catch(() => {});
    await docker(["rm", "-f", c.name]).catch(() => {});
    slots.free++;
  }

  // Alte Labels aus der ersten Version umstellen
  for (const issue of issues) {
    const legacy = LEGACY[stageOf(issue) ?? ""];
    if (legacy) await setStage(repo, issue, legacy);
  }

  // Titel mit Feature-ID versehen („PROJ-9: …“), sobald eine Spec existiert: Abhängigkeiten und Status-Pflege finden Issues darüber
  for (const issue of issues) {
    await ensureTitleId(cfg, repo, issue).catch((e) => log("title:error", { repo, issue: issue.number, error: String(e) }));
  }

  // Fertige Issues, die noch offen sind (z. B. weil in den Sammel-Branch gemergt wurde): schließen, sobald der PR gemergt ist
  for (const issue of issues.filter((i) => stageOf(i) === "done")) {
    const key = `${repo}#${issue.number}`;
    if (closeCheckedDone.has(key)) continue;
    closeCheckedDone.add(key);
    if (await findPr(repo, issue.number, "merged").catch(() => undefined)) {
      await closeMergedIssue(repo, issue).catch((e) => { closeCheckedDone.delete(key); log("issue:close-error", { repo, issue: issue.number, error: String(e).slice(0, 200) }); });
    }
  }

  // Review abgeschlossen: PR gemergt → Fertig
  const closed: Issue[] = JSON.parse(await gh(["issue", "list", "-R", repo, "--label", "factory:review", "--state", "closed",
    "--json", "number,title,body,url,labels,comments", "--limit", "20"]));
  let mergedNow = false;
  for (const issue of [...closed, ...issues.filter((i) => stageOf(i) === "review")]) {
    if (await findPr(repo, issue.number, "merged")) {
      mergedNow = true;
      await setStage(repo, issue, "done");
      await markMerged(repo, issue, cfg);
      if (!closed.some((c) => c.number === issue.number)) await closeMergedIssue(repo, issue).catch((e) => log("issue:close-error", { repo, issue: issue.number, error: String(e).slice(0, 200) }));
      await syncBoard(cfg, issue.url, "done");
      rmSync(jobDir(cfg, repo, issue.number), { recursive: true, force: true });
      rmSync(scenarioDir(cfg, repo, issue.number), { recursive: true, force: true });
      rmSync(stateFile(cfg, repo, issue.number), { force: true });
      log("job:done", { repo, issue: issue.number });
    }
  }

  // Wartende Issues: nach einem Merge sofort, sonst alle 5 Minuten nachsehen, ob die Voraussetzungen gemergt sind
  const checkDeps = mergedNow || Date.now() - (depChecked.get(repo) ?? 0) > 5 * 60_000;
  const unblocked = new Set<number>();
  if (checkDeps) {
    depChecked.set(repo, Date.now());
    for (const issue of issues.filter((i) => stageOf(i) === "blocked")) {
      const needs = needsOf(issue);
      if (!needs.length) continue;
      // Wartet es nach einem automatischen Start erneut auf dasselbe, nicht noch einmal automatisch starten (keine Schleife)
      const st = getState(cfg, repo, issue.number);
      if (st.unblockedFor === needs.join(",")) continue;
      const open: string[] = [];
      const discarded = await discardedInRepo(repo);
      for (const dep of needs) if (!discarded.has(dep) && !(await dependencyMerged(repo, dep))) open.push(dep);
      if (!open.length) {
        unblocked.add(issue.number);
        setState(cfg, repo, issue.number, { ...st, unblockedFor: needs.join(",") });
        log("deps:ready", { repo, issue: issue.number, needs });
      }
    }
  }

  for (const issue of issues) {
    const status = stageOf(issue);
    const running = containers.find((c) => c.repo === repo && c.issue === issue.number && openNumbers.has(c.issue));
    if (running) {
      // Genauen Schritt aus dem laufenden Job aufs Board bringen
      const step = readJobJson(join(jobDir(cfg, repo, issue.number), "status.json"), 10_000)?.step || undefined;
      if (status) await syncBoard(cfg, issue.url, status, step);
      await updateProgress(cfg, repo, issue.number, true).catch((e) => log("progress:error", { repo, issue: issue.number, error: String(e).slice(0, 200) }));
      continue;
    }
    await updateProgress(cfg, repo, issue.number, false).catch((e) => log("progress:error", { repo, issue: issue.number, error: String(e).slice(0, 200) }));
    if (!status) { await setStage(repo, issue, "new"); }
    const current = stageOf(issue)!;
    await syncBoard(cfg, issue.url, current);
    if (current === "done") continue;

    // Was als Nächstes zu tun ist
    let phase: Phase | null = null;
    let mode: Mode = "new";
    let prUrl: string | undefined;
    let lost = false;
    let conflictHead: string | null = null;
    const marker = lastFactoryMarker(issue);
    await adoptThumbsUp(cfg, repo, issue).catch((e) => log("thumbs:error", { repo, issue: issue.number, error: String(e) }));
    const answered = humanCommentsSinceFactory(cfg, issue).length > 0;
    // Feature ohne Spec: zuerst Interview im Issue (Phase spec), sonst Prüfung
    const first: Phase = needsSpec(cfg, issue) ? "spec" : "check";
    if (current === "new") phase = first;
    else if (current === "checking") { phase = first; mode = "retry"; lost = true; }          // Prüf- bzw. Spec-Lauf verloren
    else if (current === "approved") phase = "build";
    else if (current === "working") {
      phase = "build";
      mode = marker?.status === "rework" ? "rework" : "retry";                                  // Rückgabe aus der Abnahme oder Job verloren
      lost = mode === "retry";
      if (mode === "rework") prUrl = (await findPr(repo, issue.number, "open"))?.url;
    }
    else if (current === "accepting") { phase = "accept"; prUrl = (await findPr(repo, issue.number, "open"))?.url; }
    else if (answered && current === "question") { phase = (marker?.phase as Phase) ?? "check"; mode = "answer"; }
    else if (answered && current === "rejected") { phase = first; mode = "answer"; }
    else if (current === "blocked" && answered) { phase = "check"; mode = "answer"; }         // Mensch meldet sich: neu prüfen
    else if (current === "blocked" && unblocked.has(issue.number)) { phase = "check"; mode = "unblocked"; }
    else if (answered && current === "failed") { phase = (marker?.phase as Phase) ?? "build"; mode = "retry"; }
    else if (current === "review") {
      const pr = await findPr(repo, issue.number, "open");
      if (pr) {
        const st = getState(cfg, repo, issue.number);
        // Auch Kommentare, die vor dem Review-Kommentar kamen (während Bau oder Abnahme), aber nicht im Prompt standen
        const humans = [...new Map([...humanCommentsSinceFactory(cfg, issue), ...missedComments(cfg, issue, st.seenAt)].map((c) => [c.url ?? c.createdAt, c])).values()]
          .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
        const last = humans[humans.length - 1];
        if (last && isApproval(answerText(last))) {
          if (!st.approved) { setState(cfg, repo, issue.number, { ...st, approved: true }); log("review:approved", { repo, issue: issue.number, by: loginOf(last) }); }
        } else if (last) {
          // Änderungswunsch: eine frühere Freigabe gilt nicht mehr
          if (st.approved) setState(cfg, repo, issue.number, { ...st, approved: false });
          prUrl = pr.url; phase = "build"; mode = "change-request";
        }
        if (!phase) {
          conflictHead = await reviewAction(cfg, repo, issue, pr);
          if (conflictHead) { prUrl = pr.url; phase = "build"; mode = "conflict"; }
        }
      }
    }
    if (!phase) continue;
    // Sofort sichtbar machen, dass das Issue bzw. die Antwort angekommen ist (auch wenn gerade kein Platz frei ist)
    if (mode === "new" || answered) await acknowledge(cfg, repo, issue);
    else if (mode === "change-request") await acknowledge(cfg, repo, issue, missedComments(cfg, issue, getState(cfg, repo, issue.number).seenAt).concat(humanCommentsSinceFactory(cfg, issue)));
    // Vor dem Bau: Steht in der Spec unter „Abhängigkeiten“ ein Feature, das noch nicht gemergt ist, wird gewartet
    if (phase === "build" && current === "approved") {
      const open = await openDependencies(cfg, repo, issue);
      if (open.length) {
        await setStage(repo, issue, "blocked");
        await syncBoard(cfg, issue.url, "blocked");
        await comment(repo, issue.number, "blocked:check",
          `<!-- software-factory-needs: ${open.join(",")} -->\n### ⏳ Wartet auf ${open.join(", ")}\n\nLaut Spec (Abschnitt „Abhängigkeiten“) baut dieses Feature auf ${open.join(", ")} auf. Das ist noch nicht auf main gemergt.\n\n_Die Factory prüft automatisch erneut und baut, sobald der Pull Request dazu gemergt ist. Du musst nichts tun._`);
        log("deps:waiting", { repo, issue: issue.number, needs: open });
        continue;
      }
    }
    // Ein gemeinsamer Platz-Pool für alle Phasen. Ohne freien Platz bleibt das Issue in seinem Status und kommt beim nächsten Durchlauf dran.
    if (slots.free <= 0) continue;
    if (lost && !(await lostJob(cfg, repo, issue))) continue;
    if (conflictHead) {
      const st = getState(cfg, repo, issue.number);
      setState(cfg, repo, issue.number, { ...st, conflictFor: conflictHead, conflictFixes: (st.conflictFixes ?? 0) + 1 });
      log("review:conflict", { repo, issue: issue.number, pr: prUrl });
    }

    if (phase === "accept") {
      if (!prUrl) prUrl = (await findPr(repo, issue.number, "open"))?.url;
      const reworks = reworksSinceApproval(issue);
      const last = reworks >= cfg.maxReworks;
      await launch(cfg, repo, issue, "accept", mode, prUrl,
        `Abnahme-Runde: ${reworks + 1}${last ? " (letzte Runde: keine Rückgabe mehr. Bestanden → accepted, sonst unresolved)" : ""}`);
    } else {
      // Spec-Interview: ausdrücklich sagen, ob der Entwurf freigegeben wurde
      const humans = humanCommentsSinceFactory(cfg, issue);
      const approvedDraft = phase === "spec" && marker?.status === "question" && humans.length > 0 && isApproval(answerText(humans[humans.length - 1]));
      const fast = phase === "spec" && issue.labels.some((l) => l.name === FAST_LABEL);
      await launch(cfg, repo, issue, phase, mode, prUrl,
        approvedDraft ? "Der Mensch hat den letzten Spec-Entwurf freigegeben. Lege die Spec genau so an, pushe sie auf den Standard-Branch (`$FACTORY_DEFAULT_BRANCH`) und melde spec-ready." : fast ? FAST_SPEC_TEXT : undefined);
    }
    slots.free--;
  }

  // Vorschauen können lange dauern (git, Docker): im Hintergrund, damit neue Issues und Antworten nicht darauf warten
  background(`preview:${repo}`, () => syncPreviews(cfg, repo, issues).catch((e) => log("preview:error", { repo, error: String(e) })));
}

/** Startet eine langsame Aufgabe im Hintergrund, höchstens eine pro Schlüssel gleichzeitig. */
const backgroundRunning = new Set<string>();
function background(key: string, fn: () => Promise<unknown>) {
  if (backgroundRunning.has(key)) return;
  backgroundRunning.add(key);
  const t0 = Date.now();
  void fn().catch((e) => log("background:error", { key, error: String(e) })).finally(() => {
    backgroundRunning.delete(key);
    const ms = Date.now() - t0;
    if (ms > 60_000) log("background:slow", { key, seconds: Math.round(ms / 1000) });
  });
}

let limitLogged = false;

async function tick(cfg: Config) {
  const tickStart = Date.now();
  let containers = await listContainers();

  // 1. Beendete Container auswerten, zu lange laufende stoppen und als Fehlschlag erfassen
  for (const c of containers) {
    try {
      if (!c.running) { await finish(cfg, c); continue; }
      const minutes = (Date.now() - Date.parse(c.startedAt)) / 60000;
      if (minutes > cfg.jobTimeoutMinutes) {
        log("job:timeout", { repo: c.repo, issue: c.issue, minutes: Math.round(minutes) });
        await docker(["kill", c.name]).catch(() => {});
        await finish(cfg, { ...c, running: false, exitCode: 137, finishedAt: new Date().toISOString() },
          `Zeitlimit von ${cfg.jobTimeoutMinutes} Minuten überschritten.`);
      }
    } catch (e) {
      log("finish:error", { repo: c.repo, issue: c.issue, error: String(e) });
    }
  }
  containers = (await listContainers()).filter((c) => c.running);
  const improving = await improveRunning(cfg);
  const slots = { free: cfg.maxParallel - containers.length - (improving ? 1 : 0) };
  // Während der Limit-Pause startet nichts Neues; Status, Board und Vorschauen laufen weiter
  const paused = pausedUntil(cfg);
  if (paused > Date.now()) {
    slots.free = 0;
    if (!limitLogged) { log("limit:waiting", { until: new Date(paused).toISOString() }); limitLogged = true; }
  } else if (limitLogged) { log("limit:resumed", {}); limitLogged = false; }

  // Neue Apps aus dem Steuer-Repo zuerst: sie sind meist schnell erledigt und schalten weitere Arbeit frei
  if (cfg.hub) {
    try { await tickHub(cfg, containers, slots); }
    catch (e) { log("hub:error", { repo: cfg.hub.repo, error: String(e) }); }
  }

  // Ein fehlerhaftes Repo darf die anderen nicht blockieren
  const allRepos = effectiveRepos(cfg, await discoverRepos(cfg));
  for (const repo of allRepos) {
    try {
      if (cfg.org) await ensureRepo(cfg, repo);
      await tickRepo(cfg, repo, containers, slots);
    }
    catch (e) {
      log("repo:error", { repo, error: String(e) });
      // Fehlt ein Label (z. B. Repo gelöscht und neu angelegt), beim nächsten Durchlauf neu einrichten
      if (/label|not found/i.test(String(e))) preparedRepos.delete(repo);
    }
  }

  // Aufräumen, Caddy, Dashboard und Verbesserungs-Lauf im Hintergrund: der nächste Durchlauf (neue Issues, Antworten) wartet nicht darauf
  const freeSlots = slots.free;
  background("housekeeping", async () => {
    await cleanupOrphanPreviews(cfg, allRepos).catch((e) => log("preview:error", { error: String(e) }));
    if (caddyDirty) { caddyDirty = false; await writeCaddy(cfg, await listPreviews()).catch((e) => log("preview:error", { error: String(e) })); }
    await refreshDashboard(cfg, allRepos).catch((e) => log("dashboard:error", { error: String(e) }));
    await maybeImprove(cfg, freeSlots).catch((e) => log("improve:error", { error: String(e) }));
  });
  const ms = Date.now() - tickStart;
  if (ms > 30_000) log("tick:slow", { seconds: Math.round(ms / 1000) });
}

// ---------- Dashboard ----------
// Eine Seite auf festem Port (4000, hinter Caddy mit Passwort): laufende Vorschauen, alle Repos mit offenen PRs und
// Issues, Start/Stopp der Vorschau von main. Die GitHub-Daten werden höchstens alle 2 Minuten neu geholt.

const DASH_PORT = 4000;
const DASH_TOKEN = randomBytes(16).toString("hex");
type DashRepoData = { url: string; prs: (DashItem & { head: string })[]; issues: DashItem[]; previewIssue?: DashItem; prodIssue?: DashItem; envVars?: EnvVar[] };

/** .env.example aus dem Standard-Branch: welche Variablen die App erwartet (null = keine Datei). */
async function fetchEnvExample(repo: string, ref?: string): Promise<EnvVar[] | undefined> {
  try {
    const path = `repos/${repo}/contents/.env.example${ref ? `?ref=${encodeURIComponent(ref)}` : ""}`;
    const b64 = (await gh(["api", path, "--jq", ".content"])).replace(/\s/g, "");
    return parseEnvExample(Buffer.from(b64, "base64").toString("utf8"));
  } catch { return undefined; }
}
/** Variablen aus main plus die, die nur in offenen PRs stehen (markiert mit from: "PR #n"). */
export function mergeEnvVars(main: EnvVar[] | undefined, prs: { pr: number; vars?: EnvVar[] }[]): EnvVar[] | undefined {
  const out = [...(main ?? [])];
  for (const { pr, vars } of prs) {
    for (const v of vars ?? []) {
      const known = out.find((x) => x.name === v.name);
      if (!known) out.push({ ...v, from: [`PR #${pr}`] });
      else if (known.from) known.from = [...known.from, `PR #${pr}`];
    }
  }
  return main || out.length ? out : undefined;
}
const dash = { at: 0, dirty: true, loaded: false, repos: new Map<string, DashRepoData>(), hubIssues: [] as DashItem[], message: "", messageAt: 0 };

// Live-Updates: offene Dashboard-Seiten hören auf /events. Geändert hat sich etwas, wenn die angezeigten Daten
// (ohne Uhrzeit) anders sind als beim letzten Mal; geprüft nach jeder GitHub-Aktualisierung und alle 5 Sekunden lokal.
const dashClients = new Set<ReadableStreamDefaultController<Uint8Array>>();
let dashSig = "";
const sseEncoder = new TextEncoder();
function dashSend(chunk: string) {
  for (const c of dashClients) { try { c.enqueue(sseEncoder.encode(chunk)); } catch { dashClients.delete(c); } }
}
export function dashSignature(d: DashData): string {
  const { updatedAt: _u, token: _t, ...rest } = d;
  return JSON.stringify(rest);
}
async function pushDashboard(cfg: Config) {
  if (!dashClients.size) { dashSig = ""; return; }
  const sig = dashSignature(await dashboardData(cfg));
  if (sig !== dashSig) {
    const first = dashSig === "";
    dashSig = sig;
    if (!first) dashSend("data: update\n\n");
  }
}
let dashKick: (() => void) | null = null;

let dashRefresh: Promise<void> | null = null;
/** Holt die GitHub-Daten fürs Dashboard (höchstens alle 2 Minuten, sofort wenn „dirty"). Läuft im eigenen Takt,
 *  damit ein langer Durchlauf der Hauptschleife die Liste nicht leer lässt. Schlägt ein Repo fehl, bleiben seine
 *  letzten Daten stehen, statt dass es aus der Liste verschwindet. */
function refreshDashboard(cfg: Config, repos: string[]): Promise<void> {
  if (!cfg.dashboard?.enabled && !cfg.preview) return Promise.resolve();
  if (dashRefresh) return dashRefresh;
  if (!dash.dirty && Date.now() - dash.at < 120_000) return Promise.resolve();
  dashRefresh = doRefreshDashboard(cfg, repos).finally(() => { dashRefresh = null; });
  return dashRefresh;
}

async function doRefreshDashboard(cfg: Config, repos: string[]) {
  dash.dirty = false;
  dash.at = Date.now();
  const next = new Map<string, DashRepoData>();
  await Promise.all(repos.map(async (repo) => {
    try {
      const [issues, prs, envVars] = await Promise.all([
        gh(["issue", "list", "-R", repo, "--state", "open", "--json", "number,title,url,labels", "--limit", "50"]).then((o) => JSON.parse(o) as Issue[]),
        gh(["pr", "list", "-R", repo, "--state", "open", "--json", "number,title,url,headRefName", "--limit", "30"])
          .then((o) => JSON.parse(o) as { number: number; title: string; url: string; headRefName: string }[]),
        fetchEnvExample(repo),
      ]);
      const preview = issues.find((i) => i.labels.some((l) => l.name === "preview"));
      const prodPreview = issues.find((i) => i.labels.some((l) => l.name === "preview-main"));
      // Variablen, die ein offener PR neu einführt (in main noch nicht vorhanden): sonst ließe sich die PR-Vorschau nicht einrichten
      const prVars = await Promise.all(prs.map(async (p) => ({ pr: p.number, vars: await fetchEnvExample(repo, p.headRefName) })));
      const allVars = mergeEnvVars(envVars, prVars);
      next.set(repo, {
        url: `https://github.com/${repo}`,
        issues: issues.filter((i) => i !== preview && i !== prodPreview).map((i) => ({ number: i.number, title: i.title, url: i.url, stage: stageOf(i) ?? undefined })),
        prs: prs.map((p) => ({ number: p.number, title: p.title, url: p.url, head: p.headRefName })),
        previewIssue: preview ? { number: preview.number, title: preview.title, url: preview.url } : undefined,
        prodIssue: prodPreview ? { number: prodPreview.number, title: prodPreview.title, url: prodPreview.url } : undefined,
        envVars: allVars,
      });
    } catch (e) {
      log("dashboard:error", { repo, error: String(e) });
      const old = dash.repos.get(repo);
      next.set(repo, old ?? { url: `https://github.com/${repo}`, prs: [], issues: [] });
      dash.dirty = true; // beim nächsten Takt erneut versuchen
    }
  }));
  dash.repos = next;
  dash.loaded = true;
  await pushDashboard(cfg).catch(() => {});
  if (cfg.hub) {
    try {
      const hubIssues = JSON.parse(await gh(["issue", "list", "-R", cfg.hub.repo, "--label", NEW_APP_LABEL[0], "--state", "open", "--json", "number,title,url,labels", "--limit", "30"])) as Issue[];
      dash.hubIssues = hubIssues.map((i) => ({ number: i.number, title: i.title, url: i.url, stage: stageOf(i) ?? undefined }));
    } catch (e) { log("dashboard:error", { repo: cfg.hub.repo, error: String(e) }); }
  }
}

// ---------- Öffentliche Freigabe ----------
// Ein kleiner Gateway-Server (nur 127.0.0.1) macht eine Vorschau mit Zugangscode erreichbar; Tailscale Funnel stellt ihn ins Internet.
// Im Dashboard (nur per VPN) erzeugt man die Freigabe. Drei falsche Codes sperren alles, bis eine neue Freigabe erzeugt wird.
let shares: ShareState | null = null;
const sharesFile = (cfg: Config) => join(cfg.dataDir, "shares.json");
const shareState = (cfg: Config): ShareState => (shares ??= loadShares(sharesFile(cfg)));
function setShareState(cfg: Config, state: ShareState) {
  shares = state;
  saveShares(sharesFile(cfg), state);
  dash.dirty = true;
}
let previewCache: { at: number; list: Preview[] } = { at: 0, list: [] };
async function cachedPreviews(): Promise<Preview[]> { // pro Seitenaufruf kämen sonst mehrere docker-Aufrufe zusammen
  if (Date.now() - previewCache.at > 3000) previewCache = { at: Date.now(), list: await listPreviews() };
  return previewCache.list;
}
const shareWhat = (issue: number, repo = "") => issue === PROD ? "main" : issue === 0 ? stagingOf(repo) ?? "main" : `PR #${issue}`;

function startShareGateway(cfg: Config) {
  if (!cfg.share) return;
  const handle = createGateway({
    get: () => shareState(cfg),
    set: (st) => setShareState(cfg, st),
    publicHost: new URL(cfg.share.url).host,
    port: async (share) => {
      const p = (await cachedPreviews()).find((x) => x.repo === share.repo && x.issue === share.issue && x.running);
      return p ? INTERNAL_PORT(p.slot) : null;
    },
    log: (event, data) => log(event, data),
  });
  const port = cfg.share.port ?? 8790;
  Bun.serve({ hostname: "127.0.0.1", port, idleTimeout: 120, maxRequestBodySize: 26 * 1024 * 1024, fetch: (req) => handle(req) });
  log("share:listening", { port, url: cfg.share.url });
}

function shareData(cfg: Config): DashShare | undefined {
  if (!cfg.share) return undefined;
  const fmt = new Intl.DateTimeFormat("de-DE", { timeZone: cfg.timeZone ?? "Europe/Berlin", dateStyle: "short", timeStyle: "short" });
  const st = prune(shareState(cfg), Date.now());
  return {
    url: cfg.share.url, locked: st.locked, failures: st.failures, max: MAX_FAILURES,
    lockedAt: st.lockedAt ? fmt.format(new Date(st.lockedAt)) : undefined,
    active: st.shares.map((x) => ({ id: x.id, repo: x.repo, what: `${x.repo.split("/")[1] ?? x.repo} · ${shareWhat(x.issue, x.repo)}`, expires: fmt.format(new Date(x.expiresAt)), link: "" })),
  };
}

/** Vorschau des Haupt-Branchs (bei Bedarf) starten: ein Issue mit Label „preview“. */
async function startMainPreview(repo: string, prod = false): Promise<string> {
  const label = prod ? "preview-main" : "preview";
  if (prod) await gh(["label", "create", label, "-R", repo, "--color", "0E8A16", "--description", "Factory: Vorschau von main (Produktiv) starten, solange dieses Issue offen ist", "--force"]).catch(() => {});
  const issueUrl = (await gh(["issue", "create", "-R", repo, "--title", prod ? "Vorschau von main" : `Vorschau von ${stagingOf(repo) ?? "main"}`, "--label", label,
    "--body", "Gestartet über das Dashboard der Software Factory. Issue schließen beendet die Vorschau."])).trim();
  log("dashboard:preview-start", { repo, issue: issueUrl });
  dash.dirty = true; wake(); dashKick?.();
  return issueUrl;
}

async function dashboardData(cfg: Config): Promise<DashData> {
  const previews = await listPreviews();
  const ready = await Promise.all(previews.map((p) => p.running ? previewReady(p.slot) : Promise.resolve(false)));
  const onDemand = cfg.preview?.main === "on-demand";
  const items: DashPreview[] = previews.map((p, i): DashPreview => {
    const r = dash.repos.get(p.repo);
    const link = previewLink(cfg, p.slot);
    if (p.issue === PROD) {
      return { repo: p.repo, kind: "main", prod: true, branch: "main", issue: r?.prodIssue?.number ?? 0, link, sha: p.sha, ready: ready[i],
        issueUrl: r?.prodIssue?.url, stoppable: !!r?.prodIssue, shareIssue: PROD };
    }
    if (p.issue === 0) {
      return { repo: p.repo, kind: "main", branch: stagingOf(p.repo), issue: r?.previewIssue?.number ?? 0, link, sha: p.sha, ready: ready[i],
        issueUrl: r?.previewIssue?.url, stoppable: onDemand && !!r?.previewIssue, shareIssue: 0 };
    }
    const pr = r?.prs.find((x) => x.head === `factory/${p.issue}`);
    return { repo: p.repo, kind: "pr", issue: p.issue, link, sha: p.sha, ready: ready[i], title: pr?.title,
      prUrl: pr?.url, issueUrl: `https://github.com/${p.repo}/issues/${p.issue}`, shareIssue: p.issue };
  }).sort((x, y) => x.repo.localeCompare(y.repo) || x.issue - y.issue);
  const stored = readStoredEnv(cfg);
  const repos: DashRepo[] = [...dash.repos.entries()].sort(([x], [y]) => x.localeCompare(y)).map(([repo, r]): DashRepo => {
    const main = items.find((p) => p.repo === repo && p.kind === "main" && !p.prod);
    const prod = items.find((p) => p.repo === repo && p.prod);
    return {
      repo, url: r.url, prs: r.prs, issues: r.issues, previewIssue: r.previewIssue, branch: stagingOf(repo), prodIssue: r.prodIssue, prodLink: prod?.ready ? prod.link : undefined,
      env: r.envVars?.length ? (() => {
        const have = previewEnv(cfg, repo, stored);
        const missing = r.envVars!.filter((v) => !(v.name in have)).map((v) => v.name);
        return { set: r.envVars!.length - missing.length, total: r.envVars!.length, missing };
      })() : undefined,
      mainLink: main?.ready ? main.link : undefined,
      mainMode: cfg.preview?.main === true || (main && !r.previewIssue) ? "always" : onDemand ? "on-demand" : "off",
    };
  });
  return {
    updatedAt: new Intl.DateTimeFormat("de-DE", { timeZone: cfg.timeZone ?? "Europe/Berlin", dateStyle: "short", timeStyle: "medium" }).format(new Date()),
    previews: items, repos, loading: !dash.loaded, token: DASH_TOKEN, version: factoryVersion || undefined, share: shareData(cfg),
    hub: cfg.hub ? { repo: cfg.hub.repo, url: `https://github.com/${cfg.hub.repo}`, issues: dash.hubIssues } : undefined,
    board: cfg.project ? `https://github.com/${cfg.project.owner.includes("/") ? cfg.project.owner : `orgs/${cfg.project.owner}`}/projects/${cfg.project.number}` : undefined,
    message: Date.now() - dash.messageAt < 120_000 ? dash.message : undefined,
  };
}

function startDashboard(cfg: Config) {
  if (!cfg.preview) return;
  const refresh = async () => {
    const live = (() => { try { return loadConfig(); } catch { return cfg; } })();
    await refreshDashboard(live, effectiveRepos(live, await discoverRepos(live))).catch((e) => log("dashboard:error", { error: String(e) }));
  };
  void refresh();
  setInterval(() => void refresh(), 30_000);
  // Vorschauen starten/werden fertig ohne GitHub-Ereignis: lokal prüfen (nur docker und Port, kein GitHub)
  setInterval(() => void pushDashboard(cfg).catch(() => {}), 5_000);
  setInterval(() => dashSend("event: ping\ndata: \n\n"), 25_000);
  // Webhook: kurz warten (GitHub liefert neue Daten mit kleiner Verzögerung), dann sofort neu laden
  let kickTimer: ReturnType<typeof setTimeout> | null = null;
  dashKick = () => {
    if (kickTimer) clearTimeout(kickTimer);
    kickTimer = setTimeout(() => { kickTimer = null; dash.dirty = true; void refresh(); }, 2_000);
  };
  const port = cfg.dashboard?.port ?? 8788;
  const isAndroid = (req: Request) => /Android/i.test(req.headers.get("user-agent") ?? "");
  const back = (msg: string) => { dash.message = msg; dash.messageAt = Date.now(); return new Response(null, { status: 303, headers: { location: "/" } }); };
  Bun.serve({
    hostname: "127.0.0.1", port, idleTimeout: 0, // SSE-Verbindungen offen halten
    async fetch(req) {
      const url = new URL(req.url);
      try {
        if (req.method === "GET" && url.pathname === "/events") {
          let ctrl: ReadableStreamDefaultController<Uint8Array>;
          const stream = new ReadableStream<Uint8Array>({
            start(c) { ctrl = c; dashClients.add(c); c.enqueue(sseEncoder.encode("retry: 3000\n\n")); void pushDashboard(cfg).catch(() => {}); },
            cancel() { dashClients.delete(ctrl); },
          });
          req.signal.addEventListener("abort", () => dashClients.delete(ctrl));
          return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" } });
        }
        if (req.method === "GET" && url.pathname === "/vendor/qrcode.js") {
          return new Response(Bun.file(join(FACTORY_DIR, "runner", "vendor", "qrcode.js")),
            { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "max-age=86400" } });
        }
        if (req.method === "POST" && (url.pathname === "/share/create" || url.pathname === "/share/revoke")) {
          if (!cfg.share) return new Response("Öffentliche Freigabe ist nicht eingeschaltet (share in der Config)", { status: 400 });
          const form = await req.formData();
          if (form.get("token") !== DASH_TOKEN) return back("Sitzung abgelaufen, bitte erneut versuchen.");
          if (url.pathname === "/share/revoke") {
            setShareState(cfg, revokeShare(shareState(cfg), String(form.get("id") ?? "")));
            log("share:revoked", {});
            dashKick?.();
            return back("Freigabe widerrufen.");
          }
          const repo = String(form.get("repo") ?? "");
          const issue = Number(form.get("issue"));
          const hours = Math.min(168, Math.max(1, Number(form.get("hours")) || 24));
          const running = (await listPreviews()).find((p) => p.repo === repo && p.issue === issue && p.running);
          if (!dash.repos.has(repo) || !Number.isInteger(issue) || issue < PROD) return back("Diese Vorschau läuft nicht (mehr).");
          if (!running) {
            // „Starten und teilen“: nur für die Vorschau des Haupt-Branchs. Der Link steht sofort, der Gateway zeigt „startet gerade“, bis sie läuft.
            const starting = issue === 0 ? !!dash.repos.get(repo)?.previewIssue : issue === PROD && !!dash.repos.get(repo)?.prodIssue;
            if (!starting) {
              if (issue > 0 || form.get("start") !== "1") return back("Diese Vorschau läuft nicht (mehr).");
              if (cfg.preview?.main !== "on-demand") return back("Starten geht nur mit preview.main = on-demand. Läuft die Vorschau dauerhaft, kannst du sie direkt teilen.");
              if (issue === PROD && !stagingOf(repo)) return back("Eine eigene main-Vorschau gibt es nur mit Sammel-Branch (stagingBranch).");
              await startMainPreview(repo, issue === PROD);
            }
          }
          const made = createShare(shareState(cfg), { repo, issue, hours, now: Date.now() });
          setShareState(cfg, made.state);
          log("share:created", { repo, issue, hours }); // nie den Code loggen
          dashKick?.();
          const expires = new Intl.DateTimeFormat("de-DE", { timeZone: cfg.timeZone ?? "Europe/Berlin", dateStyle: "short", timeStyle: "short" }).format(new Date(made.share.expiresAt));
          return new Response(renderSharePage({ repo, what: shareWhat(issue, repo), token: made.token, link: `${cfg.share.url.replace(/\/$/, "")}/s/${made.token}`, expires, back: "/" }),
            { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
        }
        if (url.pathname === "/env") {
          const live = (() => { try { return loadConfig(); } catch { return cfg; } })();
          let repo = url.searchParams.get("repo") ?? "";
          let message: string | undefined;
          if (req.method === "POST") {
            const form = await req.formData();
            repo = String(form.get("repo") ?? "");
            if (form.get("token") !== DASH_TOKEN) message = "Sitzung abgelaufen, bitte erneut speichern.";
            else if (dash.repos.has(repo)) {
              const all = readStoredEnv(live);
              const raw = [...form.entries()].map(([k, v]) => [k, String(v)] as [string, string]);
              const hashed = await hashFormPasswords(raw, dash.repos.get(repo)?.envVars ?? []);
              const { values, error } = hashed.error ? { values: {}, error: hashed.error } : applyEnvForm(all[repo] ?? {}, hashed.form);
              if (error) message = esc(error);
              else {
                if (Object.keys(values).length) all[repo] = values; else delete all[repo];
                writeStoredEnv(live, all);
                log("dashboard:env-saved", { repo, names: Object.keys(values) }); // nur Namen, keine Werte
                const running = (await listPreviews()).filter((p) => p.repo === repo);
                message = running.length
                  ? `Gespeichert. Neustart mit den neuen Werten (1–2 Minuten): ${running.map((p) => p.issue === PROD ? "main (Produktiv)" : p.issue === 0 ? stagingOf(repo) ?? "main" : `Vorschau zu #${p.issue}`).join(", ")}.`
                  : "Gespeichert. Gerade läuft keine Vorschau; die Werte gelten beim nächsten Start.";
                dash.dirty = true; wake(); dashKick?.();
              }
            }
          }
          if (!dash.repos.has(repo)) return new Response("unbekanntes Repo", { status: 400 });
          const r = dash.repos.get(repo)!;
          const fromConfig = Object.keys(previewEnv(live, repo, {}));
          return new Response(renderEnvPage({ repo, token: DASH_TOKEN, vars: r.envVars ?? [], values: readStoredEnv(live)[repo] ?? {},
            fromConfig, exampleFound: !!r.envVars, message }),
            { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
        }
        if (req.method === "GET" && url.pathname === "/") {
          return new Response(renderDashboard(await dashboardData(cfg), { android: isAndroid(req) }), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
        }
        if (req.method === "POST" && (url.pathname === "/preview/start" || url.pathname === "/preview/stop")) {
          const form = await req.formData();
          if (form.get("token") !== DASH_TOKEN) return back("Sitzung abgelaufen, bitte erneut versuchen.");
          const repo = String(form.get("repo") ?? "");
          if (!dash.repos.has(repo)) return new Response("unbekanntes Repo", { status: 400 });
          if (url.pathname === "/preview/start") {
            if (cfg.preview?.main !== "on-demand") return back("Vorschau bei Bedarf ist nicht eingeschaltet (preview.main = on-demand).");
            const prod = form.get("prod") === "1";
            if (prod && !stagingOf(repo)) return back("Eine eigene main-Vorschau gibt es nur mit Sammel-Branch (stagingBranch).");
            if (prod ? dash.repos.get(repo)?.prodIssue : dash.repos.get(repo)?.previewIssue) return back("Diese Vorschau läuft schon oder startet gerade.");
            const issueUrl = await startMainPreview(repo, prod);
            return back(`Vorschau für <b>${esc(repo)}</b> wird gebaut (1–2 Minuten): <a href="${esc(githubHref(issueUrl, isAndroid(req)))}">Issue</a>`);
          }
          const n = Number(form.get("issue"));
          const issue = JSON.parse(await gh(["issue", "view", String(n), "-R", repo, "--json", "labels,state"])) as { labels: { name: string }[]; state: string };
          if (!Number.isInteger(n) || !issue.labels.some((l) => l.name === "preview" || l.name === "preview-main")) return new Response("kein Vorschau-Issue", { status: 400 });
          await gh(["issue", "close", String(n), "-R", repo, "--comment", "Über das Dashboard beendet."]);
          log("dashboard:preview-stop", { repo, issue: n });
          dash.dirty = true; wake(); dashKick?.();
          return back(`Vorschau für <b>${esc(repo)}</b> wird beendet.`);
        }
        return new Response("not found", { status: 404 });
      } catch (e) {
        log("dashboard:error", { error: String(e) });
        return new Response("Fehler: " + esc(String(e)).slice(0, 500), { status: 500 });
      }
    },
  });
  log("dashboard:listening", { port, url: `${cfg.preview.domain ? "https" : "http"}://${cfg.preview.domain ?? cfg.preview.host}:${DASH_PORT}/` });
}

// ---------- Automatisches Update ----------
// Ein systemd-Timer (scripts/factory-update.sh) prüft alle 2 Minuten, ob main der Factory neuer ist, und rollt dann aus,
// sobald kein Agent arbeitet. Nach einem Push (Webhook) stößt der Runner die Prüfung sofort an.
const FACTORY_DIR = resolve(dirname(decodeURIComponent(new URL(import.meta.url).pathname)), "..");
const UPDATE_TIMER = "/etc/systemd/system/factory-update.timer";
let updateTimer: ReturnType<typeof setTimeout> | null = null;
// Die Software Factory WebUI läuft auf derselben VM und hat einen eigenen Update-Dienst. Der Webhook der Organisation
// meldet jeden Push, also stößt er auch deren Prüfung an (die holt nur etwas, wenn es neue Commits gibt).
const WEBUI_UPDATE_UNIT = "/etc/systemd/system/software-factory-webui-update.service";
function requestUpdate(cfg: Config) {
  const factory = cfg.autoUpdate !== false && existsSync(UPDATE_TIMER);
  const webui = existsSync(WEBUI_UPDATE_UNIT);
  if (!factory && !webui) return;
  if (updateTimer) clearTimeout(updateTimer);
  // Kurz warten: Bei einem Merge kommen mehrere Ereignisse, und GitHub braucht einen Moment für den neuen Stand
  updateTimer = setTimeout(() => {
    updateTimer = null;
    const start = (unit: string) => run(["systemctl", "start", "--no-block", unit]).catch((e) => log("update:error", { unit, error: String(e) }));
    if (factory) start("factory-update.service");
    if (webui) start("software-factory-webui-update.service");
  }, 15_000);
}
async function ensureAutoUpdate(cfg: Config) {
  if (cfg.autoUpdate === false || existsSync(UPDATE_TIMER) || process.getuid?.() !== 0) return;
  try {
    await run(["sh", join(FACTORY_DIR, "scripts", "install-autoupdate.sh")]);
    log("update:installed", { timer: UPDATE_TIMER });
  } catch (e) { log("update:error", { error: String(e) }); }
}
let factoryVersion = "";
async function readVersion() {
  try { factoryVersion = (await run(["git", "-C", FACTORY_DIR, "log", "-1", "--format=%h · %s"])).trim(); } catch {}
}

// ---------- Webhook: sofort reagieren statt auf die nächste Abfrage zu warten ----------
// GitHub schickt bei Issues, Kommentaren und PRs eine Nachricht. Der Runner prüft nur die Signatur und
// startet daraufhin sofort einen Durchlauf. Den Inhalt der Nachricht nutzt er nicht (keine neue Angriffsfläche).

const WAKE_EVENTS = new Set(["issues", "issue_comment", "pull_request", "pull_request_review", "push"]);
let wakeResolve: (() => void) | null = null;
let wakePending = false;

function wake() {
  if (wakeResolve) { const r = wakeResolve; wakeResolve = null; r(); }
  else wakePending = true;
}

/** Schläft bis zur nächsten Abfrage oder bis ein Webhook eintrifft. */
async function sleepOrWake(ms: number) {
  if (wakePending) { wakePending = false; await Bun.sleep(1000); return; }
  const woke = await Promise.race([Bun.sleep(ms).then(() => false), new Promise<boolean>((r) => { wakeResolve = () => r(true); })]);
  wakeResolve = null;
  if (woke) await Bun.sleep(1000); // kurz sammeln: mehrere Ereignisse eines Klicks in einem Durchlauf
}

/** Prüft die Signatur von GitHub (Header X-Hub-Signature-256). */
export function verifySignature(secret: string, body: string, header: string | null): boolean {
  if (!secret || !header?.startsWith("sha256=")) return false;
  const expected = Buffer.from("sha256=" + createHmac("sha256", secret).update(body).digest("hex"));
  const got = Buffer.from(header);
  return expected.length === got.length && timingSafeEqual(expected, got);
}

function startWebhook(cfg: Config) {
  const wh = cfg.webhook;
  if (!wh?.secret) return;
  const path = wh.path ?? "/github";
  Bun.serve({
    hostname: wh.host ?? "127.0.0.1", port: wh.port ?? 8787,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method !== "POST" || url.pathname !== path) return new Response("not found", { status: 404 });
      const body = await req.text();
      if (body.length > 5_000_000 || !verifySignature(wh.secret, body, req.headers.get("x-hub-signature-256"))) {
        return new Response("invalid signature", { status: 401 });
      }
      const event = req.headers.get("x-github-event") ?? "";
      // Der Live-Arbeitsstand ändert sich alle 30 Sekunden: das soll die Factory nicht jedes Mal aufwecken
      const progressOnly = event === "issue_comment" && (() => { try { return String(JSON.parse(body)?.comment?.body ?? "").includes(PROGRESS_MARK); } catch { return false; } })();
      if (WAKE_EVENTS.has(event) && !progressOnly) { dash.dirty = true; wake(); dashKick?.(); }
      if (event === "push") requestUpdate(cfg);
      return new Response("ok", { status: 202 });
    },
  });
  log("webhook:listening", { host: wh.host ?? "127.0.0.1", port: wh.port ?? 8787, path });
}

// ---------- Eingangsbestätigung ----------
// Sobald die Factory einen Kommentar oder ein neues Issue übernimmt, reagiert sie mit 👀. So sieht man sofort,
// dass es angekommen ist, auch wenn die eigentliche Antwort des Agenten noch etwas dauert.

const acknowledged = new Set<string>();
async function acknowledge(cfg: Config, repo: string, issue: Issue, humansIn?: Comment[]) {
  const humans = humansIn ?? humanCommentsSinceFactory(cfg, issue);
  const last = humans[humans.length - 1];
  const id = last?.url?.match(/#issuecomment-(\d+)/)?.[1];
  const key = id ? `${repo}#c${id}` : `${repo}#${issue.number}`;
  if (acknowledged.has(key)) return;
  if (!id && issue.comments.some(isFactoryComment)) { acknowledged.add(key); return; } // Issue wurde schon früher übernommen
  const endpoint = id ? `repos/${repo}/issues/comments/${id}/reactions` : `repos/${repo}/issues/${issue.number}/reactions`;
  await gh(["api", "-X", "POST", endpoint, "-f", "content=eyes"]).catch((e) => log("ack:error", { repo, issue: issue.number, error: String(e) }));
  acknowledged.add(key);
}

async function main() {
  const once = process.argv.includes("--once");
  let cfg = loadConfig();
  if (!process.env.CLAUDE_CODE_OAUTH_TOKEN && !process.env.ANTHROPIC_API_KEY) {
    log("config:error", { error: "Weder CLAUDE_CODE_OAUTH_TOKEN noch ANTHROPIC_API_KEY gesetzt" });
    process.exit(1);
  }
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN && process.env.ANTHROPIC_API_KEY) {
    log("config:warning", { warning: "Beide Login-Arten gesetzt. Es wird nur CLAUDE_CODE_OAUTH_TOKEN an die Jobs gegeben." });
  }
  CONTAINER_UID = Number((await docker(["run", "--rm", "--entrypoint", "id", cfg.image, "-u"])).trim());
  FACTORY_LOGIN = (await gh(["api", "user", "--jq", ".login"])).trim();
  await initBoard(cfg);
  log("runner:started", {
    login: FACTORY_LOGIN, allowedUsers: cfg.allowedUsers ?? [],
    preview: cfg.preview ? previewLink(cfg, 1).replace(/:4001$/, ":4001…") : "aus",
    containerUid: CONTAINER_UID, repos: cfg.repos, maxParallel: cfg.maxParallel, model: cfg.model, workflow: cfg.workflow,
    ...(cfg.org ? { org: cfg.org.name, topic: cfg.org.topic ?? DEFAULT_TOPIC } : {}),
    ...(cfg.hub ? { hub: cfg.hub.repo, template: cfg.hub.template } : {}),
    webhook: cfg.webhook?.secret ? "an" : "aus",
  });
  startWebhook(cfg);
  startDashboard(cfg);
  startShareGateway(cfg);
  await readVersion();
  log("runner:version", { version: factoryVersion });
  await ensureAutoUpdate(cfg);
  while (true) {
    try {
      cfg = loadConfig();
      await tick(cfg);
    } catch (e) {
      log("tick:error", { error: String(e) });
    }
    if (once) { while (backgroundRunning.size) await Bun.sleep(500); break; }
    await sleepOrWake(cfg.pollSeconds * 1000);
  }
}

export { finish, tick }; // für Tests

if ((import.meta as any).main) main();
