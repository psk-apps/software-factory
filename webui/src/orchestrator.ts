// Steuert Aufgaben: startet Läufe, verkettet Phasen (Spec → Bau → Abnahme), speichert Ereignisse und verteilt sie live.
import type { Config } from "./config.ts";
import { decide, slug, type Kind, type Phase, type Report, type State, type Task } from "./pipeline.ts";
import { buildPrompt, isApproval } from "./prompts.ts";
import type { Live, RunTurn } from "./runner.ts";
import type { Store, StoredEvent } from "./store.ts";

export type Wire = StoredEvent | (Live & { live: true });
type Listener = (e: Wire) => void;

export class Bus {
  private subs = new Map<string, Set<Listener>>();
  on(key: string, fn: Listener) { (this.subs.get(key) ?? this.subs.set(key, new Set()).get(key)!).add(fn); return () => this.subs.get(key)?.delete(fn); }
  emit(key: string, e: Wire) { for (const fn of this.subs.get(key) ?? []) { try { fn(e); } catch {} } }
}

export type Deps = {
  cfg: Config; store: Store; runTurn: RunTurn; stop: (id: string) => Promise<void>;
  notify?: (title: string, body: string, task: Task) => Promise<void> | void;
  now?: () => Date;
};

export class Orchestrator {
  bus = new Bus();
  private running = 0;
  private waiters: (() => void)[] = [];
  private active = new Set<string>();
  private d: Deps;
  constructor(d: Deps) { this.d = d; }

  private now = () => (this.d.now?.() ?? new Date()).toISOString();

  /** Nach einem Neustart: Läufe, die niemand mehr überwacht, als abgebrochen markieren. */
  recover() {
    for (const t of this.d.store.list()) {
      if (t.state === "running" || t.state === "queued") {
        this.d.stop(t.id).catch(() => {});
        this.update(t, { state: "idle", runningSince: undefined });
        this.record(t.id, { k: "notice", text: "Die Factory wurde neu gestartet, der Lauf wurde abgebrochen. Schreib weiter, dann setzt Claude fort." });
      }
    }
  }

  private update(t: Task, patch: Partial<Task>): Task {
    Object.assign(t, patch, { updatedAt: this.now() });
    this.d.store.save(t);
    this.bus.emit("*", { seq: 0, t: this.now(), k: "task", task: t });
    return t;
  }
  private record(id: string, ev: Record<string, unknown>) {
    const full = this.d.store.append(id, ev);
    this.bus.emit(id, full);
    return full;
  }
  private live(id: string, e: Live) { this.bus.emit(id, { ...e, live: true } as Wire); }

  stagingFor(repo: string, branches?: string[]): string {
    return this.d.cfg.stagingBranch[repo] ?? "test";
  }

  create(input: { repo: string; text: string; fast: boolean; mode: "chat" | "auftrag" }): Task {
    if (!this.d.cfg.repos.includes(input.repo)) throw new Error("Unbekanntes Repo");
    const text = input.text.trim();
    if (!text) throw new Error("Bitte beschreibe die Aufgabe");
    const title = text.split("\n")[0].slice(0, 80);
    const id = Math.random().toString(36).slice(2, 8);
    const t: Task = {
      id, repo: input.repo, title, branch: `webui/${slug(title)}-${id}`, base: this.stagingFor(input.repo),
      mode: input.mode, fast: input.fast, phase: "chat", state: "idle", reworks: 0, costUsd: 0,
      createdAt: this.now(), updatedAt: this.now(),
    };
    const phase: Phase = input.mode === "chat" ? "chat" : input.fast ? "build" : "spec";
    t.phase = phase;
    this.d.store.save(t);
    this.record(id, { k: "user", text });
    this.bus.emit("*", { seq: 0, t: this.now(), k: "task", task: t });
    void this.drive(id, phase, "new", text);
    return t;
  }

  /** Nachricht des Menschen: setzt je nach Zustand die passende Phase fort. */
  message(id: string, text: string): void {
    const t = this.get(id);
    if (this.active.has(id) || t.state === "running" || t.state === "queued") throw new Error("Claude arbeitet noch. Drück Stopp, wenn du eingreifen willst.");
    if (t.state === "merged" || t.state === "closed") throw new Error("Diese Aufgabe ist abgeschlossen");
    text = text.trim(); if (!text) throw new Error("Leere Nachricht");
    this.record(id, { k: "user", text });
    if (t.state === "draft" && isApproval(text)) return void this.approve(id, false);
    if (t.state === "review") { this.update(t, { reworks: 0 }); void this.drive(id, "build", "change", text); return; }
    const phase: Phase = t.phase === "accept" ? "build" : t.phase;
    void this.drive(id, phase, "answer", text);
  }

  approve(id: string, announce = true): void {
    const t = this.get(id);
    if (t.state !== "draft") throw new Error("Es gibt nichts freizugeben");
    if (announce) this.record(id, { k: "user", text: "👍 Spec freigegeben" });
    void this.drive(id, "spec", "approve", "");
  }

  async stop(id: string) {
    const t = this.get(id);
    if (!this.active.has(id)) return;
    await this.d.stop(id);
    this.record(id, { k: "notice", text: "Du hast den Lauf gestoppt." });
    void t;
  }

  /** Mergen und Abschluss; der Aufrufer führt das eigentliche `gh pr merge` aus. */
  markMerged(id: string) {
    const t = this.get(id);
    this.update(t, { state: "merged" });
    this.record(id, { k: "notice", text: "Der Pull Request wurde gemergt." });
  }
  close(id: string) {
    const t = this.get(id);
    this.update(t, { state: "closed" });
    this.record(id, { k: "notice", text: "Aufgabe geschlossen." });
  }

  get(id: string): Task {
    const t = this.d.store.get(id);
    if (!t) throw new Error("Aufgabe nicht gefunden");
    return t;
  }

  private async slot() {
    if (this.running >= this.d.cfg.maxParallel) await new Promise<void>((r) => this.waiters.push(r));
    this.running++;
  }
  private release() { this.running--; this.waiters.shift()?.(); }

  /** Eine oder mehrere Phasen nacheinander ausführen, bis ein Mensch gebraucht wird. */
  async drive(id: string, phase: Phase, kind: Kind, text: string) {
    if (this.active.has(id)) return;
    this.active.add(id);
    try {
      while (true) {
        let t = this.get(id);
        t = this.update(t, { phase, state: "queued" });
        if (this.running >= this.d.cfg.maxParallel) this.live(id, { k: "status", text: `Wartet auf einen freien Platz (${this.running} Läufe aktiv)` });
        await this.slot();
        let res;
        try {
          t = this.update(this.get(id), { state: "running", runningSince: this.now() });
          this.record(id, { k: "phase", phase, kind });
          const last = phase === "accept" && t.reworks >= this.d.cfg.maxReworks;
          const prompt = buildPrompt(t, phase, kind, text, last);
          res = await this.d.runTurn(this.d.cfg, {
            task: t, phase, prompt, resume: phase === "accept" ? undefined : t.session, workDir: this.d.store.workDir(id),
            emit: (e) => {
              if (e.k === "delta" || e.k === "thinking" || e.k === "status") return this.live(id, e);
              if (e.k === "tool-result" && e.ok) return;       // erfolgreiche Ergebnisse nicht speichern
              if (e.k === "session" || e.k === "result") return;
              this.record(id, e);
            },
          });
        } finally { this.release(); }

        t = this.get(id);
        const patch: Partial<Task> = { costUsd: t.costUsd + res.costUsd, runningSince: undefined };
        if (res.session && phase !== "accept") patch.session = res.session;
        if (res.stopped) {
          this.update(t, { ...patch, state: "idle" });
          return;
        }
        const report: Report | null = res.report;
        const d = decide(t, report, this.d.cfg.maxReworks);
        const state: State = d.state;
        this.update(t, { ...patch, state, summary: d.summary ?? (res.error ? res.error.slice(0, 200) : t.summary), ...(d.pr ?? report?.pr ? { pr: d.pr ?? report?.pr } : {}), ...(d.reworks !== undefined ? { reworks: d.reworks } : {}), ...(d.specApproved ? { specApproved: true } : {}) });
        this.record(id, { k: "report", phase, status: report?.status ?? "none", summary: report?.summary ?? "", question: report?.question ?? "", body: report?.body ?? "", pr: report?.pr ?? "", error: report ? "" : res.error ?? "", costUsd: res.costUsd });
        await this.tell(state, this.get(id));
        if (!d.next) return;
        phase = d.next.phase; kind = d.next.kind;
        text = d.next.kind === "rework" ? report?.body || report?.summary || "" : "";
      }
    } catch (e) {
      const t = this.d.store.get(id);
      if (t) { this.update(t, { state: "failed", summary: String(e).slice(0, 200), runningSince: undefined }); this.record(id, { k: "notice", text: `Fehler: ${String(e).slice(0, 300)}` }); }
    } finally { this.active.delete(id); }
  }

  private async tell(state: State, t: Task) {
    const text: Partial<Record<State, string>> = { question: "Claude hat eine Rückfrage", draft: "Spec-Entwurf wartet auf dich", review: "Bereit zum Review", failed: "Fehlgeschlagen" };
    if (text[state]) await Promise.resolve(this.d.notify?.(`${t.title.slice(0, 50)}: ${text[state]}`, t.summary ?? "", t)).catch(() => {});
  }
}
