import type { ControlPlaneRuntimeInfo, FactoryInfo, ProviderDefaults, RunAgent } from "../types/api";

/**
 * What people call each agent the server can run. Any other agent, such as a custom one from
 * `runtime.yaml`, goes by the name it has there.
 *
 * They are names without logos, because Anthropic and OpenAI only allow theirs with permission.
 */
const AGENT_NAMES = new Map([
  ["claude-code", "Claude Code"],
  ["codex", "Codex"],
  ["opencode", "OpenCode"],
  ["gemini-cli", "Gemini CLI"],
  ["pi", "Pi"],
  ["mock", "Practice agent"],
]);

export function isPracticeAgent(type: string): boolean {
  return type === "mock";
}

export function getAgentName(type: string): string {
  return AGENT_NAMES.get(type) ?? (type || "Unknown agent");
}

/** The name inside a sentence, where only product names keep their capital. */
export function getAgentNameInText(type: string): string {
  return isPracticeAgent(type) ? "the practice agent" : getAgentName(type);
}

/** The model an agent used, or was asked to use if it never said. The practice agent uses none. */
export function getAgentModel({ harnessType, model, reportedModel }: RunAgent): string | undefined {
  if (isPracticeAgent(harnessType)) return undefined;
  return reportedModel?.trim() || model?.trim() || undefined;
}

/** Such as "Claude Code, claude-opus-4-6". */
export function describeAgent(agent: RunAgent): string {
  return [getAgentName(agent.harnessType), getAgentModel(agent)].filter(Boolean).join(", ");
}

const listFormat = new Intl.ListFormat("en-GB");

export interface AgentSummary {
  /** What to say once for all the runs. */
  label: string;
  /** What each run still has to say for itself. Missing when they are all the same. */
  differsBy?: "agent" | "model";
}

/**
 * Says once what a group of runs has in common. A run that hasn't named its model yet, such as a
 * stage that is starting, counts as the same as one that was asked for the same model and has.
 */
export function summarizeAgents(runs: RunAgent[]): AgentSummary | undefined {
  const agents = runs.filter((run) => !run.inputs?.hasNoAgent).map((run) =>
    run.reportedModel || !run.model
      ? run
      : (runs.find(
          (other) =>
            other.reportedModel &&
            other.harnessType === run.harnessType &&
            other.model === run.model,
        ) ?? run),
  );
  const [first] = agents;
  if (!first) return undefined;
  const names = [...new Set(agents.map((agent) => getAgentName(agent.harnessType)))];
  if (names.length > 1) return { label: listFormat.format(names), differsBy: "agent" };
  return new Set(agents.map(getAgentModel)).size > 1
    ? { label: names[0]!, differsBy: "model" }
    : { label: describeAgent(first) };
}

/** What one run adds to its group's summary. */
export function describeOwnAgent(
  agent: RunAgent,
  summary: AgentSummary | undefined,
): string | undefined {
  if (agent.inputs?.hasNoAgent) return undefined;
  if (summary?.differsBy === "agent") return describeAgent(agent);
  if (summary?.differsBy === "model") return getAgentModel(agent) ?? "Model not known";
  return undefined;
}

/**
 * Which agent and model a new run would get, in the order `resolveRunAgent` in
 * `packages/core/src/harness-launch.ts` decides it, so change them together. Undefined when the
 * server doesn't say whether it overrides the factory.
 */
export function planAgent({
  factory,
  runtime,
  worker: workerName,
  harness,
  model,
  providerDefaults,
}: {
  factory: FactoryInfo;
  runtime: ControlPlaneRuntimeInfo | undefined;
  worker?: string;
  harness?: string;
  model?: string;
  /** The admin's stored run defaults (`/api/health` → `providers.defaults`), when any. */
  providerDefaults?: ProviderDefaults | null;
}): RunAgent | undefined {
  if (!harness && !runtime && !providerDefaults) return undefined;
  const execution = (factory.workers[workerName ?? ""] ?? factory.workers[factory.foreman])?.execution;
  const own = execution?.kind === "harness" ? execution.harness : undefined;
  const stored = providerDefaults?.harness;
  const harnessType = harness || runtime?.defaultHarnessOverride || own?.type || stored || "claude-code";
  const workerModel =
    execution?.kind === "model"
      ? execution.model
      : harnessType === own?.type
        ? own.model
        : undefined;
  // The stored model is composed for the stored harness only, and only when that harness wins.
  const storedModel =
    stored && stored === harnessType ? (providerDefaults?.modelString ?? undefined) : undefined;
  return {
    harnessType,
    model:
      model?.trim() ||
      (isPracticeAgent(harnessType) ? undefined : (workerModel ?? storedModel)),
  };
}

function describePlan(agent: RunAgent): string {
  const name = getAgentNameInText(agent.harnessType);
  if (isPracticeAgent(agent.harnessType)) return `${name}, a dry run that changes nothing`;
  const model = getAgentModel(agent);
  if (model) return `${name} with ${model}`;
  // A custom agent may not have a model at all.
  return AGENT_NAMES.has(agent.harnessType) ? `${name} with its default model` : name;
}

const UNKNOWN_PLAN = "The server doesn't say which agent it will use.";
/** Beyond this, naming every stage takes longer to read than it's worth. */
const MAX_NAMED_STAGES = 6;

export function describeAgentPlan(agent: RunAgent | undefined): string {
  return agent ? `Uses ${describePlan(agent)}.` : UNKNOWN_PLAN;
}

/** The same for a Blueprint, where each stage can bring its own agent. */
export function describeStagePlans(
  stages: Array<{ label: string; agent: RunAgent | undefined }>,
): string {
  const labelsByPlan = new Map<string, string[]>();
  const agents: RunAgent[] = [];
  for (const { label, agent } of stages) {
    if (!agent) return UNKNOWN_PLAN;
    agents.push(agent);
    const plan = describePlan(agent);
    labelsByPlan.set(plan, [...(labelsByPlan.get(plan) ?? []), label]);
  }
  const [onlyPlan] = labelsByPlan.keys();
  if (labelsByPlan.size === 1) return `Uses ${onlyPlan}.`;
  if (stages.length > MAX_NAMED_STAGES) {
    const names = new Set(agents.map((agent) => getAgentNameInText(agent.harnessType)));
    return names.size > 1
      ? `Uses ${listFormat.format(names)}.`
      : `Uses ${[...names][0]} with different models.`;
  }
  const parts = [...labelsByPlan].map(([plan, labels]) => `${plan} for ${listFormat.format(labels)}`);
  return `Uses ${parts.join(", and ")}.`;
}
