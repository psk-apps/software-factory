import type { Kind, Phase, Task } from "./pipeline.ts";

const PHASE_NAME: Record<Phase, string> = { chat: "Chat", spec: "Spec", build: "Bau", accept: "Abnahme" };

export const isApproval = (t: string) => /^\s*(passt|ok|okay|ja|freigeben|freigabe|👍|go|los|mach(s)?|bau(e)?( es)?)[\s.!]*$/i.test(t);

/** Erste Nachricht eines Laufs. Der Agent bekommt Repo, Branch und Basis; alles Weitere steht im Playbook. */
export function buildPrompt(task: Task, phase: Phase, kind: Kind, text: string, lastRound = false): string {
  const head = [
    `# Auftrag`,
    `- Repo: ${task.repo}`, `- Branch: ${task.branch}`, `- Basis-Branch (PR-Ziel, Spec-Quelle): ${task.base}`,
    `- Phase: ${PHASE_NAME[phase]}${task.fast && phase === "build" && kind === "new" ? " (Schnellweg)" : ""}`,
    `- Aufgabe: ${task.title}`,
  ];
  const body: string[] = [];
  switch (`${phase}:${kind}`) {
    case "chat:new": case "chat:answer": body.push(text); break;
    case "spec:new": body.push(`Erarbeite die Spec für diese Aufgabe:`, ``, text); break;
    case "spec:answer": body.push(`Antwort des Menschen:`, ``, text); break;
    case "spec:approve": body.push(`Der Mensch hat den letzten Spec-Entwurf freigegeben. Lege die Spec genau so an, committe und pushe sie auf deinen Branch und melde spec-ready.`); break;
    case "build:new":
      if (task.fast) body.push(`**Schnellweg:** keine Rückfragen, kein Spec-Entwurf zur Freigabe. Triff sinnvolle Annahmen (als Product Decisions in der Spec festhalten), lege die Spec nach der Konvention des Repos selbst an und baue direkt weiter bis \`built\`.`, ``);
      else body.push(`Die Spec ist freigegeben und liegt auf deinem Branch. Baue sie.`, ``);
      body.push(text); break;
    case "build:rework": body.push(`**Rückgabe aus der Abnahme.** Behebe genau diese Befunde auf demselben Branch, prüfe erneut (\`factory-verify\`), pushe, aktualisiere den PR-Text und melde \`built\` mit derselben PR-URL${task.pr ? ` (${task.pr})` : ""}:`, ``, text); break;
    case "build:change": case "build:answer": body.push(`Änderungswunsch bzw. Antwort des Menschen${task.pr ? ` zum offenen PR ${task.pr}` : ""}. Arbeite auf demselben Branch weiter, kein neuer PR. Danach \`factory-verify\`, pushen, \`built\` mit derselben PR-URL:`, ``, text); break;
    case "accept:new":
      body.push(`Prüfe den Pull Request ${task.pr ?? "(siehe Branch)"} als unabhängiger Prüfer.`,
        lastRound ? `**Letzte Runde:** keine Rückgabe mehr. Bestanden → accepted, sonst unresolved.` : `Abnahme-Runde ${task.reworks + 1}.`); break;
    default: body.push(text);
  }
  return [...head, ``, ...body].join("\n");
}
