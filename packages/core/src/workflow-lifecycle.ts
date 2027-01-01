import type {
  NormalizedEvent,
  StateStore,
  UsageMetrics,
  WorkflowJobRecord,
  WorkflowStepPatch,
  WorkflowStepRecord,
} from "@deepagentsdk/factory-protocol";

/** Emits one workflow event on the job's root run. */
export type WorkflowEventEmitter = (event: NormalizedEvent) => Promise<void>;

/** What settling a step needs: persistence plus the root-run event sink. */
export interface WorkflowStepRuntime {
  stateStore: StateStore;
  emit: WorkflowEventEmitter;
}

/** What cancelling a job needs: step settlement plus child-run cancellation. */
export interface WorkflowLifecycleRuntime extends WorkflowStepRuntime {
  cancelRun: (runId: string) => Promise<unknown>;
}

export type WorkflowStepTerminalStatus = "succeeded" | "failed" | "cancelled";

const TERMINAL_STEP_STATUSES = new Set<string>(["succeeded", "failed", "cancelled"]);
const ACTIVE_STEP_STATUSES = new Set<string>(["pending", "running"]);
const ACTIVE_CHILD_RUN_STATUSES = new Set<string>(["queued", "running", "paused_on_gate"]);

export interface SettleWorkflowStepOptions extends WorkflowStepRuntime {
  step: WorkflowStepRecord;
  status: WorkflowStepTerminalStatus;
  result?: unknown;
  error?: string | null;
  usage?: UsageMetrics;
  finishedAt?: string;
}

/**
 * Moves one workflow step to its terminal state: persists the status/result/error/usage patch
 * and emits exactly one `workflow_step_completed` event on the root run. A step that is already
 * terminal is returned unchanged without rewriting it or emitting a duplicate event, so
 * settlement and cancellation can race or be retried safely.
 */
export async function settleWorkflowStep(
  options: SettleWorkflowStepOptions,
): Promise<WorkflowStepRecord | null> {
  const { stateStore, emit } = options;
  const current =
    (await stateStore.getWorkflowStepByOrdinal(options.step.jobId, options.step.ordinal)) ??
    options.step;
  if (TERMINAL_STEP_STATUSES.has(current.status)) return current;

  const finishedAt = options.finishedAt ?? new Date().toISOString();
  const patch: WorkflowStepPatch = {
    status: options.status,
    finishedAt,
  };
  if (options.result !== undefined) patch.result = options.result;
  if (options.error !== undefined) patch.error = options.error;
  if (options.usage !== undefined) patch.usage = options.usage;
  const updated = await stateStore.updateWorkflowStep(current.id, patch);
  if (!updated) return null;

  await emit({
    kind: "workflow_step_completed",
    jobId: updated.jobId,
    stepId: updated.id,
    ordinal: updated.ordinal,
    worker: updated.workerName,
    status: options.status,
    ...(updated.childRunId ? { childRunId: updated.childRunId } : {}),
    ...(updated.error ? { error: updated.error } : {}),
    ...(updated.usage ? { usage: updated.usage } : {}),
  });
  return updated;
}

export interface CancelChildRunIfActiveOptions {
  stateStore: StateStore;
  cancelRun: (runId: string) => Promise<unknown>;
  childRunId: string;
}

/**
 * Cancels a step's child run only while it is still active (`queued`, `running` or
 * `paused_on_gate`). Missing and finished children are left alone, and a child that finishes
 * between the read and the cancel call is ignored. Returns whether a cancel was attempted.
 */
export async function cancelChildRunIfActive(
  options: CancelChildRunIfActiveOptions,
): Promise<boolean> {
  const { stateStore, cancelRun, childRunId } = options;
  const child = await stateStore.getRun(childRunId);
  if (!child || !ACTIVE_CHILD_RUN_STATUSES.has(child.status)) return false;
  try {
    await cancelRun(child.id);
    return true;
  } catch {
    // The child may have finished between reading it and cancelling it.
    return false;
  }
}

export interface CancelWorkflowStepsOptions extends WorkflowLifecycleRuntime {
  jobId: string;
  reason: string;
  finishedAt?: string;
}

/**
 * Cancels every pending/running step of a job (with or without a child run) and cascades to
 * each step's active child run. Already-terminal steps are left as they are. Returns the latest
 * step records so callers can refresh their in-memory view.
 */
export async function cancelWorkflowSteps(
  options: CancelWorkflowStepsOptions,
): Promise<WorkflowStepRecord[]> {
  const { stateStore, emit, cancelRun, jobId, reason } = options;
  const finishedAt = options.finishedAt ?? new Date().toISOString();
  const steps = await stateStore.listWorkflowSteps(jobId);
  const latest: WorkflowStepRecord[] = [];
  for (const step of steps) {
    let settled = step;
    if (ACTIVE_STEP_STATUSES.has(step.status)) {
      const updated = await settleWorkflowStep({
        stateStore,
        emit,
        step,
        status: "cancelled",
        error: reason,
        finishedAt,
      });
      if (updated) settled = updated;
    }
    if (settled.childRunId) {
      await cancelChildRunIfActive({
        stateStore,
        cancelRun,
        childRunId: settled.childRunId,
      });
    }
    latest.push(settled);
  }
  return latest;
}

export interface FinalizeCancelledWorkflowJobOptions extends WorkflowLifecycleRuntime {
  job: WorkflowJobRecord;
  reason?: string;
  finishedAt?: string;
}

/**
 * Finalizes a cancelled workflow job: flips a queued/running job to `cancelled`, cancels its
 * pending/running steps and active child runs, and emits one `workflow_job_completed` event.
 * Safe for jobs a caller already marked cancelled (root-run cancellation) and idempotent across
 * retries: already-cancelled jobs still cascade missing work but never emit a second job event.
 */
export async function finalizeCancelledWorkflowJob(
  options: FinalizeCancelledWorkflowJobOptions,
): Promise<WorkflowJobRecord | null> {
  const { stateStore, emit, cancelRun, job } = options;
  const reason = options.reason ?? "Workflow job was cancelled.";
  const finishedAt = options.finishedAt ?? new Date().toISOString();
  const current = await stateStore.getWorkflowJob(job.id);
  if (!current) return null;
  if (current.status === "completed" || current.status === "failed") return current;

  const wasAlreadyCancelled = current.status === "cancelled";
  let updated = current;
  if (current.status === "queued" || current.status === "running") {
    updated =
      (await stateStore.updateWorkflowJob(current.id, {
        status: "cancelled",
        finishedAt,
        updatedAt: finishedAt,
        leaseOwner: null,
        leaseExpiresAt: null,
      })) ?? current;
  }

  await cancelWorkflowSteps({
    stateStore,
    emit,
    cancelRun,
    jobId: current.id,
    reason,
    finishedAt,
  });

  const alreadyEmitted = wasAlreadyCancelled
    ? await hasCancelledJobCompletedEvent(stateStore, current.parentRunId, current.id)
    : false;
  if (!alreadyEmitted) {
    await emit({
      kind: "workflow_job_completed",
      jobId: current.id,
      status: "cancelled",
      error: reason,
    });
  }
  return updated;
}

async function hasCancelledJobCompletedEvent(
  stateStore: StateStore,
  runId: string,
  jobId: string,
): Promise<boolean> {
  const events = await stateStore.listEvents({ runId });
  return events.some(
    (record) =>
      record.event.kind === "workflow_job_completed" &&
      record.event.jobId === jobId &&
      record.event.status === "cancelled",
  );
}
