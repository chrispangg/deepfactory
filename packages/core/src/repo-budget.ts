import type { TaskBudget } from "@deepagentsdk/factory-protocol";

/** What the factory of one repo may spend on models. */
export interface RepoBudget {
  /** Input and output tokens for each task, with its child runs. */
  maxTaskTokens: number;
  maxTaskCostUsd: number;
  /** For all tasks of the repo together, from midnight to midnight UTC. */
  maxDayCostUsd: number;
}

export const DEFAULT_REPO_BUDGET: RepoBudget = {
  maxTaskTokens: 10_000_000,
  maxTaskCostUsd: 20,
  maxDayCostUsd: 50,
};

/**
 * Reads `budgets.repos`, from `runtime.yaml` or the environment. Strict, because a limit that is
 * misspelt and ignored would let a repo spend more than intended. An empty value counts as missing.
 */
export function parseRepoBudget(raw: unknown): Partial<RepoBudget> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("runtime.yaml 'budgets.repos' must be a mapping.");
  const budget: Partial<RepoBudget> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!Object.hasOwn(DEFAULT_REPO_BUDGET, key)) {
      throw new Error(`runtime.yaml has an unknown setting: 'budgets.repos.${key}'.`);
    }
    const text = String(value ?? "").trim();
    if (!text) continue;
    const limit = Number(text);
    if (!Number.isFinite(limit) || limit <= 0) {
      throw new Error(`The limit '${key}' for repos must be a number above 0, not '${text}'.`);
    }
    budget[key as keyof RepoBudget] = limit;
  }
  return budget;
}

/** A task's own limit can be lower than what its repo may use, never higher. */
export function limitRepoTask(limit: TaskBudget, repo: RepoBudget): TaskBudget {
  return {
    maxTaskTokens: Math.min(limit.maxTaskTokens ?? Infinity, repo.maxTaskTokens),
    maxTaskCostUsd: Math.min(limit.maxTaskCostUsd ?? Infinity, repo.maxTaskCostUsd),
  };
}

export function getSpendingDay(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/** Says that a repo has reached its limit for the day, or returns undefined if it may go on. */
export function describeReachedDayLimit(repo: string, spentUsd: number, { maxDayCostUsd }: RepoBudget): string | undefined {
  if (spentUsd < maxDayCostUsd) return undefined;
  return `The factory of ${repo} reached its limit of $${maxDayCostUsd.toFixed(2)} a day: it has spent $${spentUsd.toFixed(2)} since midnight UTC, when the count starts again.`;
}
