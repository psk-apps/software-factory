import { createHmac, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, type Config } from "./config.ts";
import { Orchestrator } from "./orchestrator.ts";
import { runTurn, stopTurn } from "./runner.ts";
import { Store } from "./store.ts";
import { STATE_LABEL } from "./pipeline.ts";

const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), "..", "public");
const log = (event: string, data: Record<string, unknown> = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), event, ...data }));
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".json": "application/json", ".webmanifest": "application/manifest+json" };

async function sh(cmd: string[], cwd?: string): Promise<string> {
  const p = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  const [o, e, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(e.trim() || `${cmd[0]} → ${code}`);
  return o;
}

export function createApp(cfg: Config, orch: Orchestrator, store: Store) {
  const cookieValue = createHmac("sha256", cfg.password).update("sfw-session").digest("hex");
  const authed = (req: Request) => {
    const c = /(?:^|; )sfw=([0-9a-f]{64})/.exec(req.headers.get("cookie") ?? "")?.[1];
    return !!c && timingSafeEqual(Buffer.from(c), Buffer.from(cookieValue));
  };
  const failures = new Map<string, { n: number; until: number }>();

  async function api(req: Request, url: URL): Promise<Response> {
    const path = url.pathname;
    if (path === "/api/login" && req.method === "POST") {
      const ip = req.headers.get("x-forwarded-for") ?? "lokal";
      const f = failures.get(ip);
      if (f && f.until > Date.now()) return json({ error: "Zu viele Versuche, bitte kurz warten" }, 429);
      const body = (await req.json().catch(() => ({}))) as { password?: string };
      const a = Buffer.from(String(body.password ?? "")), b = Buffer.from(cfg.password);
      if (a.length === b.length && timingSafeEqual(a, b)) {
        failures.delete(ip);
        return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json", "set-cookie": `sfw=${cookieValue}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000` } });
      }
      const n = (f?.n ?? 0) + 1; failures.set(ip, { n, until: n >= 5 ? Date.now() + 60_000 : 0 });
      return json({ error: "Falsches Passwort" }, 401);
    }
    if (!authed(req)) return json({ error: "Nicht angemeldet" }, 401);

    if (path === "/api/state") return json({ repos: cfg.repos, tasks: store.list(), labels: STATE_LABEL });
    if (path === "/api/tasks" && req.method === "POST") {
      const b = (await req.json()) as { repo: string; text: string; fast?: boolean; mode?: "chat" | "auftrag" };
      try { return json(orch.create({ repo: b.repo, text: b.text, fast: !!b.fast, mode: b.mode === "chat" ? "chat" : "auftrag" })); }
      catch (e) { return json({ error: String((e as Error).message) }, 400); }
    }
    if (path === "/api/stream") return sse(req, "*", null);
    const m = /^\/api\/tasks\/([a-z0-9]+)(?:\/(\w+))?$/.exec(path);
    if (m) {
      const [, id, action] = m;
      const task = store.get(id);
      if (!task) return json({ error: "Nicht gefunden" }, 404);
      try {
        if (!action && req.method === "GET") return json({ task, events: store.events(id) });
        if (action === "stream") return sse(req, id, task);
        if (action === "message" && req.method === "POST") { orch.message(id, String(((await req.json()) as any).text ?? "")); return json({ ok: true }); }
        if (action === "approve" && req.method === "POST") { orch.approve(id); return json({ ok: true }); }
        if (action === "stop" && req.method === "POST") { await orch.stop(id); return json({ ok: true }); }
        if (action === "close" && req.method === "POST") { orch.close(id); return json({ ok: true }); }
        if (action === "diff") {
          const repoDir = join(store.workDir(id), "repo");
          if (!existsSync(repoDir)) return json({ diff: "" });
          const diff = await sh(["git", "diff", "--no-color", `origin/${task.base}...HEAD`], repoDir).catch(() => "");
          return json({ diff: diff.slice(0, 300_000), truncated: diff.length > 300_000 });
        }
        if (action === "merge" && req.method === "POST") {
          if (task.state !== "review" || !task.pr) return json({ error: "Kein Pull Request zum Mergen" }, 400);
          await sh(["gh", "pr", "merge", task.pr, "--merge"]);
          orch.markMerged(id);
          return json({ ok: true });
        }
      } catch (e) { return json({ error: String((e as Error).message) }, 409); }
    }
    return json({ error: "Nicht gefunden" }, 404);
  }

  /** Server-Sent Events: erst alles Gespeicherte seit Last-Event-ID, dann live. */
  function sse(req: Request, key: string, task: unknown): Response {
    const since = Number(req.headers.get("last-event-id") ?? new URL(req.url).searchParams.get("since") ?? 0);
    let off: (() => void) | undefined, ping: ReturnType<typeof setInterval>;
    const enc = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        const send = (e: any) => { try { c.enqueue(enc.encode(`${e.seq && !e.live ? `id: ${e.seq}\n` : ""}data: ${JSON.stringify(e)}\n\n`)); } catch {} };
        c.enqueue(enc.encode("retry: 2000\n\n"));
        off = orch.bus.on(key, send);
        if (key !== "*") for (const e of store.events(key, since)) send(e);
        ping = setInterval(() => { try { c.enqueue(enc.encode(": ping\n\n")); } catch {} }, 20_000);
      },
      cancel() { off?.(); clearInterval(ping); },
    });
    void task;
    return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache", "x-accel-buffering": "no" } });
  }

  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/api/")) { try { return await api(req, url); } catch (e) { log("api:error", { error: String(e) }); return json({ error: "Interner Fehler" }, 500); } }
    const file = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    if (file.includes("..")) return new Response("nicht gefunden", { status: 404 });
    const f = join(PUBLIC, file);
    if (!existsSync(f)) return new Response("nicht gefunden", { status: 404 });
    return new Response(readFileSync(f), { headers: { "content-type": TYPES[file.slice(file.lastIndexOf("."))] ?? "application/octet-stream", "cache-control": "no-cache" } });
  };
}

if ((import.meta as any).main) {
  const cfg = loadConfig();
  const store = new Store(cfg.dataDir);
  const notify = async (title: string, body: string, task: { id: string }) => {
    if (!cfg.ntfy) return;
    await fetch(cfg.ntfy, { method: "POST", body: body || title, headers: { Title: encodeURIComponent(title).replace(/%20/g, " ").slice(0, 200), ...(cfg.publicUrl ? { Click: `${cfg.publicUrl}/#${task.id}` } : {}) } }).catch(() => {});
  };
  const orch = new Orchestrator({ cfg, store, runTurn, stop: (id) => stopTurn(cfg, id), notify });
  orch.recover();
  const handler = createApp(cfg, orch, store);
  Bun.serve({ hostname: cfg.host, port: cfg.port, idleTimeout: 0, fetch: handler });
  log("webui:listening", { host: cfg.host, port: cfg.port, repos: cfg.repos });
}
