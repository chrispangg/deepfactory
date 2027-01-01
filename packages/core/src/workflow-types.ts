import { createHash } from "node:crypto";
import type { HarnessAdapter, RunRecord } from "@deepagentsdk/factory-protocol";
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

const PLAN_KEYS = new Set(["workers", "code", "args", "limits"]);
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
    plan: { workers, code, args, limits: { maxAgents, maxParallel } },
  };
}

export interface WorkflowAgentCall {
  worker: string;
  prompt: string;
  title?: string;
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
  "schema",
  "changes",
  "timeoutSec",
]);

/** Validates one `agent()` call made by a workflow script against the job's workers. */
export function validateWorkflowAgentCall(
  raw: unknown,
  workers: ValidatedDynamicWorkerSpec[] | Map<string, ValidatedDynamicWorkerSpec>,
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
