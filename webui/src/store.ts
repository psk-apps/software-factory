import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Task } from "./pipeline.ts";

/** Gespeicherte Ereignisse einer Aufgabe: Nachrichten, Phasen, Werkzeugschritte, Berichte (kein Live-Tippen). */
export type StoredEvent = { seq: number; t: string; [k: string]: unknown };

export class Store {
  private seqs = new Map<string, number>();
  private root: string;
  constructor(root: string) { this.root = root; mkdirSync(join(root, "tasks"), { recursive: true }); }

  dir(id: string) { return join(this.root, "tasks", id); }
  workDir(id: string) { return join(this.dir(id), "work"); }

  save(task: Task) {
    mkdirSync(this.dir(task.id), { recursive: true });
    const f = join(this.dir(task.id), "task.json");
    writeFileSync(f + ".tmp", JSON.stringify(task, null, 2)); renameSync(f + ".tmp", f); // atomar
  }
  get(id: string): Task | null {
    try { return JSON.parse(readFileSync(join(this.dir(id), "task.json"), "utf8")); } catch { return null; }
  }
  list(): Task[] {
    const base = join(this.root, "tasks");
    return readdirSync(base).map((id) => this.get(id)).filter((t): t is Task => !!t).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  append(id: string, ev: Record<string, unknown>): StoredEvent {
    const seq = this.nextSeq(id);
    const full: StoredEvent = { seq, t: new Date().toISOString(), ...ev };
    mkdirSync(this.dir(id), { recursive: true });
    appendFileSync(join(this.dir(id), "events.jsonl"), JSON.stringify(full) + "\n");
    return full;
  }
  events(id: string, since = 0): StoredEvent[] {
    const f = join(this.dir(id), "events.jsonl");
    if (!existsSync(f)) return [];
    return readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as StoredEvent).filter((e) => e.seq > since);
  }
  private nextSeq(id: string): number {
    let n = this.seqs.get(id);
    if (n === undefined) n = this.events(id).at(-1)?.seq ?? 0;
    this.seqs.set(id, n + 1);
    return n + 1;
  }
}
