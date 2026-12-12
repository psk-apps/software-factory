import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseLine, toolLabel } from "../src/events.ts";
import { decide, slug } from "../src/pipeline.ts";
import { isApproval, buildPrompt } from "../src/prompts.ts";
import { Store } from "../src/store.ts";
import { Orchestrator } from "../src/orchestrator.ts";
// @ts-ignore reines JS-Modul der Oberfläche
import { md } from "../public/md.js";

test("parseLine: Text-Delta, Werkzeug, Ergebnis", () => {
  assert.deepEqual(parseLine(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hi" } } })), [{ k: "delta", text: "Hi" }]);
  const a = parseLine(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Ich lese" }, { type: "tool_use", id: "t1", name: "Read", input: { file_path: "/work/repo/src/a.ts" } }] } }));
  assert.deepEqual(a, [{ k: "text", text: "Ich lese" }, { k: "tool", id: "t1", name: "Read", label: "Liest src/a.ts" }]);
  const r = parseLine(JSON.stringify({ type: "result", is_error: false, result: "ok", total_cost_usd: 0.5, duration_ms: 10, num_turns: 3 }));
  assert.equal(r[0].k, "result");
  assert.deepEqual(parseLine("kein json"), []);
  assert.equal(toolLabel("Bash", { command: "cd /work/repo && npm test" }), "$ npm test");
});

test("decide: Ablauf der Phasen", () => {
  const t = { phase: "spec", fast: false, reworks: 0, mode: "auftrag" } as const;
  assert.equal(decide(t, { status: "draft" }, 2).state, "draft");
  assert.deepEqual(decide(t, { status: "spec-ready" }, 2).next, { phase: "build", kind: "new" });
  assert.deepEqual(decide({ ...t, phase: "build" }, { status: "built", pr: "u" }, 2).next, { phase: "accept", kind: "new" });
  assert.equal(decide({ ...t, phase: "accept" }, { status: "accepted" }, 2).state, "review");
  const rw = decide({ ...t, phase: "accept" }, { status: "rework" }, 2);
  assert.deepEqual(rw.next, { phase: "build", kind: "rework" }); assert.equal(rw.reworks, 1);
  assert.equal(decide({ ...t, phase: "accept", reworks: 2 }, { status: "rework" }, 2).state, "review");
  assert.equal(decide({ ...t, phase: "build" }, null, 2).state, "failed");
  assert.equal(decide({ ...t, phase: "chat" }, { status: "done" }, 2).state, "idle");
  assert.equal(decide({ ...t, phase: "build" }, { status: "question" }, 2).state, "question");
});

test("Freigabe-Erkennung und Slug", () => {
  for (const s of ["passt", "OK", "👍", "Freigeben!", "bau es"]) assert.ok(isApproval(s), s);
  for (const s of ["passt, aber mit Unternehmen", "nein"]) assert.ok(!isApproval(s), s);
  assert.equal(slug("Kontaktformular: Größe ändern!"), "kontaktformular-groesse-aendern");
});

test("md: escaped HTML, Code, fett", () => {
  assert.ok(!md("<script>x</script>").includes("<script>"));
  assert.match(md("**a** `b`"), /<b>a<\/b> <code>b<\/code>/);
  assert.match(md("```\nx<y\n```"), /<pre><code>x&lt;y<\/code><\/pre>/);
});

function setup(script: (n: number) => any) {
  const store = new Store(mkdtempSync(join(tmpdir(), "f2-")));
  let n = 0; const prompts: string[] = [];
  const cfg: any = { repos: ["o/r"], stagingBranch: {}, maxParallel: 2, maxReworks: 2 };
  const orch = new Orchestrator({
    cfg, store, stop: async () => {},
    runTurn: async (_c, i) => { prompts.push(i.prompt); i.emit({ k: "text", text: "Hallo" }); i.emit({ k: "tool", id: "1", name: "Read", label: "Liest x" }); const r = script(n++); return { session: "s" + n, costUsd: 0.1, ok: true, exit: 0, stopped: false, report: r }; },
  });
  return { store, orch, prompts };
}
const settle = async (orch: Orchestrator, id: string) => { for (let i = 0; i < 100; i++) { await new Promise((r) => setTimeout(r, 10)); const s = orch.get(id).state; if (s !== "running" && s !== "queued") return; } };

test("Orchestrator: schnell → Bau → Abnahme → Review", async () => {
  const { orch, prompts } = setup((n) => [{ status: "built", pr: "https://x/pr/1", summary: "gebaut" }, { status: "accepted", summary: "ok", body: "Bericht" }][n]);
  const t = orch.create({ repo: "o/r", text: "Mach X", fast: true, mode: "auftrag" });
  await settle(orch, t.id); await new Promise((r) => setTimeout(r, 30)); await settle(orch, t.id);
  const done = orch.get(t.id);
  assert.equal(done.state, "review"); assert.equal(done.pr, "https://x/pr/1"); assert.ok(done.costUsd > 0.19);
  assert.match(prompts[0], /Schnellweg/); assert.match(prompts[1], /Abnahme/);
});

test("Orchestrator: Rückgabe aus der Abnahme führt zurück in den Bau", async () => {
  const { orch, prompts } = setup((n) => [{ status: "built", pr: "u" }, { status: "rework", body: "S-1 kaputt" }, { status: "built", pr: "u" }, { status: "accepted" }][n]);
  const t = orch.create({ repo: "o/r", text: "Mach Y", fast: true, mode: "auftrag" });
  for (let i = 0; i < 8; i++) { await new Promise((r) => setTimeout(r, 20)); if (orch.get(t.id).state === "review") break; }
  assert.equal(orch.get(t.id).state, "review"); assert.equal(orch.get(t.id).reworks, 1);
  assert.match(prompts[2], /S-1 kaputt/);
});

test("Orchestrator: Spec-Entwurf wartet auf Freigabe, 'passt' startet den Bau", async () => {
  const { orch, prompts } = setup((n) => [{ status: "draft", body: "# Spec" }, { status: "spec-ready" }, { status: "built", pr: "u" }, { status: "accepted" }][n]);
  const t = orch.create({ repo: "o/r", text: "Feature Z", fast: false, mode: "auftrag" });
  await settle(orch, t.id);
  assert.equal(orch.get(t.id).state, "draft");
  orch.message(t.id, "passt");
  for (let i = 0; i < 10; i++) { await new Promise((r) => setTimeout(r, 20)); if (orch.get(t.id).state === "review") break; }
  assert.equal(orch.get(t.id).state, "review");
  assert.match(prompts[1], /freigegeben/);
});

test("Orchestrator: unbekanntes Repo und leere Aufgabe werden abgelehnt", () => {
  const { orch } = setup(() => null);
  assert.throws(() => orch.create({ repo: "x/y", text: "a", fast: false, mode: "chat" }));
  assert.throws(() => orch.create({ repo: "o/r", text: "  ", fast: false, mode: "chat" }));
});

test("buildPrompt enthält Repo, Branch und Basis", () => {
  const p = buildPrompt({ repo: "o/r", branch: "chat/x", base: "test", title: "T", fast: false, reworks: 0 } as any, "chat", "new", "Hallo");
  assert.match(p, /o\/r/); assert.match(p, /chat\/x/); assert.match(p, /test/);
});
