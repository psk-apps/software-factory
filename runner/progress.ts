// Live-Arbeitsstand: aus dem Protokoll des Agenten (stream-json) wird ein kurzer, lesbarer Stand für einen Issue-Kommentar.
// Reine Funktionen, ohne GitHub und Dateizugriff (die hängen in main.ts).

export const PROGRESS_MARK = "<!-- software-factory-progress -->";

export type Todo = { text: string; status: "done" | "doing" | "todo" };
export type Activity = { lines: string[]; todos: Todo[]; steps: number };

/** Zugangsdaten gehören nicht in einen Kommentar: Tokens und „secret=…“-Zuweisungen unkenntlich machen. */
export function redact(text: string): string {
  return text
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-ant-[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9]{20,})\b/g, "…")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer …")
    .replace(/\b([A-Za-z0-9_]*(?:PASS(?:WORD|WD)?|SECRET|TOKEN|API_?KEY|PRIVATE_?KEY|CREDENTIAL)[A-Za-z0-9_]*)\s*[=:]\s*("[^"]*"|'[^']*'|\S+)/gi, "$1=…");
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s);
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
const rel = (p: unknown) => String(p ?? "").replace(/^\/work\/repo\//, "").replace(/^\/work\//, "");

/** Was ein Werkzeugaufruf des Agenten tut, in einer Zeile. */
export function describeTool(name: string, input: any): string | null {
  const i = input ?? {};
  switch (name) {
    case "Read": return `📖 Liest ${rel(i.file_path)}`;
    case "Edit": case "MultiEdit": case "NotebookEdit": return `✏️ Ändert ${rel(i.file_path ?? i.notebook_path)}`;
    case "Write": return `📝 Schreibt ${rel(i.file_path)}`;
    case "Bash": return `⚙️ \`${clip(redact(oneLine(String(i.command ?? ""))), 100)}\``;
    case "Grep": return `🔎 Sucht „${clip(redact(oneLine(String(i.pattern ?? ""))), 60)}“`;
    case "Glob": return `🔎 Sucht Dateien ${clip(oneLine(String(i.pattern ?? "")), 60)}`;
    case "WebSearch": return `🌐 Sucht im Web: ${clip(oneLine(String(i.query ?? "")), 70)}`;
    case "WebFetch": return `🌐 Liest ${clip(oneLine(String(i.url ?? "")), 80)}`;
    case "Task": case "Agent": return `🤖 Unteragent: ${clip(oneLine(String(i.description ?? "")), 70)}`;
    case "TodoWrite": case "TaskCreate": case "TaskUpdate": return null; // erscheint als Plan
    default: return `🔧 ${name}`;
  }
}

/** Liest das Protokoll (eine JSON-Zeile je Ereignis) und liefert die letzten Schritte, den Plan und die Anzahl der Schritte. */
export function activityOf(jsonl: string, max = 10): Activity {
  const all: string[] = [];
  let todos: Todo[] = [];
  let steps = 0;
  for (const raw of jsonl.split("\n")) {
    if (!raw.startsWith("{")) continue;
    let ev: any;
    try { ev = JSON.parse(raw); } catch { continue; } // abgeschnittene Zeile am Anfang des Ausschnitts
    if (ev?.type !== "assistant" || !Array.isArray(ev.message?.content)) continue;
    for (const block of ev.message.content) {
      if (block?.type === "text" && typeof block.text === "string") {
        const t = oneLine(block.text);
        if (t.length >= 12) all.push(`💬 ${clip(redact(t), 180)}`);
      } else if (block?.type === "tool_use") {
        steps++;
        if (block.name === "TodoWrite" && Array.isArray(block.input?.todos)) {
          todos = block.input.todos.map((t: any): Todo => ({
            text: clip(redact(oneLine(String(t.content ?? t.subject ?? ""))), 120),
            status: t.status === "completed" ? "done" : t.status === "in_progress" ? "doing" : "todo",
          })).filter((t: Todo) => t.text);
        }
        const line = describeTool(String(block.name), block.input);
        if (line) all.push(line);
      }
    }
  }
  return { lines: all.slice(-max), todos, steps };
}

export const minutes = (ms: number) => Math.max(0, Math.round(ms / 60_000));

/** Kommentartext für den laufenden Job. */
export function renderProgress(a: Activity, elapsedMs: number): string {
  const plan = a.todos.length
    ? `**Plan** (${a.todos.filter((t) => t.status === "done").length}/${a.todos.length})\n${a.todos.map((t) => `- ${t.status === "done" ? "✅" : t.status === "doing" ? "▶️" : "⬜"} ${t.text}`).join("\n")}\n\n`
    : "";
  const recent = a.lines.length ? `**Zuletzt**\n${a.lines.map((l) => `- ${l}`).join("\n")}\n\n` : "_Startet gerade …_\n\n";
  return `${PROGRESS_MARK}\n### ⚙️ Arbeitsstand · läuft seit ${minutes(elapsedMs)} min · ${a.steps} Schritte\n\n${plan}${recent}_Aktualisiert sich alle 30 Sekunden, ohne Benachrichtigung. Nach dem Lauf bleibt hier das Protokoll._`;
}

/** Kommentartext nach dem Lauf: eingeklapptes Protokoll. */
export function renderProgressDone(a: Activity, elapsedMs: number): string {
  const body = a.lines.length ? a.lines.map((l) => `- ${l}`).join("\n") : "_Keine Schritte erfasst._";
  return `${PROGRESS_MARK}\n<details><summary>⚙️ Arbeitsprotokoll · ${minutes(elapsedMs)} min · ${a.steps} Schritte</summary>\n\n${body}\n\n</details>`;
}
