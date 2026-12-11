import test from "node:test";
import assert from "node:assert/strict";
import { activityOf, redact, renderProgress, renderProgressDone, PROGRESS_MARK } from "./progress.ts";

const ev = (...content: any[]) => JSON.stringify({ type: "assistant", message: { content } });
const log = [
  "[factory] Start (kein JSON)",
  JSON.stringify({ type: "system", subtype: "init" }),
  ev({ type: "text", text: "Ich lese zuerst die Spec und den bestehenden Code." }),
  ev({ type: "tool_use", name: "Read", input: { file_path: "/work/repo/features/PROJ-12/spec.md" } }),
  ev({ type: "tool_use", name: "TodoWrite", input: { todos: [
    { content: "Spec lesen", status: "completed" }, { content: "Backend anpassen", status: "in_progress" }, { content: "Tests", status: "pending" }] } }),
  JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "…" }] } }),
  ev({ type: "tool_use", name: "Edit", input: { file_path: "/work/repo/backend/app/api.py" } }),
  ev({ type: "tool_use", name: "Bash", input: { command: "GH_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789 npm test -- --run" } }),
].join("\n");

test("Aktivität: Schritte, Plan, Pfade relativ", () => {
  const a = activityOf(log);
  assert.equal(a.steps, 4);
  assert.deepEqual(a.todos.map((t) => t.status), ["done", "doing", "todo"]);
  assert.ok(a.lines.includes("📖 Liest features/PROJ-12/spec.md"));
  assert.ok(a.lines.includes("✏️ Ändert backend/app/api.py"));
  assert.ok(a.lines[0].startsWith("💬 Ich lese zuerst"));
  assert.ok(!a.lines.some((l) => l.includes("TodoWrite")), "Plan kommt nicht als Zeile");
});

test("Aktivität: nur die letzten Zeilen, abgeschnittene Zeile am Anfang wird übersprungen", () => {
  const many = Array.from({ length: 30 }, (_, i) => ev({ type: "tool_use", name: "Read", input: { file_path: `/work/repo/f${i}.ts` } })).join("\n");
  const a = activityOf('{"type":"assist' + "\n" + many, 5);
  assert.equal(a.lines.length, 5);
  assert.equal(a.lines.at(-1), "📖 Liest f29.ts");
  assert.equal(a.steps, 30);
});

test("Zugangsdaten werden unkenntlich gemacht", () => {
  const a = activityOf(log);
  const bash = a.lines.find((l) => l.startsWith("⚙️"))!;
  assert.ok(!bash.includes("ghp_") && bash.includes("GH_TOKEN=…") && bash.includes("npm test"));
  assert.equal(redact("Authorization: Bearer abcdef0123456789xyz"), "Authorization: Bearer …");
  assert.equal(redact('ADMIN_PASSWORD="geheim 123" weiter'), "ADMIN_PASSWORD=… weiter");
  assert.equal(redact("sk-ant-api03-ABCDEFGHIJ0123 fertig"), "… fertig");
  assert.equal(redact("ganz normaler Text mit key words"), "ganz normaler Text mit key words");
});

test("Kommentartexte: laufend und fertig", () => {
  const a = activityOf(log);
  const live = renderProgress(a, 14 * 60_000);
  assert.ok(live.startsWith(PROGRESS_MARK) && live.includes("läuft seit 14 min") && live.includes("**Plan** (1/3)"));
  assert.ok(live.includes("▶️ Backend anpassen") && live.includes("✅ Spec lesen") && live.includes("⬜ Tests"));
  assert.ok(renderProgress({ lines: [], todos: [], steps: 0 }, 0).includes("Startet gerade"));
  const done = renderProgressDone(a, 20 * 60_000);
  assert.ok(done.includes("<details>") && done.includes("20 min") && done.includes("4 Schritte"));
});
