import type { RunMessageRecord, RunRecord } from "@specfoundry/protocol";

/** Marks a run that a stopped server cut short, and that may be started again. */
export const SERVER_STOPPED = "SERVER_STOPPED";
/** Marks a run that a stopped server cut short, and that needs a person to look at it. */
export const SERVER_STOPPED_NOT_RESTARTED = "SERVER_STOPPED_NOT_RESTARTED";

export type InterruptedRunPlan =
  | { action: "end"; status: "succeeded" | "failed" | "cancelled"; error?: { code: string; message: string } }
  | { action: "restart"; prompt: string; reason: string };

const SECOND_ATTEMPT_NOTE = [
  "Note: The server restarted during an earlier attempt at this step, so you are starting it again.",
  "The files are as they were before that attempt. Anything it did outside them, such as a pushed branch, a pull request or a deployment, may still be there. Check before you do it again.",
].join("\n");

function isSameStage(a: RunRecord, b: RunRecord): boolean {
  return a.stageName === b.stageName && a.scopePath.join("/") === b.scopePath.join("/");
}

function fail(message: string, code = SERVER_STOPPED_NOT_RESTARTED): InterruptedRunPlan {
  return { action: "end", status: "failed", error: { code, message } };
}

/**
 * Decides what becomes of a stage's run after the server that worked on it stopped. Returns null if
 * the run had already ended by itself.
 */
export function planInterruptedRun(input: {
  run: RunRecord;
  messages: RunMessageRecord[];
  /** Every run of the task, oldest first. */
  taskRuns: RunRecord[];
  childRuns: RunRecord[];
  /** How often a stage may start again. 0 fails an interrupted stage instead. */
  maxRestarts: number;
}): InterruptedRunPlan | null {
  const { run, messages, taskRuns, childRuns, maxRestarts } = input;
  // Its replacement was never created, so the server stopped again in between.
  const awaitsRestart = run.status === "failed" && run.errorCode === SERVER_STOPPED;
  if (["succeeded", "failed", "cancelled"].includes(run.status) && !awaitsRestart) return null;
  if (run.cancelRequestedAt) return { action: "end", status: "cancelled" };

  const unfinishedStatuses = ["queued", "running", ...(awaitsRestart ? ["failed"] : [])];
  const unfinished = messages.filter((m) => unfinishedStatuses.includes(m.status));
  // The run is saved before its first message, so without any messages the agent never started.
  const neverStarted = messages.length === 0;
  if (unfinished.length === 0 && !neverStarted) {
    if (messages.at(-1)?.status === "failed") {
      return fail("The agent failed, and the server stopped before it could save why.");
    }
    if (run.repoSpec?.autoCreatePr && !run.gitOutcome?.pushed) {
      return fail(
        `The server stopped while it was pushing this step's branch or opening its pull request, so there may already be one. The agent had finished and its work is saved. Look for a pull request from '${run.repoSpec.workingBranch}' before you ask again.`,
      );
    }
    return { action: "end", status: "succeeded" };
  }

  if (childRuns.some((child) => child.repoSpec?.autoCreatePr)) {
    return fail(
      "The server stopped while this step was running. It didn't start again, because it had started another run that opens its own pull request, and a second attempt could open one more. Work from earlier steps is saved.",
    );
  }

  let interruptions = 1;
  for (const earlier of taskRuns.filter((r) => r.id !== run.id && isSameStage(r, run)).reverse()) {
    if (earlier.errorCode !== SERVER_STOPPED) break;
    interruptions += 1;
  }
  if (interruptions > maxRestarts) {
    return fail(
      `The server stopped while this step was running${interruptions > 1 ? `, ${interruptions} times in a row` : ""}, so the step didn't start again. Work from earlier steps is saved.`,
    );
  }

  const prompt = neverStarted
    ? String(run.inputs?.prompt ?? "")
    : unfinished.map((m) => m.content).join("\n\n");
  return {
    action: "restart",
    prompt: prompt.includes(SECOND_ATTEMPT_NOTE) ? prompt : `${prompt}\n\n${SECOND_ATTEMPT_NOTE}`,
    reason: "The server stopped while this step was running. The step starts again from the files it began with.",
  };
}
