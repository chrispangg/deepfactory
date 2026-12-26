import type { RunRecord, ScopeFrame } from "@deepagentsdk/factory-protocol";
import { getMergeName, readMergedStages } from "./parallel-stages.ts";

/** Where one task stands on one Blueprint stage, taken from that stage's latest run. */
export interface TaskStage extends Pick<
  RunRecord,
  "scopePath" | "status" | "startedAt" | "leaseExpiresAt"
> {
  name: string;
  runId: string;
  /** How often work reached this stage. Trying again after a failure isn't another visit. */
  visits: number;
  /** The later stage that returned the work, when that is what started the latest run. */
  sentBackBy?: string;
}

function wasRetried(run: RunRecord): boolean {
  return run.status === "failed" || run.status === "cancelled";
}

/**
 * Folds a task's runs, oldest first, into one entry per stage, in the order it first reached them.
 * Merging stages that ran at the same time counts as a stage, named as in the Blueprint graph.
 */
export function summarizeTaskStages(runs: RunRecord[], scopeStack: ScopeFrame[] = []): TaskStage[] {
  const branchesNow = scopeStack.at(-1)?.parallel?.branches.map(({ stage }) => stage);
  const together = branchesNow ? [branchesNow] : [];
  const stageRuns = runs.flatMap((run) => {
    if (run.stageName !== undefined) return [{ ...run, stageName: run.stageName }];
    const merged = readMergedStages(run, runs);
    if (merged.length === 0) return [];
    together.push(merged);
    return [{ ...run, stageName: getMergeName(merged) }];
  });
  const byStage = new Map<string, number[]>();
  stageRuns.forEach((run, index) => {
    byStage.set(run.stageName, [...(byStage.get(run.stageName) ?? []), index]);
  });
  type Place = Pick<(typeof stageRuns)[number], "stageName" | "scopePath">;
  /** Whether both ran at the same time, so neither can have sent the other back. */
  const areBeside = (a: Place, b: Place) =>
    together.some((stages) => {
      const branchOf = ({ stageName, scopePath }: Place) =>
        stages.find((stage) => stage === stageName || scopePath.includes(stage));
      const [one, other] = [branchOf(a), branchOf(b)];
      return one !== undefined && other !== undefined && one !== other;
    });

  return [...byStage].map(([name, indexes]) => {
    const latest = stageRuns[indexes.at(-1)!]!;
    const earlier = indexes.slice(0, -1);
    const visits = 1 + earlier.filter((index) => !wasRetried(stageRuns[index]!)).length;
    const previous = stageRuns
      .slice(0, indexes.at(-1))
      .reverse()
      .find((run) => !areBeside(run, latest) && (run.stageName !== name || !wasRetried(run)))?.stageName;
    const isSentBack =
      visits > 1 &&
      previous !== undefined &&
      previous !== name &&
      byStage.get(previous)![0]! > indexes[0]!;
    return {
      name,
      scopePath: latest.scopePath,
      runId: latest.id,
      status: latest.status,
      startedAt: latest.startedAt,
      ...(latest.leaseExpiresAt ? { leaseExpiresAt: latest.leaseExpiresAt } : {}),
      visits,
      ...(isSentBack ? { sentBackBy: previous } : {}),
    };
  });
}

/** An agent that worked on a task, as its runs recorded it. */
export type TaskAgent = Pick<RunRecord, "harnessType" | "model" | "reportedModel">;

/** The different agents and models in a task's runs, oldest first. */
export function listTaskAgents(runs: RunRecord[]): TaskAgent[] {
  const agents = new Map<string, TaskAgent>();
  for (const { harnessType, model, reportedModel, inputs } of runs) {
    if (inputs?.hasNoAgent) continue;
    const key = JSON.stringify([harnessType, model, reportedModel]);
    if (agents.has(key)) continue;
    agents.set(key, {
      harnessType,
      ...(model ? { model } : {}),
      ...(reportedModel ? { reportedModel } : {}),
    });
  }
  return [...agents.values()];
}
