// Ablauf einer Aufgabe: welche Phase folgt auf welches Ergebnis. Reine Funktionen, ohne Seiteneffekte.

export type Phase = "chat" | "spec" | "build" | "accept";
export type State = "idle" | "queued" | "running" | "question" | "draft" | "review" | "failed" | "merged" | "closed";

export type Report = { status: string; summary?: string; pr?: string; question?: string; body?: string; spec?: string };

export type Task = {
  id: string; repo: string; title: string;
  branch: string; base: string;
  mode: "chat" | "auftrag"; fast: boolean;
  phase: Phase; state: State;
  session?: string;            // Claude-Sitzung für Chat, Spec und Bau (die Abnahme beginnt immer neu)
  pr?: string; reworks: number; costUsd: number;
  summary?: string;            // letzte Zusammenfassung für die Liste
  specApproved?: boolean;
  runningSince?: string; createdAt: string; updatedAt: string;
};

export type Kind = "new" | "answer" | "approve" | "rework" | "change";
export type Next = { phase: Phase; kind: Kind } | null;
export type Decision = { state: State; next: Next; summary?: string; pr?: string; reworks?: number; specApproved?: boolean };

/** Was passiert nach einem Lauf? `report` ist das, was der Agent mit sfw-report gemeldet hat (null = nichts gemeldet). */
export function decide(task: Pick<Task, "phase" | "fast" | "reworks" | "mode">, report: Report | null, maxReworks: number): Decision {
  const summary = report?.summary;
  if (report?.status === "failed") return { state: "failed", next: null, summary };
  if (report?.status === "question") return { state: "question", next: null, summary };
  switch (task.phase) {
    case "chat":
      return { state: "idle", next: null, summary };
    case "spec":
      if (report?.status === "draft") return { state: "draft", next: null, summary };
      if (report?.status === "spec-ready") return { state: "running", next: { phase: "build", kind: "new" }, summary, specApproved: true };
      break;
    case "build":
      if (report?.status === "built") return { state: "running", next: { phase: "accept", kind: "new" }, summary, pr: report.pr };
      break;
    case "accept":
      if (report?.status === "accepted") return { state: "review", next: null, summary };
      if (report?.status === "unresolved") return { state: "review", next: null, summary };
      if (report?.status === "rework") {
        if (task.reworks >= maxReworks) return { state: "review", next: null, summary: `Abnahme nicht bestanden, nach ${maxReworks} Runden entscheidest du. ${summary ?? ""}`.trim() };
        return { state: "running", next: { phase: "build", kind: "rework" }, summary, reworks: task.reworks + 1 };
      }
      break;
  }
  return { state: "failed", next: null, summary: "Der Lauf hat kein gültiges Ergebnis gemeldet." };
}

export const STATE_LABEL: Record<State, string> = {
  idle: "Bereit", queued: "Wartet", running: "Arbeitet", question: "Rückfrage", draft: "Spec prüfen",
  review: "Bereit zum Review", failed: "Fehlgeschlagen", merged: "Gemergt", closed: "Geschlossen",
};

export const slug = (s: string) =>
  s.toLowerCase().replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/ß/g, "ss").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "aufgabe";
