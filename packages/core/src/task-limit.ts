import type { RunRecord, TaskBudget } from "@deepagentsdk/factory-protocol";

/** Marks what didn't start because its task has reached its limit. */
export const TASK_LIMIT_REACHED = "TASK_LIMIT_REACHED";

/** What a task has used so far, with all its child runs and failed attempts. */
export interface TaskUsage {
  /** Input and output tokens. */
  tokens: number;
  costUsd: number;
}

export function sumTaskUsage(runs: RunRecord[]): TaskUsage {
  let tokens = 0;
  let costUsd = 0;
  for (const { usage } of runs) {
    tokens += (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0);
    costUsd += usage?.costUsd ?? 0;
  }
  return { tokens, costUsd };
}

/** A limit of 0 means no limit, so that one task can go without the server's. */
export function resolveTaskLimit(defaults: TaskBudget = {}, override: TaskBudget = {}): TaskBudget {
  const maxTaskTokens = override.maxTaskTokens ?? defaults.maxTaskTokens;
  const maxTaskCostUsd = override.maxTaskCostUsd ?? defaults.maxTaskCostUsd;
  return { ...(maxTaskTokens ? { maxTaskTokens } : {}), ...(maxTaskCostUsd ? { maxTaskCostUsd } : {}) };
}

/** Says which limit a task has reached, or returns undefined if it may go on. */
export function describeReachedLimit(usage: TaskUsage, limit: TaskBudget): string | undefined {
  const { maxTaskTokens, maxTaskCostUsd } = limit;
  if (maxTaskTokens && usage.tokens >= maxTaskTokens) {
    const format = (tokens: number) => tokens.toLocaleString("en-US");
    return `This task reached its limit of ${format(maxTaskTokens)} tokens: with its child runs, it has used ${format(usage.tokens)}.`;
  }
  if (maxTaskCostUsd && usage.costUsd >= maxTaskCostUsd) {
    return `This task reached its limit of $${maxTaskCostUsd.toFixed(2)}: with its child runs, it has used $${usage.costUsd.toFixed(2)}.`;
  }
  return undefined;
}

/** Reads a limit from a request, or from `runtime.yaml`. Throws if it isn't a number from 0 up. */
export function parseTaskBudget(raw: unknown, name = "budget"): TaskBudget | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object") throw new Error(`'${name}' must be an object.`);
  const budget: TaskBudget = {};
  for (const key of ["maxTaskTokens", "maxTaskCostUsd"] as const) {
    const value = (raw as Record<string, unknown>)[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new Error(`'${name}.${key}' must be a number, 0 or higher.`);
    }
    budget[key] = value;
  }
  return Object.keys(budget).length > 0 ? budget : undefined;
}
