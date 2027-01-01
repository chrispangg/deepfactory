import { createHash } from "node:crypto";
import type {
  HarnessAdapter,
  RunRecord,
  WorkflowPlanGraph,
  WorkflowPlanGraphEdge,
  WorkflowPlanGraphEdgeKind,
  WorkflowPlanGraphNode,
  WorkflowPlanGraphNodeKind,
  WorkflowPlanGraphPhase,
} from "@deepagentsdk/factory-protocol";
import type { CompiledFactory } from "@deepagentsdk/factory-spec";
import {
  validateDynamicWorkerSpec,
  validateResponseSchema,
  type DynamicWorkerParentDefaults,
  type DynamicWorkerSpec,
  type ValidatedDynamicWorkerSpec,
} from "./dynamic-workers.ts";

/** Default server limits for dynamic workflows (spec §4.6). */
export interface RuntimeWorkflowConfig {
  /** All workflow child runs per root run (default 50). */
  maxAgentsPerRun?: number;
  /** Accepted run_workflow jobs per root run (default 8). */
  maxPlansPerRun?: number;
  /** Workers per job (default 12). */
  maxWorkersPerPlan?: number;
  /** Concurrent child runs per job (default 4). */
  maxParallel?: number;
  /** agent() calls per job (default 50). */
  maxStepsPerPlan?: number;
  /** Script size in bytes (default 65536). */
  maxScriptBytes?: number;
  /** Structured-output retries (default 2). */
  schemaMaxRetries?: number;
}

export interface ResolvedWorkflowConfig {
  maxAgentsPerRun: number;
  maxPlansPerRun: number;
  maxWorkersPerPlan: number;
  maxParallel: number;
  maxStepsPerPlan: number;
  maxScriptBytes: number;
  schemaMaxRetries: number;
}

export const DEFAULT_WORKFLOW_CONFIG: ResolvedWorkflowConfig = {
  maxAgentsPerRun: 50,
  maxPlansPerRun: 8,
  maxWorkersPerPlan: 12,
  maxParallel: 4,
  maxStepsPerPlan: 50,
  maxScriptBytes: 65_536,
  schemaMaxRetries: 2,
};

const WORKFLOW_CONFIG_KEYS: Array<keyof RuntimeWorkflowConfig> = [
  "maxAgentsPerRun",
  "maxPlansPerRun",
  "maxWorkersPerPlan",
  "maxParallel",
  "maxStepsPerPlan",
  "maxScriptBytes",
  "schemaMaxRetries",
];

export const MAX_WORKFLOW_ARGS_BYTES = 64 * 1024;
export const MAX_WORKFLOW_PROMPT_CHARS = 32_000;
export const MAX_WORKFLOW_TITLE_CHARS = 120;
export const MAX_WORKFLOW_GRAPH_BYTES = 32 * 1024;
export const MAX_WORKFLOW_GRAPH_PHASES = 12;
export const MAX_WORKFLOW_GRAPH_NODES = 48;
export const MAX_WORKFLOW_GRAPH_EDGES = 96;
export const MAX_WORKFLOW_GRAPH_TITLE_CHARS = 120;
export const MAX_WORKFLOW_GRAPH_NOTES_CHARS = 240;
export const MAX_WORKFLOW_GRAPH_LABEL_CHARS = 80;

const WORKFLOW_GRAPH_ID = /^[a-z][a-z0-9_-]{0,47}$/;
const WORKFLOW_GRAPH_NODE_KINDS: readonly WorkflowPlanGraphNodeKind[] = [
  "agent",
  "verify",
  "synthesize",
  "loop",
  "revise",
];
const WORKFLOW_GRAPH_EDGE_KINDS: readonly WorkflowPlanGraphEdgeKind[] = [
  "next",
  "loop",
  "revise",
  "branch",
];

/** Strict parsing for runtime.yaml `workflow:` (unknown keys and invalid values throw). */
export function parseWorkflowConfig(raw: unknown): RuntimeWorkflowConfig {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("runtime.yaml 'workflow' must be a mapping.");
  }
  const parsed: RuntimeWorkflowConfig = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!(WORKFLOW_CONFIG_KEYS as string[]).includes(key)) {
      throw new Error(`runtime.yaml has an unknown setting: 'workflow.${key}'.`);
    }
    if (value === undefined || value === null || value === "") continue;
    const num =
      typeof value === "number"
        ? value
        : typeof value === "string" && value.trim() !== ""
          ? Number(value)
          : Number.NaN;
    if (!Number.isFinite(num) || !Number.isInteger(num) || num <= 0) {
      throw new Error(
        `runtime.yaml 'workflow.${key}' must be a whole number above 0, not '${String(value)}'.`,
      );
    }
    parsed[key as keyof RuntimeWorkflowConfig] = num;
  }
  return parsed;
}

/** Applies defaults and floors partial config. Invalid values are ignored (parse catches them). */
export function resolveWorkflowConfig(input?: RuntimeWorkflowConfig): ResolvedWorkflowConfig {
  const pick = (key: keyof RuntimeWorkflowConfig): number => {
    const value = input?.[key];
    return typeof value === "number" && Number.isFinite(value) && value > 0
      ? Math.floor(value)
      : DEFAULT_WORKFLOW_CONFIG[key];
  };
  return {
    maxAgentsPerRun: pick("maxAgentsPerRun"),
    maxPlansPerRun: pick("maxPlansPerRun"),
    maxWorkersPerPlan: pick("maxWorkersPerPlan"),
    maxParallel: pick("maxParallel"),
    maxStepsPerPlan: pick("maxStepsPerPlan"),
    maxScriptBytes: pick("maxScriptBytes"),
    schemaMaxRetries: pick("schemaMaxRetries"),
  };
}

export interface WorkflowPlanLimits {
  maxAgents: number;
  maxParallel: number;
}

/** The normalized plan after validation (workers carry defaults applied). */
export interface ValidatedWorkflowPlan {
  workers: ValidatedDynamicWorkerSpec[];
  code: string;
  args: unknown;
  limits: WorkflowPlanLimits;
  graph?: WorkflowPlanGraph;
}

export type WorkflowPlanValidationResult =
  | { ok: true; plan: ValidatedWorkflowPlan }
  | { ok: false; problems: string[] };

export interface WorkflowPlanValidationContext {
  config: ResolvedWorkflowConfig;
  factory?: CompiledFactory;
  harnesses?: Record<string, HarnessAdapter | unknown> | Iterable<string>;
  parentRun?: Pick<RunRecord, "harnessType" | "model" | "reasoningLevel">;
  existingJobCount?: number;
  existingAgentCount?: number;
}

const PLAN_KEYS = new Set(["workers", "code", "args", "limits", "graph"]);
const GRAPH_KEYS = new Set(["phases", "nodes", "edges"]);
const GRAPH_PHASE_KEYS = new Set(["id", "title"]);
const GRAPH_NODE_KEYS = new Set(["id", "worker", "title", "phase", "kind", "notes"]);
const GRAPH_EDGE_KEYS = new Set(["id", "from", "to", "kind", "label"]);
const PLAN_LIMIT_KEYS = new Set(["maxAgents", "maxParallel"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True only for values JSON can represent losslessly (no functions, symbols, undefined, bigint, cycles, NaN). */
function isJsonValue(value: unknown, seen = new Set<object>()): boolean {
  if (value === null) return true;
  const kind = typeof value;
  if (kind === "string" || kind === "boolean") return true;
  if (kind === "number") return Number.isFinite(value);
  if (kind !== "object") return false;
  if (seen.has(value as object)) return false;
  seen.add(value as object);
  try {
    if (Array.isArray(value)) {
      return value.every((item) => isJsonValue(item, seen));
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return false;
    return Object.values(value as Record<string, unknown>).every((entry) =>
      isJsonValue(entry, seen),
    );
  } finally {
    seen.delete(value as object);
  }
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

function validateWorkflowPlanGraph(
  raw: unknown,
  workerNames: ReadonlySet<string>,
  problems: string[],
): WorkflowPlanGraph | undefined {
  if (!isPlainObject(raw)) {
    problems.push("Field 'graph' must be an object.");
    return undefined;
  }
  for (const key of Object.keys(raw)) {
    if (!GRAPH_KEYS.has(key)) problems.push(`Unknown workflow graph field '${key}'.`);
  }
  let serialized: string | undefined;
  if (isJsonValue(raw)) {
    try {
      serialized = JSON.stringify(raw);
    } catch {
      serialized = undefined;
    }
  }
  if (serialized === undefined) {
    problems.push("Field 'graph' must be JSON-serializable.");
  } else if (Buffer.byteLength(serialized, "utf8") > MAX_WORKFLOW_GRAPH_BYTES) {
    problems.push(
      `Field 'graph' is ${Buffer.byteLength(serialized, "utf8")} bytes, over the ${MAX_WORKFLOW_GRAPH_BYTES}-byte limit.`,
    );
  }

  const phases: WorkflowPlanGraphPhase[] = [];
  const phaseIds = new Set<string>();
  if (raw.phases !== undefined) {
    if (!Array.isArray(raw.phases)) {
      problems.push("Field 'graph.phases' must be a list.");
    } else if (raw.phases.length > MAX_WORKFLOW_GRAPH_PHASES) {
      problems.push(
        `Field 'graph.phases' has ${raw.phases.length} entries, over the ${MAX_WORKFLOW_GRAPH_PHASES}-phase limit.`,
      );
    } else {
      raw.phases.forEach((entry, index) => {
        const label = `graph.phases[${index}]`;
        if (!isPlainObject(entry)) {
          problems.push(`${label} must be an object.`);
          return;
        }
        for (const key of Object.keys(entry)) {
          if (!GRAPH_PHASE_KEYS.has(key)) problems.push(`Unknown graph phase field '${key}' in ${label}.`);
        }
        const id = typeof entry.id === "string" ? entry.id.trim() : "";
        if (!WORKFLOW_GRAPH_ID.test(id)) {
          problems.push(`${label}.id must match ^[a-z][a-z0-9_-]{0,47}$.`);
        } else if (phaseIds.has(id)) {
          problems.push(`graph phase id '${id}' is duplicated.`);
        }
        const title = typeof entry.title === "string" ? entry.title.trim() : "";
        if (!title || title.length > MAX_WORKFLOW_GRAPH_TITLE_CHARS) {
          problems.push(
            `${label}.title must be 1..${MAX_WORKFLOW_GRAPH_TITLE_CHARS} characters.`,
          );
        }
        if (id && title && !phaseIds.has(id) && WORKFLOW_GRAPH_ID.test(id)) {
          phaseIds.add(id);
          phases.push({ id, title });
        }
      });
    }
  }

  const nodes: WorkflowPlanGraphNode[] = [];
  const nodeIds = new Set<string>();
  const rawNodes = raw.nodes;
  if (!Array.isArray(rawNodes)) {
    problems.push("Field 'graph.nodes' is required and must be a list of graph nodes.");
  } else if (rawNodes.length < 1) {
    problems.push("Field 'graph.nodes' must contain at least 1 node.");
  } else if (rawNodes.length > MAX_WORKFLOW_GRAPH_NODES) {
    problems.push(
      `Field 'graph.nodes' has ${rawNodes.length} nodes, over the ${MAX_WORKFLOW_GRAPH_NODES}-node limit.`,
    );
  } else {
    rawNodes.forEach((entry, index) => {
      const label = `graph.nodes[${index}]`;
      if (!isPlainObject(entry)) {
        problems.push(`${label} must be an object.`);
        return;
      }
      for (const key of Object.keys(entry)) {
        if (!GRAPH_NODE_KEYS.has(key)) problems.push(`Unknown graph node field '${key}' in ${label}.`);
      }
      const id = typeof entry.id === "string" ? entry.id.trim() : "";
      const idOk = WORKFLOW_GRAPH_ID.test(id);
      if (!idOk) {
        problems.push(`${label}.id must match ^[a-z][a-z0-9_-]{0,47}$.`);
      } else if (nodeIds.has(id)) {
        problems.push(`graph node id '${id}' is duplicated.`);
      }
      const worker = typeof entry.worker === "string" ? entry.worker.trim() : "";
      if (!worker) {
        problems.push(`${label}.worker is required.`);
      } else if (!workerNames.has(worker)) {
        problems.push(
          `${label}.worker references unknown worker '${worker}' (not in this plan's workers).`,
        );
      }
      const title = typeof entry.title === "string" ? entry.title.trim() : "";
      if (!title || title.length > MAX_WORKFLOW_GRAPH_TITLE_CHARS) {
        problems.push(`${label}.title must be 1..${MAX_WORKFLOW_GRAPH_TITLE_CHARS} characters.`);
      }
      let phase: string | undefined;
      if (entry.phase !== undefined) {
        if (typeof entry.phase !== "string") {
          problems.push(`${label}.phase must be a string.`);
        } else if (!phaseIds.has(entry.phase.trim())) {
          problems.push(
            `${label}.phase references unknown phase '${entry.phase}' (declare it in graph.phases).`,
          );
        } else {
          phase = entry.phase.trim();
        }
      }
      let kind: WorkflowPlanGraphNodeKind | undefined;
      if (entry.kind !== undefined) {
        if (
          typeof entry.kind !== "string" ||
          !(WORKFLOW_GRAPH_NODE_KINDS as readonly string[]).includes(entry.kind)
        ) {
          problems.push(
            `${label}.kind must be one of ${WORKFLOW_GRAPH_NODE_KINDS.join(", ")}.`,
          );
        } else {
          kind = entry.kind as WorkflowPlanGraphNodeKind;
        }
      }
      let notes: string | undefined;
      if (entry.notes !== undefined) {
        if (typeof entry.notes !== "string") {
          problems.push(`${label}.notes must be a string.`);
        } else if (entry.notes.trim().length > MAX_WORKFLOW_GRAPH_NOTES_CHARS) {
          problems.push(
            `${label}.notes is over the ${MAX_WORKFLOW_GRAPH_NOTES_CHARS}-character limit.`,
          );
        } else if (entry.notes.trim()) {
          notes = entry.notes.trim();
        }
      }
      if (idOk && !nodeIds.has(id)) {
        nodeIds.add(id);
        nodes.push({
          id,
          worker,
          title,
          ...(phase ? { phase } : {}),
          ...(kind ? { kind } : {}),
          ...(notes ? { notes } : {}),
        });
      }
    });
  }

  const edges: WorkflowPlanGraphEdge[] = [];
  const edgeIds = new Set<string>();
  if (raw.edges !== undefined) {
    if (!Array.isArray(raw.edges)) {
      problems.push("Field 'graph.edges' must be a list.");
    } else if (raw.edges.length > MAX_WORKFLOW_GRAPH_EDGES) {
      problems.push(
        `Field 'graph.edges' has ${raw.edges.length} edges, over the ${MAX_WORKFLOW_GRAPH_EDGES}-edge limit.`,
      );
    } else {
      raw.edges.forEach((entry, index) => {
        const label = `graph.edges[${index}]`;
        if (!isPlainObject(entry)) {
          problems.push(`${label} must be an object.`);
          return;
        }
        for (const key of Object.keys(entry)) {
          if (!GRAPH_EDGE_KEYS.has(key)) problems.push(`Unknown graph edge field '${key}' in ${label}.`);
        }
        const id = typeof entry.id === "string" ? entry.id.trim() : "";
        const idOk = WORKFLOW_GRAPH_ID.test(id);
        if (!idOk) {
          problems.push(`${label}.id must match ^[a-z][a-z0-9_-]{0,47}$.`);
        } else if (edgeIds.has(id)) {
          problems.push(`graph edge id '${id}' is duplicated.`);
        }
        const from = typeof entry.from === "string" ? entry.from.trim() : "";
        const to = typeof entry.to === "string" ? entry.to.trim() : "";
        if (!from || !nodeIds.has(from)) {
          problems.push(`${label}.from references unknown node '${from}'.`);
        }
        if (!to || !nodeIds.has(to)) {
          problems.push(`${label}.to references unknown node '${to}'.`);
        }
        if (from && to && from === to) {
          problems.push(`${label} must connect two different nodes.`);
        }
        let kind: WorkflowPlanGraphEdgeKind | undefined;
        if (entry.kind !== undefined) {
          if (
            typeof entry.kind !== "string" ||
            !(WORKFLOW_GRAPH_EDGE_KINDS as readonly string[]).includes(entry.kind)
          ) {
            problems.push(
              `${label}.kind must be one of ${WORKFLOW_GRAPH_EDGE_KINDS.join(", ")}.`,
            );
          } else {
            kind = entry.kind as WorkflowPlanGraphEdgeKind;
          }
        }
        let edgeLabel: string | undefined;
        if (entry.label !== undefined) {
          if (typeof entry.label !== "string") {
            problems.push(`${label}.label must be a string.`);
          } else if (entry.label.trim().length > MAX_WORKFLOW_GRAPH_LABEL_CHARS) {
            problems.push(
              `${label}.label is over the ${MAX_WORKFLOW_GRAPH_LABEL_CHARS}-character limit.`,
            );
          } else if (entry.label.trim()) {
            edgeLabel = entry.label.trim();
          }
        }
        if (idOk && !edgeIds.has(id)) {
          edgeIds.add(id);
          edges.push({
            id,
            from,
            to,
            ...(kind ? { kind } : {}),
            ...(edgeLabel ? { label: edgeLabel } : {}),
          });
        }
      });
    }
  }

  if (problems.length > 0) return undefined;
  return {
    ...(phases.length > 0 ? { phases } : {}),
    nodes,
    ...(edges.length > 0 ? { edges } : {}),
  };
}

/**
 * Validates and normalizes a `run_workflow` plan against the server's workflow config and the
 * root run's pinned factory. Returns every problem at once; creates nothing on failure.
 */
export function validateWorkflowPlan(
  input: unknown,
  ctx: WorkflowPlanValidationContext,
): WorkflowPlanValidationResult {
  const problems: string[] = [];
  if (!isPlainObject(input)) {
    return { ok: false, problems: ["Workflow plan must be an object."] };
  }
  for (const key of Object.keys(input)) {
    if (!PLAN_KEYS.has(key)) problems.push(`Unknown workflow plan field '${key}'.`);
  }

  const config = ctx.config;
  const workers: ValidatedDynamicWorkerSpec[] = [];
  const rawWorkers = input.workers;
  if (!Array.isArray(rawWorkers)) {
    problems.push("Field 'workers' is required and must be a list of dynamic worker specs.");
  } else if (rawWorkers.length < 1) {
    problems.push("Field 'workers' must contain at least 1 worker.");
  } else if (rawWorkers.length > config.maxWorkersPerPlan) {
    problems.push(
      `Field 'workers' has ${rawWorkers.length} workers, over the maxWorkersPerPlan limit of ${config.maxWorkersPerPlan}.`,
    );
  } else {
    const parentDefaults: DynamicWorkerParentDefaults | undefined = ctx.parentRun
      ? {
          harness: ctx.parentRun.harnessType,
          ...(ctx.parentRun.model ? { model: ctx.parentRun.model } : {}),
          ...(ctx.parentRun.reasoningLevel
            ? { reasoningLevel: ctx.parentRun.reasoningLevel }
            : {}),
        }
      : undefined;
    const seenNames = new Set<string>();
    rawWorkers.forEach((raw, index) => {
      const label = `workers[${index}]`;
      if (!isPlainObject(raw)) {
        problems.push(`${label}: dynamic worker spec must be an object.`);
        return;
      }
      const nameForLabel = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : "";
      const prefix = nameForLabel ? `${label} ('${nameForLabel}')` : label;
      const result = validateDynamicWorkerSpec(raw, {
        ...(ctx.factory ? { factory: ctx.factory } : {}),
        ...(ctx.harnesses ? { harnesses: ctx.harnesses } : {}),
        ...(parentDefaults ? { parentDefaults } : {}),
      });
      if (!result.ok) {
        for (const problem of result.problems) problems.push(`${prefix}: ${problem}`);
        return;
      }
      if (seenNames.has(result.spec.name)) {
        problems.push(`${prefix}: duplicate worker name '${result.spec.name}'.`);
        return;
      }
      seenNames.add(result.spec.name);
      workers.push(result.spec);
    });
  }

  let code = "";
  if (typeof input.code !== "string") {
    problems.push("Field 'code' is required and must be a string.");
  } else if (input.code.trim().length === 0) {
    problems.push("Field 'code' must not be empty.");
  } else {
    const bytes = Buffer.byteLength(input.code, "utf8");
    if (bytes > config.maxScriptBytes) {
      problems.push(
        `Field 'code' is ${bytes} bytes, over the maxScriptBytes limit of ${config.maxScriptBytes}.`,
      );
    } else {
      code = input.code;
    }
  }

  let args: unknown = {};
  if (input.args !== undefined) {
    let serialized: string | undefined;
    if (!isJsonValue(input.args)) {
      serialized = undefined;
    } else {
      try {
        serialized = JSON.stringify(input.args);
      } catch {
        serialized = undefined;
      }
    }
    if (serialized === undefined) {
      problems.push("Field 'args' must be JSON-serializable (JSON values only).");
    } else {
      const bytes = Buffer.byteLength(serialized, "utf8");
      if (bytes > MAX_WORKFLOW_ARGS_BYTES) {
        problems.push(
          `Field 'args' is ${bytes} bytes, over the ${MAX_WORKFLOW_ARGS_BYTES}-byte (64 KiB) limit.`,
        );
      } else {
        args = JSON.parse(serialized);
      }
    }
  }

  let requestedMaxAgents: number | undefined;
  let requestedMaxParallel: number | undefined;
  if (input.limits !== undefined) {
    if (!isPlainObject(input.limits)) {
      problems.push("Field 'limits' must be an object.");
    } else {
      for (const key of Object.keys(input.limits)) {
        if (!PLAN_LIMIT_KEYS.has(key)) problems.push(`Unknown workflow plan limit '${key}'.`);
      }
      if (input.limits.maxAgents !== undefined) {
        requestedMaxAgents = positiveInteger(input.limits.maxAgents);
        if (requestedMaxAgents === undefined) {
          problems.push("Field 'limits.maxAgents' must be a whole number above 0.");
        }
      }
      if (input.limits.maxParallel !== undefined) {
        requestedMaxParallel = positiveInteger(input.limits.maxParallel);
        if (requestedMaxParallel === undefined) {
          problems.push("Field 'limits.maxParallel' must be a whole number above 0.");
        }
      }
    }
  }

  let graph: WorkflowPlanGraph | undefined;
  if (input.graph !== undefined) {
    graph = validateWorkflowPlanGraph(
      input.graph,
      new Set(workers.map((worker) => worker.name)),
      problems,
    );
  }

  const existingJobs = Math.max(0, Math.floor(ctx.existingJobCount ?? 0));
  if (existingJobs >= config.maxPlansPerRun) {
    problems.push(
      `This root run has created ${existingJobs} workflow jobs, the most it may create (maxPlansPerRun: ${config.maxPlansPerRun}).`,
    );
  }
  const existingAgents = Math.max(0, Math.floor(ctx.existingAgentCount ?? 0));
  const remainingAgents = config.maxAgentsPerRun - existingAgents;
  if (remainingAgents < 1) {
    problems.push(
      `This root run has already started ${existingAgents} workflow child runs, the most it may start (maxAgentsPerRun: ${config.maxAgentsPerRun}).`,
    );
  }

  if (problems.length > 0) return { ok: false, problems };

  const maxParallel = Math.min(
    requestedMaxParallel ?? config.maxParallel,
    config.maxParallel,
  );
  const maxAgents = Math.min(
    requestedMaxAgents ?? config.maxStepsPerPlan,
    config.maxStepsPerPlan,
    remainingAgents,
  );
  if (maxAgents < 1) {
    return {
      ok: false,
      problems: [
        `This root run has no workflow child-run budget left (maxAgentsPerRun: ${config.maxAgentsPerRun}).`,
      ],
    };
  }
  return {
    ok: true,
    plan: {
      workers,
      code,
      args,
      limits: { maxAgents, maxParallel },
      ...(graph ? { graph } : {}),
    },
  };
}

export interface WorkflowAgentCall {
  worker: string;
  prompt: string;
  title?: string;
  nodeId?: string;
  schema?: Record<string, unknown>;
  changes: "apply" | "none";
  timeoutSec?: number;
}

export type WorkflowAgentCallValidationResult =
  | { ok: true; call: WorkflowAgentCall }
  | { ok: false; problems: string[] };

const AGENT_CALL_KEYS = new Set([
  "worker",
  "prompt",
  "title",
  "nodeId",
  "schema",
  "changes",
  "timeoutSec",
]);

/** Validates one `agent()` call made by a workflow script against the job's workers. */
export function validateWorkflowAgentCall(
  raw: unknown,
  workers: ValidatedDynamicWorkerSpec[] | Map<string, ValidatedDynamicWorkerSpec>,
  graphNodeIds?: ReadonlySet<string>,
): WorkflowAgentCallValidationResult {
  const problems: string[] = [];
  if (!isPlainObject(raw)) {
    return { ok: false, problems: ["agent() expects an object."] };
  }
  const workerMap =
    workers instanceof Map
      ? workers
      : new Map(workers.map((worker) => [worker.name, worker] as const));
  for (const key of Object.keys(raw)) {
    if (!AGENT_CALL_KEYS.has(key)) problems.push(`Unknown agent() field '${key}'.`);
  }
  const workerName = typeof raw.worker === "string" ? raw.worker.trim() : "";
  if (!workerName) {
    problems.push("agent() field 'worker' is required and must name a worker in this plan.");
  } else if (!workerMap.has(workerName)) {
    problems.push(
      `agent() worker '${workerName}' isn't in this plan's workers (${[...workerMap.keys()].join(", ")}).`,
    );
  }
  let prompt = "";
  if (typeof raw.prompt !== "string" || raw.prompt.trim().length === 0) {
    problems.push("agent() field 'prompt' is required and must be a non-empty string.");
  } else if (raw.prompt.length > MAX_WORKFLOW_PROMPT_CHARS) {
    problems.push(
      `agent() prompt is ${raw.prompt.length} characters, over the ${MAX_WORKFLOW_PROMPT_CHARS}-character limit.`,
    );
  } else {
    prompt = raw.prompt;
  }
  let title: string | undefined;
  if (raw.title !== undefined) {
    if (typeof raw.title !== "string") {
      problems.push("agent() field 'title' must be a string.");
    } else if (raw.title.length > MAX_WORKFLOW_TITLE_CHARS) {
      problems.push(
        `agent() title is ${raw.title.length} characters, over the ${MAX_WORKFLOW_TITLE_CHARS}-character limit.`,
      );
    } else if (raw.title.trim()) {
      title = raw.title.trim();
    }
  }
  let nodeId: string | undefined;
  if (raw.nodeId !== undefined) {
    if (typeof raw.nodeId !== "string" || !WORKFLOW_GRAPH_ID.test(raw.nodeId.trim())) {
      problems.push("agent() field 'nodeId' must match ^[a-z][a-z0-9_-]{0,47}$.");
    } else if (graphNodeIds && !graphNodeIds.has(raw.nodeId.trim())) {
      problems.push(
        `agent() nodeId '${raw.nodeId.trim()}' isn't a node in this plan's graph.`,
      );
    } else if (raw.nodeId.trim()) {
      nodeId = raw.nodeId.trim();
    }
  }
  let schema: Record<string, unknown> | undefined;
  if (raw.schema !== undefined) {
    const checked = validateResponseSchema(raw.schema);
    if (!checked.ok) {
      for (const problem of checked.problems) problems.push(`agent() schema: ${problem}`);
    } else {
      schema = checked.schema;
    }
  }
  let changes: "apply" | "none" | undefined;
  if (raw.changes !== undefined) {
    if (raw.changes !== "apply" && raw.changes !== "none") {
      problems.push("agent() field 'changes' must be 'apply' or 'none'.");
    } else {
      changes = raw.changes;
    }
  }
  let timeoutSec: number | undefined;
  if (raw.timeoutSec !== undefined) {
    const value = positiveInteger(raw.timeoutSec);
    if (value === undefined || value > 3600) {
      problems.push("agent() field 'timeoutSec' must be a whole number from 1 to 3600.");
    } else {
      timeoutSec = value;
    }
  }
  if (problems.length > 0) return { ok: false, problems };
  const workerSpec = workerMap.get(workerName)!;
  return {
    ok: true,
    call: {
      worker: workerName,
      prompt,
      ...(title ? { title } : {}),
      ...(nodeId ? { nodeId } : {}),
      ...(schema ? { schema } : {}),
      changes: changes ?? (workerSpec.applyChanges ? "apply" : "none"),
      ...(timeoutSec !== undefined ? { timeoutSec } : {}),
    },
  };
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`).join(",")}}`;
}

/** Deterministic hash of one `agent()` call, used for replay/step caching. */
export function computeWorkflowCallHash(input: {
  ordinal: number;
  worker: string;
  prompt: string;
  title?: string;
  schema?: Record<string, unknown>;
  changes: "apply" | "none";
}): string {
  const canonical = stableStringify({
    ordinal: input.ordinal,
    worker: input.worker,
    prompt: input.prompt,
    title: input.title ?? null,
    schema: input.schema ?? null,
    changes: input.changes,
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/** A validated DynamicWorkerSpec shape used when pinning a plan worker for a child run. */
export function workerSpecForPlan(worker: ValidatedDynamicWorkerSpec): DynamicWorkerSpec {
  return {
    name: worker.name,
    ...(worker.description ? { description: worker.description } : {}),
    systemPrompt: worker.systemPrompt,
    role: worker.role,
    ...(worker.harness ? { harness: worker.harness } : {}),
    ...(worker.model ? { model: worker.model } : {}),
    ...(worker.reasoningLevel ? { reasoningLevel: worker.reasoningLevel } : {}),
    skills: [...worker.skills],
    applyChanges: worker.applyChanges,
  };
}
