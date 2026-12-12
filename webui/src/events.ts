// Übersetzt die Zeilen von `claude -p --output-format stream-json --include-partial-messages` in Ereignisse für die Oberfläche.
// Reine Funktionen, ohne Bun-Abhängigkeit: einfach testbar.

export type UiEvent =
  | { k: "session"; id: string }
  | { k: "delta"; text: string }                    // Text, der gerade getippt wird (nur live, wird nicht gespeichert)
  | { k: "thinking" }                               // Claude denkt nach (nur live)
  | { k: "text"; text: string }                     // fertiger Textblock
  | { k: "tool"; id: string; name: string; label: string }
  | { k: "tool-result"; id: string; ok: boolean; snippet: string }
  | { k: "result"; ok: boolean; text: string; costUsd: number | null; ms: number | null; turns: number | null };

const short = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
const rel = (p: unknown) => String(p ?? "").replace(/^\/work\/repo\//, "");

/** Kurzer, verständlicher Text für einen Werkzeugaufruf. */
export function toolLabel(name: string, input: any): string {
  const i = input ?? {};
  switch (name) {
    case "Bash": return "$ " + short(String(i.command ?? "").replace(/^cd \/work\/repo(\/\S*)? ?(&&|;) ?/, "").replace(/\s+/g, " "), 140);
    case "Read": return "Liest " + rel(i.file_path);
    case "Edit": case "MultiEdit": return "Ändert " + rel(i.file_path);
    case "Write": return "Schreibt " + rel(i.file_path);
    case "Grep": return `Sucht „${short(String(i.pattern ?? ""), 60)}“`;
    case "Glob": return "Sucht Dateien " + short(String(i.pattern ?? ""), 60);
    case "WebFetch": return "Lädt " + short(String(i.url ?? ""), 80);
    case "WebSearch": return `Websuche „${short(String(i.query ?? ""), 60)}“`;
    case "Task": return "Teilaufgabe: " + short(String(i.description ?? ""), 80);
    case "TodoWrite": return "Aktualisiert die Aufgabenliste";
    case "Skill": return "Skill " + String(i.skill ?? i.command ?? "");
    default: return name;
  }
}

const textOf = (c: unknown): string =>
  typeof c === "string" ? c : Array.isArray(c) ? c.map((x) => (typeof x === "string" ? x : x?.text ?? "")).join("\n") : "";

export function parseLine(line: string): UiEvent[] {
  let o: any;
  try { o = JSON.parse(line); } catch { return []; }
  if (!o || typeof o !== "object") return [];
  if (o.type === "system" && o.subtype === "init" && o.session_id) return [{ k: "session", id: String(o.session_id) }];
  if (o.type === "stream_event") {
    const d = o.event?.delta;
    if (o.event?.type === "content_block_delta") {
      if (d?.type === "text_delta" && d.text) return [{ k: "delta", text: String(d.text) }];
      if (d?.type === "thinking_delta") return [{ k: "thinking" }];
    }
    return [];
  }
  if (o.type === "assistant") {
    const out: UiEvent[] = [];
    for (const b of o.message?.content ?? []) {
      if (b.type === "text" && String(b.text ?? "").trim()) out.push({ k: "text", text: String(b.text) });
      else if (b.type === "tool_use") out.push({ k: "tool", id: String(b.id), name: String(b.name), label: toolLabel(b.name, b.input) });
    }
    return out;
  }
  if (o.type === "user") {
    const out: UiEvent[] = [];
    for (const b of o.message?.content ?? []) {
      if (b?.type === "tool_result") out.push({ k: "tool-result", id: String(b.tool_use_id), ok: !b.is_error, snippet: short(textOf(b.content).trim(), 300) });
    }
    return out;
  }
  if (o.type === "result") {
    return [{ k: "result", ok: !o.is_error, text: typeof o.result === "string" ? o.result : "", costUsd: o.total_cost_usd ?? null, ms: o.duration_ms ?? null, turns: o.num_turns ?? null }];
  }
  return [];
}
