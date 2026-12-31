import type { GateRecord, RunRecord, BlueprintRunRecord } from "@deepagentsdk/factory-protocol";
import type { CompiledFactory, ResolvedBlueprintStage } from "@deepagentsdk/factory-spec";

/** What the foreman can decide after a stage run (or after reading worker answers). */
export type ForemanAction =
  /** Move to another stage of the current scope, or end it. */
  | { kind: "decide"; nextStage: string; reason: string; note?: string }
  /** Open a gate declared on the current stage. */
  | { kind: "gate"; gateName: string; reason?: string }
  /** Ask the user a question that isn't a blueprint gate. */
  | { kind: "question"; question: string }
  /** Send a follow-up to a worker's existing conversation. */
  | { kind: "message"; text: string; sessionId?: string; worker?: string }
  /** Finish the scope. */
  | { kind: "finish"; summary: string };

/** What the foreman is told before each decision. */
export interface ForemanDecisionContext {
  blueprintRunId: string;
  taskPrompt: string;
  factoryName: string;
  /** Stage whose work just ended. */
  stageName: string;
  stageDescription?: string;
  stageOutputsSummary: string;
  /** Outgoing edges declared on the stage, in order. */
  edges: Array<{ stage: string; when?: string }>;
  /** Gates declared on this stage, with any answer already given in this visit. */
  gates: Array<{
    name: string;
    prompt: string;
    outputs: string;
    status?: GateRecord["status"];
    answer?: string;
    note?: string;
  }>;
  /** Every stage of the blueprint, for context. */
  blueprintStages: Array<{ name: string; worker: string; path: string[] }>;
  /** Questions the Factory Foreman asked the user and the answers so far in this visit. */
  questions: Array<{ prompt: string; status?: GateRecord["status"]; answer?: string; note?: string }>;
  /** Questions or notes workers sent to the foreman that nobody has read yet. */
  workerMessages: string[];
  /** What earlier foreman actions in this visit led to. */
  history: string[];
}

/** Produces the foreman's action at a decision point. */
export interface ForemanConsultant {
  consult(ctx: ForemanDecisionContext, opts: { runId?: string }): Promise<ForemanAction>;
}

const ACTION_KINDS = new Set(["decide", "gate", "question", "message", "finish"]);

/** Checks a value read from a tool call or model reply is a foreman action. */
export function parseForemanAction(value: unknown): ForemanAction | null {
  if (typeof value === "string") {
    const parsed = parseActionText(value);
    return parsed ? parseForemanAction(parsed) : null;
  }
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const kind = typeof record.kind === "string" ? record.kind : undefined;
  if (!kind || !ACTION_KINDS.has(kind)) return null;
  const str = (key: string) => (typeof record[key] === "string" ? (record[key] as string).trim() : "");
  switch (kind) {
    case "decide": {
      const nextStage = str("nextStage");
      if (!nextStage) return null;
      return {
        kind: "decide",
        nextStage,
        reason: str("reason") || `Factory Foreman chose '${nextStage}'.`,
        ...(str("note") ? { note: str("note") } : {}),
      };
    }
    case "gate": {
      const gateName = str("gateName");
      if (!gateName) return null;
      return { kind: "gate", gateName, ...(str("reason") ? { reason: str("reason") } : {}) };
    }
    case "question": {
      const question = str("question");
      if (!question) return null;
      return { kind: "question", question };
    }
    case "message": {
      const text = str("text");
      if (!text) return null;
      return {
        kind: "message",
        text,
        ...(str("sessionId") ? { sessionId: str("sessionId") } : {}),
        ...(str("worker") ? { worker: str("worker") } : {}),
      };
    }
    case "finish":
      return { kind: "finish", summary: str("summary") || "The Factory Foreman finished the work." };
    default:
      return null;
  }
}

function parseActionText(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced?.[1] ?? text).trim();
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
}

/** The action the foreman run recorded on its output, or in its last message text. */
export function readForemanActionFromRun(run: RunRecord): ForemanAction | null {
  const recorded = parseForemanAction(run.outputs?.foremanAction);
  if (recorded) return recorded;
  const summary = typeof run.outputs?.summary === "string" ? run.outputs.summary : "";
  return summary ? parseForemanAction(summary) : null;
}

/** The prompt that opens the foreman's long-lived conversation when a task is accepted. */
export function buildForemanIntakePrompt(factoryName: string, blueprintRunId: string, taskPrompt: string): string {
  return [
    `You are the Factory Foreman for the factory "${factoryName}" and the work item ${blueprintRunId}.`,
    "A Blueprint task has just arrived. You will receive a follow-up after each stage finishes with its outputs and outgoing edges, and you will choose the next declared stage, open gates, ask the user, message workers, or finish.",
    "For now, acknowledge the work item briefly. Do not invent stages or call control tools before a decision request.",
    "",
    "## Work item",
    taskPrompt,
  ].join("\n");
}

/** The prompt a foreman agent run is given for one decision. */
export function buildForemanDecisionPrompt(ctx: ForemanDecisionContext): string {
  const lines: string[] = [];
  lines.push(`You are the Factory Foreman for the factory "${ctx.factoryName}" and the work item ${ctx.blueprintRunId}.`);
  lines.push(
    "You coordinate the Blueprint: read the finished stage's outputs, then choose exactly one action. " +
      "Only choose stages and gates the Blueprint declares. Reply with one control-tool call, or with JSON " +
      'when no tool is available: {"kind":"decide","nextStage":"..."} | {"kind":"gate","gateName":"..."} | ' +
      '{"kind":"question","question":"..."} | {"kind":"message","text":"..."} | {"kind":"finish","summary":"..."}.',
  );
  lines.push("");
  lines.push(`## Work item\n${ctx.taskPrompt}`);
  lines.push("");
  lines.push("## Blueprint stages");
  for (const stage of ctx.blueprintStages) {
    lines.push(`- ${[...stage.path, stage.name].join(" › ")} (worker: ${stage.worker})`);
  }
  lines.push("");
  lines.push(`## Stage just finished: ${ctx.stageName}`);
  if (ctx.stageDescription) lines.push(ctx.stageDescription);
  lines.push("### Outputs");
  lines.push(ctx.stageOutputsSummary || "(no summary)");
  lines.push("");
  if (ctx.gates.length > 0) {
    lines.push("### Gates on this stage");
    for (const gate of ctx.gates) {
      const answered = gate.answer !== undefined ? ` ANSWERED "${gate.answer}"${gate.note ? ` (${gate.note})` : ""}` : "";
      lines.push(`- ${gate.name}: ${gate.prompt}${answered}`);
    }
    lines.push("");
  }
  if (ctx.questions.length > 0) {
    lines.push("### Questions you asked the user");
    for (const question of ctx.questions) {
      const answered = question.answer !== undefined ? ` ANSWERED "${question.answer}"${question.note ? ` (${question.note})` : ""}` : "";
      lines.push(`- ${question.prompt}${answered}`);
    }
    lines.push("");
  }
  lines.push("## Outgoing edges (choose one of these, or end)");
  ctx.edges.forEach((edge, index) => {
    lines.push(`${index + 1}. stage="${edge.stage}"${edge.when ? ` when: ${edge.when}` : ""}`);
  });
  if (ctx.edges.length === 0) lines.push("(none: the scope ends here)");
  lines.push("");
  if (ctx.workerMessages.length > 0) {
    lines.push("## Messages from workers");
    for (const message of ctx.workerMessages) lines.push(`- ${message}`);
    lines.push("");
  }
  if (ctx.history.length > 0) {
    lines.push("## What you already did in this visit");
    for (const entry of ctx.history) lines.push(`- ${entry}`);
    lines.push("");
  }
  lines.push("Decide now.");
  return lines.join("\n");
}

/** Every stage of the blueprint, in declaration order, with its scope path. */
export function listBlueprintStages(
  blueprint: CompiledFactory["blueprint"],
): Array<{ name: string; worker: string; path: string[] }> {
  const out: Array<{ name: string; worker: string; path: string[] }> = [];
  if (!blueprint) return out;
  const visit = (stages: NonNullable<CompiledFactory["blueprint"]>["stages"], path: string[]) => {
    for (const [name, stage] of Object.entries(stages)) {
      const stagePath = stage.kind === "scope" ? [...path, name] : path;
      out.push({ name, worker: stage.worker, path });
      if (stage.kind === "scope") visit(stage.stages, stagePath);
    }
  };
  visit(blueprint.stages, []);
  return out;
}

/** Maps a blueprint edge to the stage that follows it. */
export function allowedNextStages(stage: ResolvedBlueprintStage): string[] {
  return stage.to.map((edge) => edge.stage);
}

/** Whether the task can finish from this stage. */
export function stageAllowsEnd(stage: ResolvedBlueprintStage): boolean {
  return stage.to.length === 0 || stage.to.some((edge) => edge.stage === "end");
}

/** Turns the stage's ad-hoc questions into consultation context. */
export function questionsForDecision(asked: GateRecord[]): ForemanDecisionContext["questions"] {
  return asked
    .filter((record) => record.kind === "question")
    .map((record) => ({
      prompt: record.prompt,
      ...(record.status !== "open" ? { status: record.status } : {}),
      ...(record.responseAnswer !== undefined ? { answer: record.responseAnswer } : {}),
      ...(record.responseNote !== undefined ? { note: record.responseNote } : {}),
    }));
}

/** Turns the stage's gates into consultation context. */
export function gatesForDecision(
  stage: ResolvedBlueprintStage,
  asked: GateRecord[],
): ForemanDecisionContext["gates"] {
  return stage.gates.map((gate) => {
    const answered = [...asked].reverse().find((record) => record.gateName === gate.name && record.kind !== "question");
    return {
      name: gate.name,
      prompt: gate.prompt,
      outputs: gate.outputs,
      ...(answered ? { status: answered.status } : {}),
      ...(answered?.responseAnswer !== undefined ? { answer: answered.responseAnswer } : {}),
      ...(answered?.responseNote !== undefined ? { note: answered.responseNote } : {}),
    };
  });
}

/** Whether a task record is still running work a foreman can decide about. */
export function taskIsOpenForForeman(task: BlueprintRunRecord): boolean {
  return task.status === "running" || task.status === "waiting_on_gate" || task.status === "queued";
}
