import type {
  EventRecord,
  NormalizedEvent,
  StateStore,
  UsageMetrics,
  WorkflowJobCompletion,
  WorkflowJobRecord,
  WorkflowStepRecord,
} from "@deepagentsdk/factory-protocol";

/** Broadcast an already durable event. The store owns persistence and sequence allocation. */
export type WorkflowEventEmitter = (record: EventRecord) => void | Promise<void>;

export interface WorkflowStepRuntime {
  stateStore: StateStore;
  publish: WorkflowEventEmitter;
  redactEvent?: (event: NormalizedEvent) => NormalizedEvent;
}

export interface WorkflowLifecycleRuntime extends WorkflowStepRuntime {
  cancelRun: (runId: string) => Promise<unknown>;
}

export type WorkflowStepTerminalStatus = "succeeded" | "failed" | "cancelled";

const ACTIVE_STEP_STATUSES = new Set<string>(["pending", "running"]);
const ACTIVE_CHILD_RUN_STATUSES = new Set<string>(["queued", "running", "paused_on_gate"]);

export interface SettleWorkflowStepOptions extends WorkflowStepRuntime {
  step: WorkflowStepRecord;
  status: WorkflowStepTerminalStatus;
  result?: unknown;
  error?: string | null;
  usage?: UsageMetrics;
  finishedAt?: string;
  leaseOwner?: string;
}

async function publishCommitted(publish: WorkflowEventEmitter, record: EventRecord): Promise<void> {
  try {
    await publish(record);
  } catch {
    // A disconnected listener can replay the durable event. Continue the cancellation cascade.
  }
}

/** Racing callers observe the same terminal row. A replaced call has no result to return. */
export async function settleWorkflowStep(
  options: SettleWorkflowStepOptions,
): Promise<WorkflowStepRecord | null> {
  const { stateStore, publish, step, status, result, error, usage, leaseOwner, redactEvent } = options;
  const committed = await stateStore.commitWorkflowStep({
    step, status, result, error, usage, leaseOwner, redactEvent,
    finishedAt: options.finishedAt ?? new Date().toISOString(),
  });
  if (committed?.event) await publishCommitted(publish, committed.event);
  return committed?.step ?? null;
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
  const { stateStore, publish, redactEvent, cancelRun, jobId, reason } = options;
  const finishedAt = options.finishedAt ?? new Date().toISOString();
  const steps = await stateStore.listWorkflowSteps(jobId);
  const latest: WorkflowStepRecord[] = [];
  for (const step of steps) {
    let settled = step;
    if (ACTIVE_STEP_STATUSES.has(step.status)) {
      const updated = await settleWorkflowStep({
        stateStore,
        publish,
        redactEvent,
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

/** Commit the job and pending step outcomes together, then notify listeners and stop live
 * children. Retrying a cancellation also picks up children left running after an interruption. */
export async function finishWorkflowJob(
  runtime: WorkflowLifecycleRuntime,
  input: WorkflowJobCompletion,
): Promise<WorkflowJobRecord | null> {
  const { stateStore, publish, redactEvent } = runtime;
  const committed = await stateStore.commitWorkflowJob({ ...input, redactEvent });
  if (!committed) return null;
  const { job, events } = committed;
  for (const event of events) await publishCommitted(publish, event);
  if (job.status === input.status && (job.status === "cancelled" || job.status === "failed")) {
    await cancelWorkflowSteps({
      ...runtime,
      jobId: job.id,
      reason: input.error ?? "Workflow stopped.",
      finishedAt: input.finishedAt,
    });
  }
  return job;
}

export async function finalizeCancelledWorkflowJob(
  options: FinalizeCancelledWorkflowJobOptions,
): Promise<WorkflowJobRecord | null> {
  return finishWorkflowJob(options, {
    jobId: options.job.id,
    status: "cancelled",
    error: options.reason ?? "Workflow job was cancelled.",
    finishedAt: options.finishedAt ?? new Date().toISOString(),
  });
}
