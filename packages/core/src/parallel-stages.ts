import type { ParallelStages, RunRecord, ScopeFrame } from "@deepagentsdk/factory-protocol";
import type { ResolvedBlueprint } from "@deepagentsdk/factory-spec";
import type { MergeConflict } from "./workspace-merge.ts";

/** A conflict between stages that ran at the same time. `stage` is the one that didn't fit. */
export interface StageConflict extends MergeConflict {
  stage: string;
}

export function joinNames(names: string[]): string {
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : (names[0] ?? "");
}

/** What to call the step that merges these stages. The Blueprint has no name for it. */
export const getMergeName = (stages: string[]): string => `merge:${stages.join("+")}`;

/** The stages that start together when the work gets to this one, if the Blueprint says so. */
export function findParallelStages(
  blueprint: ResolvedBlueprint,
  { scopePath, currentStage }: ScopeFrame,
): string[] | undefined {
  let level: Pick<ResolvedBlueprint, "stages" | "parallel"> = blueprint;
  for (const name of scopePath) {
    const group = level.stages[name];
    if (group?.kind !== "scope") return undefined;
    level = group;
  }
  return level.parallel?.find((list) => list[0] === currentStage);
}

export function splitIntoBranches(
  { scopePath, scopeWorker, sessionId }: ScopeFrame,
  stages: string[],
  start: { runId: string | null; snapshotKey?: string },
): ParallelStages {
  return {
    ...(sessionId ? { sessionId } : {}),
    startRunId: start.runId,
    ...(start.snapshotKey ? { startSnapshotKey: start.snapshotKey } : {}),
    branches: stages.map((stage) => ({
      stage,
      scopeStack: [{ scopePath, currentStage: stage, scopeWorker, previousRunId: start.runId }],
      lastRunId: null,
    })),
  };
}

/** The last run of each stage that this run merged, or none if it's a stage's own run. */
export function readMergedRunIds(run: RunRecord | undefined): string[] {
  const ids = run?.inputs?.mergedRunIds;
  return Array.isArray(ids) ? ids.map(String) : [];
}

/** The stages that ran at the same time whose work this run merged, or none if it's a stage's own run. */
export function readMergedStages(run: RunRecord, runs: RunRecord[]): string[] {
  return readMergedRunIds(run).flatMap((id) => {
    const merged = runs.find((other) => other.id === id);
    // A group's last run belongs to a stage inside it.
    const stage = merged && (merged.scopePath[run.scopePath.length] ?? merged.stageName);
    return stage ? [stage] : [];
  });
}

/** What a run did, for the next agent and for reviewers. After a merge, that's what each stage did. */
export function describeWork(run: RunRecord, mergedRuns: RunRecord[]): string {
  const summaryOf = ({ outputs }: RunRecord) => (typeof outputs?.summary === "string" ? outputs.summary : "");
  if (mergedRuns.length === 0) return summaryOf(run);
  const sections = mergedRuns.map((merged) => {
    // A group's last run belongs to a stage inside it.
    const stage = merged.scopePath[run.scopePath.length] ?? merged.stageName;
    return `#### ${stage}\n\n${summaryOf(merged) || "No summary."}`;
  });
  return [...sections, `#### Merge\n\n${summaryOf(run)}`].join("\n\n");
}

export function describeMerge(stages: string[], leftOut: string[]): string {
  const names = joinNames(stages.map((stage) => `'${stage}'`));
  const lost =
    leftOut.length > 0
      ? ` These changes couldn't be merged, because they're in submodules or nested repositories, or were too large to save: ${leftOut.join(", ")}.`
      : "";
  return `Merged the work of ${names}.${lost}`;
}

/** What the agent is told that resolves the conflicts. Deletions and binary files have no markers. */
export function buildConflictPrompt(input: {
  taskPrompt: string;
  branches: Array<{ stage: string; run: RunRecord }>;
  conflicts: StageConflict[];
  leftOut: string[];
}): string {
  const { taskPrompt, branches, conflicts, leftOut } = input;
  const summary = ({ stage, run }: (typeof branches)[number]) => {
    const text = typeof run.outputs?.summary === "string" ? run.outputs.summary : "";
    return `#### ${stage} (${run.id})\n\n${text || "No summary."}`;
  };
  const list = conflicts.map(
    ({ path, problem, otherVersion, stage }) =>
      `- ${path}: ${problem} Found while merging '${stage}'.${otherVersion ? ` The second version is in ${otherVersion}.` : ""}`,
  );
  return [
    `Task: ${taskPrompt}`,
    `These stages worked at the same time, each on its own copy of the files:\n\n${branches.map(summary).join("\n\n")}`,
    `${describeMerge(branches.map(({ stage }) => stage), leftOut)} It's in your workspace, but these files conflict:\n${list.join("\n")}`,
    [
      "Instructions:",
      "Resolve every conflict on the list, so that what each stage set out to do still works.",
      "In conflict markers, `this-run` is what was merged before, and a run ID is the stage with that ID.",
      "Remove the markers, and delete the second versions once you've taken what you need from them.",
      "Some conflicts have neither, such as a file that one stage deleted and another changed. Decide whether the file stays.",
      "Don't do anything else. The stages after this one carry on with the task.",
    ].join("\n"),
  ].join("\n\n");
}
