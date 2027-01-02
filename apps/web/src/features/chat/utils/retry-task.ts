import type { TaskBudget, BlueprintRunDetailResponse } from "@/types/api";

export interface RaisedLimit {
  budget: TaskBudget;
  /** What the new limit adds, such as "200,000 more tokens". */
  label: string;
}

/**
 * A task that used up its limit can't start another stage, so trying it again takes a higher one.
 * This allows as much again as the limit did at first.
 */
export function getRaisedLimit({
  task,
  hardLimitReached,
  usage,
  limit,
}: Pick<BlueprintRunDetailResponse, "task" | "usage" | "limit" | "hardLimitReached">): RaisedLimit | undefined {
  // With all stages done, only the pull request is left, and that uses nothing.
  if (hardLimitReached || !usage || !limit || task.scopeStack.length === 0) return undefined;
  const { maxTaskTokens, maxTaskCostUsd } = limit;
  const budget: TaskBudget = {};
  const added: string[] = [];
  if (maxTaskTokens && usage.tokens >= maxTaskTokens) {
    budget.maxTaskTokens = usage.tokens + maxTaskTokens;
    added.push(`${maxTaskTokens.toLocaleString("en-US")} more tokens`);
  }
  if (maxTaskCostUsd && usage.costUsd >= maxTaskCostUsd) {
    budget.maxTaskCostUsd = usage.costUsd + maxTaskCostUsd;
    added.push(`$${maxTaskCostUsd.toFixed(2)} more`);
  }
  return added.length > 0 ? { budget, label: added.join(" and ") } : undefined;
}
