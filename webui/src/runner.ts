// Startet einen Lauf im Container und gibt die Ereignisse live weiter. Nutzt Bun.spawn.
import { chownSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseLine, type UiEvent } from "./events.ts";
import type { Config } from "./config.ts";
import type { Phase, Report, Task } from "./pipeline.ts";

export type Live = UiEvent | { k: "status"; text: string };
export type TurnResult = { report: Report | null; session?: string; costUsd: number; ok: boolean; exit: number; stopped: boolean; error?: string };
export type TurnInput = { task: Task; phase: Phase; prompt: string; resume?: string; workDir: string; emit: (e: Live) => void };
export type RunTurn = (cfg: Config, input: TurnInput) => Promise<TurnResult>;

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const containerName = (id: string) => `sfw-${id}`;
const stopped = new Set<string>();

async function out(cmd: string[], env?: Record<string, string>): Promise<string> {
  const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } });
  const [o, , code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${cmd.join(" ")} → ${code}`);
  return o;
}

let uid: number | undefined;
let ghToken: string | undefined;

export const runTurn: RunTurn = async (cfg, { task, phase, prompt, resume, workDir, emit }) => {
  mkdirSync(join(workDir, "claude"), { recursive: true });
  if (uid === undefined) uid = Number((await out([cfg.docker, "run", "--rm", "--entrypoint", "id", cfg.image, "-u"])).trim());
  if (!ghToken) ghToken = process.env.GH_TOKEN ?? (await out(["gh", "auth", "token"])).trim();
  for (const d of [workDir, join(workDir, "claude")]) chownSync(d, uid, uid);
  for (const f of ["status.json", "claude.err"]) rmSync(join(workDir, f), { force: true });
  await Bun.write(join(workDir, "prompt.md"), prompt); // vom Container gelesen
  try { chownSync(join(workDir, "prompt.md"), uid, uid); } catch {}

  const name = containerName(task.id);
  const authVar = process.env.CLAUDE_CODE_OAUTH_TOKEN ? "CLAUDE_CODE_OAUTH_TOKEN" : "ANTHROPIC_API_KEY";
  await out([cfg.docker, "rm", "-f", name]).catch(() => {});
  const args = [
    cfg.docker, "run", "--rm", "--name", name, "--label", "sfw=1",
    "--memory", cfg.containerMemory, "--memory-swap", cfg.containerMemory, "--pids-limit", "4096", "--shm-size", "1g",
    "-e", `REPO=${task.repo}`, "-e", `BRANCH=${task.branch}`, "-e", `BASE=${task.base}`, "-e", `PHASE=${phase}`, "-e", `MODEL=${cfg.model}`,
    ...(resume ? ["-e", `RESUME=${resume}`] : []),
    "-e", "GH_TOKEN", "-e", authVar,
    "-v", `${workDir}:/work`, "-v", `${join(workDir, "claude")}:/home/pwuser/.claude`,
    "-v", `${join(ROOT, "container/turn.sh")}:/sfw/turn.sh:ro`, "-v", `${join(ROOT, "container/playbook.md")}:/sfw/playbook.md:ro`,
    "-v", `${join(ROOT, "container/sfw-report")}:/usr/local/bin/sfw-report:ro`,
    "--entrypoint", "bash", cfg.image, "/sfw/turn.sh",
  ];
  emit({ k: "status", text: "Container startet …" });
  const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe", env: { ...process.env, GH_TOKEN: ghToken } });

  let session: string | undefined, cost = 0, ok = true, errText = "";
  const readLines = async (stream: ReadableStream<Uint8Array>, onLine: (l: string) => void) => {
    const dec = new TextDecoder(); let buf = "";
    for await (const chunk of stream as any as AsyncIterable<Uint8Array>) {
      buf += dec.decode(chunk, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l) onLine(l); }
    }
    if (buf) onLine(buf);
  };
  await Promise.all([
    readLines(proc.stdout, (l) => {
      for (const ev of parseLine(l)) {
        if (ev.k === "session") session = ev.id;
        if (ev.k === "result") { cost += ev.costUsd ?? 0; ok = ev.ok; if (!ev.ok) errText = ev.text; }
        emit(ev);
      }
    }),
    readLines(proc.stderr, (l) => { if (l.startsWith("[sfw]")) emit({ k: "status", text: l.slice(6) }); else errText = (errText + "\n" + l).slice(-1500); }),
  ]);
  const exit = await proc.exited;
  let report: Report | null = null;
  try { report = JSON.parse(readFileSync(join(workDir, "status.json"), "utf8")); } catch {}
  const wasStopped = stopped.delete(task.id);
  if (!report && !wasStopped) { try { errText = (errText + "\n" + readFileSync(join(workDir, "claude.err"), "utf8")).slice(-1500); } catch {} }
  return { report, session, costUsd: cost, ok: ok && exit === 0, exit, stopped: wasStopped, error: errText.trim() || undefined };
};

export async function stopTurn(cfg: Config, id: string) {
  stopped.add(id);
  await out([cfg.docker, "kill", containerName(id)]).catch(() => stopped.delete(id));
}
