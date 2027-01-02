import type {
  EventRecord,
  NormalizedEvent,
  WorkflowJobCompletion,
  WorkflowJobRecord,
  WorkflowStepCompletion,
  WorkflowStepRecord,
} from "@deepagentsdk/factory-protocol";

/** These decisions run with the job locked and before any live notifications. */
export function jobCompletionAction(job: WorkflowJobRecord, input: WorkflowJobCompletion) {
  if (job.status === "completed" || job.status === "failed") return "ignore";
  if (job.status === "cancelled") return input.status === "cancelled" ? "resume" : "ignore";
  if (input.status !== "cancelled" && job.leaseOwner !== input.leaseOwner) return "ignore";
  return "finish";
}

export function stepWinner(step: WorkflowStepRecord | null, input: WorkflowStepCompletion) {
  if (!step || step.callHash !== input.step.callHash || step.jobId !== input.step.jobId ||
      step.ordinal !== input.step.ordinal || step.status === "running" || step.status === "pending") {
    return null;
  }
  return { step };
}

type EventInput = Omit<EventRecord, "id" | "seq">;

function completionEvent(
  runId: string,
  event: NormalizedEvent,
  input: WorkflowStepCompletion | WorkflowJobCompletion,
): EventInput {
  return { runId, event: input.redactEvent?.(event) ?? event, ts: input.finishedAt };
}

/** Construct the event from the written row, including a child attached since the caller read it. */
export function stepCompletionEvent(
  step: WorkflowStepRecord,
  input: WorkflowStepCompletion | WorkflowJobCompletion,
): EventInput {
  if (step.status === "running" || step.status === "pending") throw new Error("Expected a terminal step.");
  return completionEvent(step.parentRunId, {
    kind: "workflow_step_completed",
    jobId: step.jobId,
    stepId: step.id,
    ordinal: step.ordinal,
    worker: step.workerName,
    status: step.status,
    ...(step.childRunId ? { childRunId: step.childRunId } : {}),
    ...(step.error ? { error: step.error } : {}),
    ...(step.usage ? { usage: step.usage } : {}),
  }, input);
}

export function jobCompletionEvents(
  job: WorkflowJobRecord,
  cancelled: WorkflowStepRecord[],
  input: WorkflowJobCompletion,
): EventInput[] {
  // UPDATE ... RETURNING has no guaranteed row order.
  const events = cancelled
    .sort((a, b) => a.ordinal - b.ordinal)
    .map((step) => stepCompletionEvent(step, input));
  events.push(completionEvent(job.parentRunId, {
    kind: "workflow_job_completed",
    jobId: job.id,
    status: input.status,
    ...(input.error ? { error: input.error } : {}),
  }, input));
  return events;
}
