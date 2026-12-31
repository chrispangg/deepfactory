import type { RunMessageRecord, RunRecord } from "@deepagentsdk/factory-protocol";

/** Marks a run that a stopped server cut short, and that may be started again. */
export const SERVER_STOPPED = "SERVER_STOPPED";
/** Marks a run that a stopped server cut short, and that needs a person to look at it. */
export const SERVER_STOPPED_NOT_RESTARTED = "SERVER_STOPPED_NOT_RESTARTED";

export type InterruptedRunPlan =
  | { action: "end"; status: "succeeded" | "failed" | "cancelled"; error?: { code: string; message: string } }
  | { action: "restart"; prompt: string; reason: string };

const LEFT_BEHIND =
  "The files are as they were before that attempt. Anything it did outside them, such as a pushed branch, a pull request or a deployment, may still be there. Check before you do it again. Child runs that it left unfinished were stopped.";
const SECOND_ATTEMPT_NOTE = `Note: The server restarted during an earlier attempt at this step, so you are starting it again.\n${LEFT_BEHIND}`;
const RETRY_NOTE = `Note: An earlier attempt at this step failed or was stopped, and someone asked to try it again.\n${LEFT_BEHIND}`;

export function addSecondAttemptNote(prompt: string): string {
  return prompt.includes(SECOND_ATTEMPT_NOTE) ? prompt : `${prompt}\n\n${SECOND_ATTEMPT_NOTE}`;
}

export function addRetryNote(prompt: string): string {
  return `${prompt}\n\n${RETRY_NOTE}`;
}

function isSameStage(a: RunRecord, b: RunRecord): boolean {
  return a.stageName === b.stageName && a.scopePath.join("/") === b.scopePath.join("/");
}

function fail(message: string, code = SERVER_STOPPED_NOT_RESTARTED) {
  return { action: "end", status: "failed", error: { code, message } } as const;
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
    prompt: addSecondAttemptNote(prompt),
    reason: "The server stopped while this step was running. The step starts again from the files it began with.",
  };
}

export type CutOffRunPlan =
  | { action: "end"; status: "succeeded" | "failed" | "cancelled"; error?: { code: string; message: string } }
  /** Queues the run again. `restarts` is the message whose turn starts over. */
  | { action: "continue"; restarts?: RunMessageRecord; reason: string };

/**
 * Decides what becomes of a run that isn't a stage of an unfinished Blueprint task, after the server
 * that worked on it stopped. Unlike a stage, it carries on as the same run, so that its chat does.
 */
export function planCutOffRun(input: {
  run: RunRecord;
  messages: RunMessageRecord[];
  childRuns: RunRecord[];
}): CutOffRunPlan {
  const { run, messages, childRuns } = input;
  if (run.cancelRequestedAt) return { action: "end", status: "cancelled" };

  const { gitOutcome } = run;
  const opensPr = run.repoSpec?.autoCreatePr === true;
  const failAfterPush = () =>
    fail(
      `The server stopped while it was pushing '${run.repoSpec?.workingBranch}' or opening its pull request, so there may already be one. The agent had finished and its work is saved. Look for a pull request from that branch first. To push the work again, send a reply.`,
    );
  if (opensPr && gitOutcome?.pushStarted && !gitOutcome.pushed) return failAfterPush();

  const next = messages.find((m) => m.status === "queued" || m.status === "running");
  if (!next && messages.length > 0) {
    if (messages.at(-1)!.status === "failed") {
      return fail("The agent failed, and the server stopped before it could save why.");
    }
    if (!opensPr || (gitOutcome?.pushed && (gitOutcome.pushStarted || messages.length === 1))) {
      return { action: "end", status: "succeeded" };
    }
    // An earlier version was working on it, and those didn't say when they started to push.
    if (gitOutcome?.pushStarted === undefined) return failAfterPush();
    return {
      action: "continue",
      reason: "The server stopped before it opened the pull request. The agent had finished, so only that is left.",
    };
  }

  if (run.triggerSource?.startsWith("benchmark:")) {
    return fail("The server stopped during this benchmark, so nobody is waiting for the result. Start the benchmark again.");
  }
  if (run.blueprintRunId && next?.id === messages[0]?.id) {
    return fail("The server stopped while this step was running, and its task has ended.");
  }
  const attemptStart = next?.startedAt;
  if (attemptStart && childRuns.some((c) => c.repoSpec?.autoCreatePr && c.createdAt! >= attemptStart)) {
    return fail(
      "The server stopped while the agent was working. It didn't start again, because it had started another run that opens its own pull request, and a second attempt could open one more. Send a reply to continue.",
    );
  }
  if (next && next.id === run.restartedMessageId) {
    return fail(
      "The server stopped twice while the agent was working on this message, so it didn't start again. Work from earlier messages is saved. Send a reply to try again.",
    );
  }
  return {
    action: "continue",
    restarts: next,
    reason: attemptStart
      ? "The server stopped while the agent was working. It starts again from the files it began with."
      : "The server stopped before the agent started on this message, so it starts now.",
  };
}
