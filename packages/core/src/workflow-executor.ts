import { randomUUID } from "node:crypto";
import type {
  NormalizedEvent,
  RunRecord,
  StateStore,
  UsageMetrics,
  WorkflowJobRecord,
  WorkflowStepRecord,
} from "@deepagentsdk/factory-protocol";
import type { CloudAgentRunEngine } from "./cloud-agent-runner.ts";
import type { DynamicWorkerSpec, ValidatedDynamicWorkerSpec } from "./dynamic-workers.ts";
import {
  computeWorkflowCallHash,
  resolveWorkflowConfig,
  validateWorkflowAgentCall,
  workerSpecForPlan,
  type ResolvedWorkflowConfig,
  type RuntimeWorkflowConfig,
  type WorkflowAgentCall,
} from "./workflow-types.ts";
import {
  runWorkflowScript,
  WorkflowScriptCancelledError,
  WorkflowScriptError,
  type WorkflowScriptRuntimeLimits,
} from "./workflow-runtime.ts";

/** A step's `changes: "apply"` merge failed (conflicts, missing workspace, etc.). */
export class WorkflowApplyError extends Error {
  readonly files: string[];
  constructor(message: string, files: string[] = []) {
    super(message);
    this.name = "WorkflowApplyError";
    this.files = files;
  }
}

/** The root run no longer has a live workspace to merge changes into (fatal for the job). */
export class WorkflowRootWorkspaceInactiveError extends WorkflowApplyError {
  constructor(message = "The root run workspace is no longer active, so workflow changes can't be applied.") {
    super(message, []);
    this.name = "WorkflowRootWorkspaceInactiveError";
  }
}

export class WorkflowCancelledError extends Error {
  constructor(message = "Workflow job was cancelled.") {
    super(message);
    this.name = "WorkflowCancelledError";
  }
}

/** This server lost the job's lease; leave it for whoever owns it now. */
export class WorkflowLeaseLostError extends Error {
  constructor(message = "Workflow job lease was lost.") {
    super(message);
    this.name = "WorkflowLeaseLostError";
  }
}

/** The executor stopped (server shutdown); leave the job running with its lease released. */
export class WorkflowExecutorStoppedError extends Error {
  constructor(message = "Workflow executor stopped.") {
    super(message);
    this.name = "WorkflowExecutorStoppedError";
  }
}

export interface WorkflowExecutorOptions {
  stateStore: StateStore;
  runEngine: CloudAgentRunEngine;
  config?: RuntimeWorkflowConfig | Partial<ResolvedWorkflowConfig>;
  leaseTtlMs?: number;
  pollIntervalMs?: number;
  childPollIntervalMs?: number;
  workerId?: string;
  /** Test/embedding override for the QuickJS runtime limits. */
  scriptLimits?: WorkflowScriptRuntimeLimits;
}

export function workflowStepExternalRef(jobId: string, ordinal: number, callHash: string): string {
  return `${jobId}:${ordinal}:${callHash}`;
}

function clampText(value: unknown, maxChars: number): string {
  const text = typeof value === "string" ? value : (() => {
    try {
      const serialized = JSON.stringify(value);
      return serialized === undefined ? String(value) : serialized;
    } catch {
      return String(value);
    }
  })();
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

function normalizePhaseTitle(value: unknown): string {
  const text = typeof value === "string" ? value.trim() : String(value ?? "").trim();
  return clampText(text || "(phase)", 120);
}

function normalizeLogMessage(value: unknown): string {
  const text = typeof value === "string" ? value : clampText(value, 2000);
  return clampText(text, 2000);
}

function isTerminalRunStatus(status: RunRecord["status"]): boolean {
  return status === "succeeded" || status === "failed" || status === "cancelled";
}

function isAbortLike(error: unknown): boolean {
  return (
    error instanceof WorkflowCancelledError ||
    error instanceof WorkflowLeaseLostError ||
    error instanceof WorkflowExecutorStoppedError ||
    error instanceof WorkflowRootWorkspaceInactiveError
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Cancels one workflow job and its non-terminal child runs. The root run keeps going.
 * Exported so the foreman's `cancel_workflow` MCP tool and engine cancellation share one path.
 */
export async function cancelWorkflowJob(options: {
  stateStore: StateStore;
  runEngine: CloudAgentRunEngine;
  jobId: string;
  reason?: string;
}): Promise<WorkflowJobRecord | null> {
  const { stateStore, runEngine, jobId } = options;
  const job = await stateStore.getWorkflowJob(jobId);
  if (!job) return null;
  if (job.status !== "queued" && job.status !== "running") return job;
  const reason = options.reason ?? "Workflow job was cancelled.";
  const at = new Date().toISOString();
  const updated = await stateStore.updateWorkflowJob(job.id, {
    status: "cancelled",
    finishedAt: at,
    updatedAt: at,
    leaseOwner: null,
    leaseExpiresAt: null,
  });
  const steps = await stateStore.listWorkflowSteps(job.id);
  for (const step of steps) {
    if (step.status === "running" || step.status === "pending") {
      await stateStore.updateWorkflowStep(step.id, {
        status: "cancelled",
        finishedAt: at,
        error: reason,
      });
      await runEngine.emitRunEvent(job.parentRunId, {
        kind: "workflow_step_completed",
        jobId: job.id,
        stepId: step.id,
        ordinal: step.ordinal,
        worker: step.workerName,
        status: "cancelled",
        ...(step.childRunId ? { childRunId: step.childRunId } : {}),
        error: reason,
      });
    }
    if (step.childRunId) {
      const child = await stateStore.getRun(step.childRunId);
      if (
        child &&
        (child.status === "queued" ||
          child.status === "running" ||
          child.status === "paused_on_gate")
      ) {
        try {
          await runEngine.cancelRun(child.id);
        } catch {
          // The child may have finished between reading it and cancelling it.
        }
      }
    }
  }
  await runEngine.emitRunEvent(job.parentRunId, {
    kind: "workflow_job_completed",
    jobId: job.id,
    status: "cancelled",
    error: reason,
  });
  return updated;
}

interface JobContext {
  job: WorkflowJobRecord;
  rootRunId: string;
  controller: AbortController;
  workerSpecs: Map<string, ValidatedDynamicWorkerSpec>;
  workers: WorkflowWorkerRecordLite[];
  maxParallel: number;
  maxAgents: number;
  steps: Map<number, WorkflowStepRecord>;
  stepDone: Map<number, Promise<void>>;
  activeTurns: number;
  waitQueue: Array<() => void>;
  fatalError?: Error;
  emit: (event: NormalizedEvent) => Promise<void>;
}

interface WorkflowWorkerRecordLite {
  name: string;
  spec: Record<string, unknown>;
}

export class WorkflowExecutor {
  private readonly stateStore: StateStore;
  private readonly runEngine: CloudAgentRunEngine;
  private readonly config: ResolvedWorkflowConfig;
  private readonly leaseTtlMs: number;
  private readonly pollIntervalMs: number;
  private readonly childPollIntervalMs: number;
  private readonly workerId: string;
  private readonly scriptLimits?: WorkflowScriptRuntimeLimits;
  private running = false;
  private stopRequested = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  private readonly activeJobs = new Map<
    string,
    { controller: AbortController; promise: Promise<void> }
  >();
  private readonly rootAgentLocks = new Map<string, Promise<void>>();
  private readonly reservedAgents = new Map<string, number>();

  constructor(options: WorkflowExecutorOptions) {
    this.stateStore = options.stateStore;
    this.runEngine = options.runEngine;
    this.config = resolveWorkflowConfig(options.config);
    this.leaseTtlMs = Math.max(100, options.leaseTtlMs ?? 60_000);
    this.pollIntervalMs = Math.max(10, options.pollIntervalMs ?? 500);
    this.childPollIntervalMs = Math.max(10, options.childPollIntervalMs ?? 200);
    this.workerId = options.workerId ?? `workflow-${randomUUID().slice(0, 8)}`;
    this.scriptLimits = options.scriptLimits;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.stopRequested = false;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.pollIntervalMs);
    void this.tick();
  }

  stop(): void {
    this.running = false;
    this.stopRequested = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    for (const { controller } of this.activeJobs.values()) {
      controller.abort(new WorkflowExecutorStoppedError());
    }
    void this.releaseActiveLeases();
  }

  /** Wakes the executor after a new job is queued. */
  wake(): void {
    if (!this.running) return;
    void this.tick();
  }

  private async releaseActiveLeases(): Promise<void> {
    const at = new Date().toISOString();
    for (const jobId of this.activeJobs.keys()) {
      try {
        await this.stateStore.updateWorkflowJob(jobId, {
          leaseOwner: null,
          leaseExpiresAt: null,
          updatedAt: at,
        });
      } catch {
        // The lease expiry covers a failed release.
      }
    }
  }

  /** Claims queued jobs (and running jobs with expired leases) and starts them. */
  async tick(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      for (;;) {
        if (this.stopRequested) break;
        const job = await this.stateStore.claimNextWorkflowJob(this.workerId, this.leaseTtlMs);
        if (!job) break;
        this.launchJob(job);
      }
    } finally {
      this.polling = false;
    }
  }

  /** Claims all available jobs and waits for them to finish (useful in tests). */
  async runUntilIdle(): Promise<void> {
    await this.tick();
    await this.drain();
  }

  async drain(): Promise<void> {
    await Promise.allSettled([...this.activeJobs.values()].map(({ promise }) => promise));
    while (this.activeJobs.size > 0) {
      await Promise.allSettled([...this.activeJobs.values()].map(({ promise }) => promise));
    }
  }

  private launchJob(job: WorkflowJobRecord): void {
    const controller = new AbortController();
    const promise = this.runJob(job, controller)
      .catch(() => {
        // Errors are recorded on the job record.
      })
      .finally(() => {
        this.activeJobs.delete(job.id);
        if (this.running) this.wake();
      });
    this.activeJobs.set(job.id, { controller, promise });
  }

  private async runJob(job: WorkflowJobRecord, controller: AbortController): Promise<void> {
    const rootRunId = job.parentRunId;
    const workers = await this.stateStore.listWorkflowWorkers(job.id);
    const workerSpecs = new Map<string, ValidatedDynamicWorkerSpec>();
    for (const worker of workers) {
      workerSpecs.set(worker.name, worker.spec as unknown as ValidatedDynamicWorkerSpec);
    }
    const maxParallel = Math.max(
      1,
      Math.min(job.limits?.maxParallel ?? this.config.maxParallel, this.config.maxParallel),
    );
    const maxAgents = Math.max(
      1,
      Math.min(job.limits?.maxAgents ?? this.config.maxStepsPerPlan, this.config.maxStepsPerPlan),
    );
    let eventChain = Promise.resolve();
    const emit = (event: NormalizedEvent): Promise<void> => {
      eventChain = eventChain
        .then(() => this.runEngine.emitRunEvent(rootRunId, event))
        .catch(() => {});
      return eventChain;
    };
    const ctx: JobContext = {
      job,
      rootRunId,
      controller,
      workerSpecs,
      workers: workers.map(({ name, spec }) => ({ name, spec })),
      maxParallel,
      maxAgents,
      steps: new Map(),
      stepDone: new Map(),
      activeTurns: 0,
      waitQueue: [],
      emit,
    };

    const monitorState = { lastRenew: Date.now(), checking: false };
    const monitor = setInterval(() => {
      void this.monitorJob(ctx, monitorState);
    }, Math.max(20, Math.min(this.pollIntervalMs, 250)));

    try {
      const existingRoot = await this.stateStore.getRun(rootRunId);
      if (!existingRoot) {
        await this.finishJob(ctx, "failed", { error: "Root run for this workflow job no longer exists." });
        return;
      }
      if (existingRoot.cancelRequestedAt || existingRoot.status === "cancelled") {
        await this.finishJob(ctx, "cancelled", { error: "The root run was cancelled." });
        return;
      }
      const steps = await this.stateStore.listWorkflowSteps(job.id);
      for (const step of steps) ctx.steps.set(step.ordinal, step);

      await emit({
        kind: "workflow_job_started",
        jobId: job.id,
        planRevision: job.planRevision,
        workers: workers.map((worker) => worker.name),
      });

      let scriptResult: unknown;
      let jobError: unknown;
      try {
        scriptResult = await runWorkflowScript({
          code: job.script,
          args: job.args ?? {},
          maxParallel,
          maxSteps: this.config.maxStepsPerPlan,
          host: {
            onAgent: (call, ordinal) => this.executeAgentStep(ctx, call, ordinal),
            onPhase: (title) => {
              const atOrdinal = ctx.steps.size > 0 ? Math.max(...ctx.steps.keys()) : undefined;
              void emit({
                kind: "workflow_phase",
                jobId: job.id,
                title: normalizePhaseTitle(title),
                ...(atOrdinal !== undefined ? { atOrdinal } : {}),
              });
            },
            onLog: (message) => {
              void emit({
                kind: "workflow_log",
                jobId: job.id,
                message: normalizeLogMessage(message),
              });
            },
          },
          signal: controller.signal,
          ...(this.scriptLimits ? { limits: this.scriptLimits } : {}),
        });
      } catch (err) {
        jobError = err;
      }

      await eventChain;

      if (controller.signal.aborted) {
        const reason = controller.signal.reason;
        if (reason instanceof WorkflowLeaseLostError || reason instanceof WorkflowExecutorStoppedError) {
          return;
        }
        if (reason instanceof WorkflowRootWorkspaceInactiveError) {
          await this.finishJob(ctx, "failed", { error: reason.message });
          return;
        }
        const current = await this.stateStore.getWorkflowJob(job.id);
        if (
          reason instanceof WorkflowCancelledError ||
          current?.status === "cancelled" ||
          !current ||
          (await this.stateStore.getRun(rootRunId))?.cancelRequestedAt
        ) {
          await this.finishJob(ctx, "cancelled", { error: errorMessage(reason) });
          return;
        }
        await this.finishJob(ctx, "failed", { error: errorMessage(reason) });
        return;
      }

      if (ctx.fatalError) {
        await this.finishJob(ctx, "failed", { error: errorMessage(ctx.fatalError) });
        return;
      }

      if (jobError !== undefined) {
        const current = await this.stateStore.getWorkflowJob(job.id);
        const root = await this.stateStore.getRun(rootRunId);
        if (
          jobError instanceof WorkflowScriptCancelledError ||
          current?.status === "cancelled" ||
          root?.cancelRequestedAt ||
          root?.status === "cancelled"
        ) {
          await this.finishJob(ctx, "cancelled", { error: errorMessage(jobError) });
          return;
        }
        const safe = this.safeError(rootRunId, jobError);
        await this.finishJob(ctx, "failed", { error: safe });
        return;
      }

      const safeResult = this.runEngine.redactForRun(rootRunId, scriptResult === undefined ? null : scriptResult);
      await this.finishJob(ctx, "completed", { result: safeResult });
    } catch (err) {
      if (controller.signal.reason instanceof WorkflowLeaseLostError || controller.signal.reason instanceof WorkflowExecutorStoppedError) {
        return;
      }
      if (!controller.signal.aborted) {
        await this.finishJob(ctx, "failed", { error: this.safeError(rootRunId, err) });
      }
    } finally {
      clearInterval(monitor);
    }
  }

  private async monitorJob(
    ctx: JobContext,
    state: { lastRenew: number; checking: boolean },
  ): Promise<void> {
    if (state.checking || ctx.controller.signal.aborted) return;
    state.checking = true;
    try {
      const current = await this.stateStore.getWorkflowJob(ctx.job.id);
      if (!current) {
        ctx.controller.abort(new WorkflowLeaseLostError("Workflow job no longer exists."));
        return;
      }
      if (current.status === "cancelled") {
        ctx.controller.abort(new WorkflowCancelledError());
        return;
      }
      if (current.status !== "running" || current.leaseOwner !== this.workerId) {
        ctx.controller.abort(new WorkflowLeaseLostError());
        return;
      }
      const root = await this.stateStore.getRun(ctx.rootRunId);
      if (!root || root.cancelRequestedAt || root.status === "cancelled") {
        ctx.controller.abort(new WorkflowCancelledError("The root run was cancelled."));
        return;
      }
      if (Date.now() - state.lastRenew >= this.leaseTtlMs / 3) {
        const renewed = await this.stateStore.renewWorkflowJobLease(
          ctx.job.id,
          this.workerId,
          this.leaseTtlMs,
        );
        if (!renewed) {
          ctx.controller.abort(new WorkflowLeaseLostError());
          return;
        }
        state.lastRenew = Date.now();
      }
    } catch {
      // Transient store errors are retried on the next tick.
    } finally {
      state.checking = false;
    }
  }

  private safeError(rootRunId: string, error: unknown): string {
    const message = errorMessage(error);
    const redacted = this.runEngine.redactForRun(rootRunId, message);
    return clampText(typeof redacted === "string" ? redacted : message, 4000);
  }

  private redactText(rootRunId: string, value: string): string {
    const redacted = this.runEngine.redactForRun(rootRunId, value);
    return typeof redacted === "string" ? redacted : value;
  }

  private async finishJob(
    ctx: JobContext,
    status: "completed" | "failed" | "cancelled",
    options: { result?: unknown; error?: string },
  ): Promise<WorkflowJobRecord | null> {
    const current = await this.stateStore.getWorkflowJob(ctx.job.id);
    if (!current) return null;
    if (current.status === "completed" || current.status === "failed" || current.status === "cancelled") {
      return current;
    }
    if (status !== "cancelled" && current.leaseOwner !== this.workerId) {
      return current;
    }
    const finishedAt = new Date().toISOString();
    const safeError = options.error ? clampText(this.redactText(ctx.rootRunId, options.error), 4000) : undefined;
    const updated = await this.stateStore.updateWorkflowJob(ctx.job.id, {
      status,
      ...(status === "completed" ? { result: options.result === undefined ? null : options.result } : {}),
      ...(safeError !== undefined ? { error: safeError } : {}),
      finishedAt,
      leaseOwner: null,
      leaseExpiresAt: null,
      updatedAt: finishedAt,
    });
    if (!updated) return null;
    await ctx.emit({
      kind: "workflow_job_completed",
      jobId: ctx.job.id,
      status,
      ...(safeError ? { error: safeError } : {}),
    });
    if (status !== "completed") {
      await this.cancelRunningChildren(ctx, safeError ?? (status === "cancelled" ? "Workflow was cancelled." : "Workflow failed."));
    }
    return updated;
  }

  private async cancelRunningChildren(ctx: JobContext, reason: string): Promise<void> {
    const at = new Date().toISOString();
    for (const step of [...ctx.steps.values()]) {
      if (!step.childRunId) continue;
      const child = await this.stateStore.getRun(step.childRunId);
      if (
        child &&
        (child.status === "queued" ||
          child.status === "running" ||
          child.status === "paused_on_gate")
      ) {
        try {
          await this.runEngine.cancelRun(child.id);
        } catch {
          // Already finished.
        }
      }
      if (step.status === "running" || step.status === "pending") {
        const updated = await this.stateStore.updateWorkflowStep(step.id, {
          status: "cancelled",
          finishedAt: at,
          error: reason,
        });
        if (updated) {
          ctx.steps.set(step.ordinal, updated);
          await ctx.emit({
            kind: "workflow_step_completed",
            jobId: ctx.job.id,
            stepId: step.id,
            ordinal: step.ordinal,
            worker: step.workerName,
            status: "cancelled",
            childRunId: step.childRunId,
            error: reason,
          });
        }
      }
    }
  }

  private async acquireTurn(ctx: JobContext): Promise<() => void> {
    return new Promise((resolve) => {
      const grant = () => {
        ctx.activeTurns++;
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          ctx.activeTurns--;
          const next = ctx.waitQueue.shift();
          if (next) next();
        });
      };
      if (ctx.activeTurns < ctx.maxParallel) grant();
      else ctx.waitQueue.push(grant);
    });
  }

  private async reserveRootAgent(rootRunId: string): Promise<() => void> {
    const previous = this.rootAgentLocks.get(rootRunId) ?? Promise.resolve();
    let releaseLock!: () => void;
    const lock = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    this.rootAgentLocks.set(
      rootRunId,
      previous.then(() => lock),
    );
    await previous.catch(() => {});
    try {
      const existing = await this.countRootWorkflowChildren(rootRunId);
      const reserved = this.reservedAgents.get(rootRunId) ?? 0;
      const total = existing + reserved;
      if (total >= this.config.maxAgentsPerRun) {
        throw new Error(
          `This root run has started ${total} workflow child runs, the most it may start (maxAgentsPerRun: ${this.config.maxAgentsPerRun}).`,
        );
      }
      this.reservedAgents.set(rootRunId, reserved + 1);
    } finally {
      releaseLock();
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (this.reservedAgents.get(rootRunId) ?? 1) - 1;
      if (next <= 0) this.reservedAgents.delete(rootRunId);
      else this.reservedAgents.set(rootRunId, next);
    };
  }

  private async countRootWorkflowChildren(rootRunId: string): Promise<number> {
    const jobs = await this.stateStore.listWorkflowJobsForRun(rootRunId);
    let count = 0;
    for (const job of jobs) {
      const steps = await this.stateStore.listWorkflowSteps(job.id);
      count += steps.filter((step) => step.childRunId !== undefined).length;
    }
    return count;
  }

  private async findChildByExternalRef(
    rootRunId: string,
    ref: string,
  ): Promise<RunRecord | null> {
    const children = await this.stateStore.listRuns({ parentRunId: rootRunId, limit: 1000 });
    return children.find((child) => child.externalRef === ref) ?? null;
  }

  private async executeAgentStep(
    ctx: JobContext,
    rawCall: unknown,
    ordinal: number,
  ): Promise<unknown> {
    const { job, rootRunId, controller } = ctx;
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    ctx.stepDone.set(ordinal, done);
    let step: WorkflowStepRecord | undefined;
    let releaseTurn: (() => void) | undefined;
    let stepAlreadyFinished = false;
    try {
      if (controller.signal.aborted) throw controller.signal.reason ?? new WorkflowCancelledError();
      const graphNodeIds = job.graph
        ? new Set(job.graph.nodes.map((node) => node.id))
        : undefined;
      const validated = validateWorkflowAgentCall(rawCall, ctx.workerSpecs, graphNodeIds);
      if (!validated.ok) {
        throw new Error(`Invalid agent() call: ${validated.problems.join(" ")}`);
      }
      const call = validated.call;
      const callHash = computeWorkflowCallHash({ ordinal, ...call });
      const ref = workflowStepExternalRef(job.id, ordinal, callHash);
      const existing = ctx.steps.get(ordinal) ?? (await this.stateStore.getWorkflowStepByOrdinal(job.id, ordinal));

      if (existing && existing.callHash === callHash) {
        if (existing.status === "succeeded") {
          return existing.result;
        }
        if (existing.status === "failed" || existing.status === "cancelled") {
          throw new Error(existing.error ?? `Workflow step ${ordinal} ${existing.status}.`);
        }
        step = existing;
        ctx.steps.set(ordinal, existing);
        if (existing.childRunId) {
          // Adopt the existing child run on replay/lease recovery.
          releaseTurn = await this.acquireTurn(ctx);
          const result = await this.awaitChildAndFinish(ctx, step, call, callHash, existing.childRunId);
          return result;
        }
        const adopted = await this.findChildByExternalRef(rootRunId, ref);
        if (adopted) {
          step = (await this.stateStore.updateWorkflowStep(existing.id, {
            childRunId: adopted.id,
            status: "running",
            startedAt: existing.startedAt ?? new Date().toISOString(),
          }))!;
          ctx.steps.set(ordinal, step);
          releaseTurn = await this.acquireTurn(ctx);
          await ctx.emit({
            kind: "workflow_step_started",
            jobId: job.id,
            stepId: step.id,
            ordinal,
            worker: call.worker,
            ...(step.title ? { title: step.title } : {}),
            childRunId: adopted.id,
          });
          const result = await this.awaitChildAndFinish(ctx, step, call, callHash, adopted.id);
          return result;
        }
        // The step existed but its child never started: spawn fresh below.
      } else if (existing) {
        // A changed call hash invalidates later cached ordinals.
        await this.invalidateLaterSteps(ctx, ordinal);
      } else {
        const hasLater = [...ctx.steps.keys()].some((key) => key > ordinal);
        if (hasLater) await this.invalidateLaterSteps(ctx, ordinal);
      }

      // Plan and per-root caps are checked before creating a step/child.
      const dispatched = [...ctx.steps.values()].filter((entry) => entry.childRunId !== undefined).length;
      if (dispatched >= ctx.maxAgents) {
        throw new Error(
          `Workflow agent limit reached: this plan allows at most ${ctx.maxAgents} workflow child run${ctx.maxAgents === 1 ? "" : "s"} (limits.maxAgents).`,
        );
      }

      const workerSpec = ctx.workerSpecs.get(call.worker);
      if (!workerSpec) throw new Error(`Unknown workflow worker '${call.worker}'.`);
      const nowIso = new Date().toISOString();
      const safePrompt = this.redactText(rootRunId, call.prompt);
      const safeTitle = call.title ? this.redactText(rootRunId, call.title) : undefined;
      const freshStep: WorkflowStepRecord = step
        ? {
            ...step,
            callHash,
            workerName: call.worker,
            ...(safeTitle ? { title: safeTitle } : { title: undefined }),
            ...(call.nodeId ? { nodeId: call.nodeId } : { nodeId: undefined }),
            prompt: safePrompt,
            ...(call.schema ? { schema: call.schema } : { schema: undefined }),
            changes: call.changes,
            childRunId: undefined,
            status: "running",
            result: undefined,
            error: undefined,
            usage: undefined,
            startedAt: nowIso,
            finishedAt: undefined,
          }
        : {
            id: `wfs_${randomUUID().slice(0, 8)}`,
            jobId: job.id,
            parentRunId: rootRunId,
            ordinal,
            callHash,
            workerName: call.worker,
            ...(safeTitle ? { title: safeTitle } : {}),
            ...(call.nodeId ? { nodeId: call.nodeId } : {}),
            prompt: safePrompt,
            ...(call.schema ? { schema: call.schema } : {}),
            changes: call.changes,
            status: "running",
            createdAt: nowIso,
            startedAt: nowIso,
          };
      step = await this.stateStore.upsertWorkflowStep(freshStep);
      ctx.steps.set(ordinal, step);

      const releaseReservation = await this.reserveRootAgent(rootRunId).catch(async (err) => {
        await this.failStep(ctx, step!, errorMessage(err), "failed");
        stepAlreadyFinished = true;
        throw err;
      });
      try {
        releaseTurn = await this.acquireTurn(ctx);
        const spawned = await this.runEngine.spawnChildRun(
          rootRunId,
          {
            prompt: safePrompt,
            ...(safeTitle ? { title: safeTitle } : {}),
            worker: call.worker,
            dynamicWorker: workerSpecForPlan(workerSpec) as DynamicWorkerSpec,
            ...(call.schema ? { responseSchema: call.schema } : {}),
            triggerSource: `workflow:${job.id}`,
            externalRef: ref,
          },
          {},
        );
        step = (await this.stateStore.updateWorkflowStep(step.id, {
          childRunId: spawned.run.id,
          status: "running",
          startedAt: step.startedAt ?? nowIso,
        }))!;
        ctx.steps.set(ordinal, step);
        releaseReservation();
        await ctx.emit({
          kind: "workflow_step_started",
          jobId: job.id,
          stepId: step.id,
          ordinal,
          worker: call.worker,
          ...(step.title ? { title: step.title } : {}),
          childRunId: spawned.run.id,
        });
        const result = await this.awaitChildAndFinish(ctx, step, call, callHash, spawned.run.id);
        return result;
      } catch (err) {
        releaseReservation();
        throw err;
      }
    } catch (err) {
      if (
        step &&
        !stepAlreadyFinished &&
        !(err instanceof WorkflowLeaseLostError) &&
        !(err instanceof WorkflowExecutorStoppedError)
      ) {
        const currentJob = await this.stateStore.getWorkflowJob(job.id);
        const currentStep = await this.stateStore.getWorkflowStepByOrdinal(job.id, ordinal);
        const aborted = controller.signal.aborted;
        if (aborted) {
          if (
            currentStep &&
            (currentStep.status === "running" || currentStep.status === "pending") &&
            currentJob?.status === "cancelled"
          ) {
            await this.failStep(ctx, currentStep, errorMessage(controller.signal.reason ?? err), "cancelled");
            stepAlreadyFinished = true;
          }
        } else if (currentStep && (currentStep.status === "running" || currentStep.status === "pending")) {
          await this.failStep(ctx, currentStep, errorMessage(err), "failed");
          stepAlreadyFinished = true;
        }
      }
      if (err instanceof WorkflowRootWorkspaceInactiveError) {
        ctx.fatalError = err;
        if (!controller.signal.aborted) controller.abort(err);
      }
      throw err;
    } finally {
      releaseTurn?.();
      resolveDone();
      if (stepAlreadyFinished) step = undefined;
    }
  }

  private async invalidateLaterSteps(ctx: JobContext, ordinal: number): Promise<void> {
    await this.stateStore.deleteWorkflowStepsAfterOrdinal(ctx.job.id, ordinal);
    for (const key of [...ctx.steps.keys()]) {
      if (key > ordinal) ctx.steps.delete(key);
    }
  }

  private async failStep(
    ctx: JobContext,
    step: WorkflowStepRecord,
    message: string,
    status: "failed" | "cancelled",
  ): Promise<WorkflowStepRecord> {
    const safe = this.safeError(ctx.rootRunId, message);
    const finishedAt = new Date().toISOString();
    const updated = (await this.stateStore.updateWorkflowStep(step.id, {
      status,
      error: safe,
      finishedAt,
    }))!;
    ctx.steps.set(step.ordinal, updated);
    await ctx.emit({
      kind: "workflow_step_completed",
      jobId: ctx.job.id,
      stepId: step.id,
      ordinal: step.ordinal,
      worker: step.workerName,
      status,
      ...(updated.childRunId ? { childRunId: updated.childRunId } : {}),
      error: safe,
    });
    return updated;
  }

  private async awaitChildAndFinish(
    ctx: JobContext,
    step: WorkflowStepRecord,
    call: WorkflowAgentCall,
    callHash: string,
    childRunId: string,
  ): Promise<unknown> {
    const { rootRunId, controller, job } = ctx;
    const child = await this.waitForChild(ctx, childRunId, call.timeoutSec);
    if (child.status !== "succeeded") {
      const error =
        child.status === "failed"
          ? `Child run ${child.id} failed${child.errorCode ? ` (${child.errorCode})` : ""}${child.errorMessage ? `: ${child.errorMessage}` : "."}`
          : `Child run ${child.id} was cancelled.`;
      const safe = this.safeError(rootRunId, error);
      const updated = (await this.stateStore.updateWorkflowStep(step.id, {
        status: child.status === "cancelled" ? "cancelled" : "failed",
        error: safe,
        ...(child.usage ? { usage: child.usage } : {}),
        finishedAt: new Date().toISOString(),
      }))!;
      ctx.steps.set(step.ordinal, updated);
      await ctx.emit({
        kind: "workflow_step_completed",
        jobId: job.id,
        stepId: step.id,
        ordinal: step.ordinal,
        worker: call.worker,
        status: updated.status === "cancelled" ? "cancelled" : "failed",
        childRunId: child.id,
        error: safe,
        ...(child.usage ? { usage: child.usage } : {}),
      });
      throw new Error(safe);
    }

    let result: unknown;
    if (call.schema) {
      const structured = child.outputs?.structuredOutput;
      if (structured === undefined) {
        const safe = this.safeError(
          rootRunId,
          `Child run ${child.id} succeeded without structured output.`,
        );
        const updated = (await this.stateStore.updateWorkflowStep(step.id, {
          status: "failed",
          error: safe,
          ...(child.usage ? { usage: child.usage } : {}),
          finishedAt: new Date().toISOString(),
        }))!;
        ctx.steps.set(step.ordinal, updated);
        await ctx.emit({
          kind: "workflow_step_completed",
          jobId: job.id,
          stepId: step.id,
          ordinal: step.ordinal,
          worker: call.worker,
          status: "failed",
          childRunId: child.id,
          error: safe,
          ...(child.usage ? { usage: child.usage } : {}),
        });
        throw new Error(safe);
      }
      result = structured;
    } else {
      result = typeof child.outputs?.summary === "string" ? child.outputs.summary : "";
    }

    if (call.changes === "apply") {
      // Applies are serialized by ordinal: wait for every earlier ordinal to finish its apply.
      const earlier: Promise<void>[] = [];
      for (const [otherOrdinal, promise] of ctx.stepDone) {
        if (otherOrdinal < step.ordinal) earlier.push(promise);
      }
      if (earlier.length > 0) await Promise.all(earlier.map((promise) => promise.catch(() => {})));
      if (controller.signal.aborted) throw controller.signal.reason ?? new WorkflowCancelledError();
      if (!this.runEngine.hasActiveWorkspace(rootRunId)) {
        throw new WorkflowRootWorkspaceInactiveError();
      }
      try {
        const applied = await this.runEngine.applyChildChanges(rootRunId, child.id, {
          allowConflicts: false,
        });
        if (!applied.applied && applied.reason !== "There are no changes.") {
          const files = applied.conflicts?.map((conflict) => conflict.path) ?? [];
          const detail =
            files.length > 0
              ? `conflicted in: ${files.join(", ")}. Nothing was applied.`
              : (applied.reason ?? "the merge failed.");
          throw new WorkflowApplyError(
            `Applying changes from step ${step.ordinal} (${call.worker}) ${detail}`,
            files,
          );
        }
      } catch (err) {
        if (err instanceof WorkflowApplyError) throw err;
        const message = errorMessage(err);
        if (message.includes("has no workspace on this server")) {
          throw new WorkflowRootWorkspaceInactiveError();
        }
        throw new WorkflowApplyError(
          `Applying changes from step ${step.ordinal} (${call.worker}) failed: ${message}`,
          [],
        );
      }
    }

    const safeResult = this.runEngine.redactForRun(rootRunId, result);
    const updated = (await this.stateStore.updateWorkflowStep(step.id, {
      status: "succeeded",
      result: safeResult,
      error: null,
      ...(child.usage ? { usage: child.usage } : {}),
      finishedAt: new Date().toISOString(),
    }))!;
    ctx.steps.set(step.ordinal, updated);
    await ctx.emit({
      kind: "workflow_step_completed",
      jobId: job.id,
      stepId: step.id,
      ordinal: step.ordinal,
      worker: call.worker,
      status: "succeeded",
      childRunId: child.id,
      ...(child.usage ? { usage: child.usage } : {}),
    });
    void callHash;
    return result;
  }

  private async waitForChild(
    ctx: JobContext,
    childRunId: string,
    timeoutSec?: number,
  ): Promise<RunRecord> {
    const { controller, rootRunId } = ctx;
    const startedAt = Date.now();
    const timeoutMs = timeoutSec !== undefined ? timeoutSec * 1000 : undefined;
    for (;;) {
      if (controller.signal.aborted) throw controller.signal.reason ?? new WorkflowCancelledError();
      const job = await this.stateStore.getWorkflowJob(ctx.job.id);
      if (!job) throw new WorkflowLeaseLostError();
      if (job.status === "cancelled") throw new WorkflowCancelledError();
      const root = await this.stateStore.getRun(rootRunId);
      if (!root || root.cancelRequestedAt || root.status === "cancelled") {
        throw new WorkflowCancelledError("The root run was cancelled.");
      }
      const child = await this.stateStore.getRun(childRunId);
      if (!child) throw new Error(`Child run '${childRunId}' disappeared.`);
      if (isTerminalRunStatus(child.status)) return child;
      if (timeoutMs !== undefined && Date.now() - startedAt > timeoutMs) {
        try {
          await this.runEngine.cancelRun(childRunId);
        } catch {
          // ignore
        }
        throw new Error(`Workflow step timed out after ${timeoutSec}s.`);
      }
      await Bun.sleep(this.childPollIntervalMs);
    }
  }
}
