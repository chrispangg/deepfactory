import { randomUUID } from "node:crypto";
import type {
  ArtifactStore,
  CodeForgeAdapter,
  FactorySource,
  GateNotifier,
  GateRecord,
  HarnessAdapter,
  NormalizedEvent,
  RunRecord,
  RunRepoSpec,
  SandboxProvider,
  ScopeFrame,
  ScoreRecord,
  SecretProvider,
  StateStore,
  TaskBudget,
  TaskRecord,
  TaskRetry,
  TaskStep,
} from "@specfoundry/protocol";
import type {
  CompiledFactory,
  BlueprintEdge,
  BlueprintGate,
  ResolvedBlueprint,
  ResolvedBlueprintStage,
  ResolvedWorker,
} from "@specfoundry/spec";
import { CloudAgentRunEngine } from "./cloud-agent-runner.ts";
import {
  DeterministicBlueprintEvaluator,
  type BlueprintEvaluator,
  type TransitionDecision,
} from "./evaluator.ts";
import { describeSendBack, findSendBackEdges, isSendBack } from "./gate-answers.ts";
import { addRetryNote, planInterruptedRun, SERVER_STOPPED } from "./interrupted-run.ts";
import { SecretRedactor } from "./auth-guardrails.ts";
import { ScorerEngine } from "./scorer-engine.ts";
import { describeReachedLimit, TASK_LIMIT_REACHED, type TaskUsage } from "./task-limit.ts";

const DEFAULT_MAX_STEPS = 100;

export interface OrchestratorOptions {
  stateStore: StateStore;
  artifactStore: ArtifactStore;
  sandboxProvider: SandboxProvider;
  secretProvider: SecretProvider;
  harnesses: Record<string, HarnessAdapter>;
  codeForges?: Record<string, CodeForgeAdapter>;
  /** Optional shared CloudAgentRunEngine to execute Blueprint stages on the unified primitive. */
  runEngine?: CloudAgentRunEngine;
  /** Optional default harness override (e.g. "mock" for local dry-runs). */
  forceHarnessType?: string;
  evaluator?: BlueprintEvaluator;
  scorerEngine?: ScorerEngine;
  notifiers?: GateNotifier[];
  onEvent?: (taskId: string, event: NormalizedEvent, meta: { runId?: string; stageName?: string }) => void;
  /** Stages a task may run without an approval, so that a Blueprint can't loop forever. */
  maxSteps?: number;
  /** How long a task stays with this server after it stops responding. Defaults to 60 seconds. */
  leaseTtlMs?: number;
  /**
   * How often a stage starts again after the server stopped while its agent was working. Defaults
   * to 1. With 0, the task fails instead.
   */
  maxStageRestarts?: number;
}

export interface StartTaskRequest {
  prompt: string;
  triggerSource?: string;
  triggerPayload?: Record<string, unknown>;
  startStage?: string;
  gitSha?: string;
  /** The repo the factory came from, unless it's the server's own. */
  factorySource?: FactorySource;
  /** Optional repository context hydrated across every Blueprint stage run. */
  repo?: RunRepoSpec;
  /** What this task may use, where that differs from the server's limits. */
  budget?: TaskBudget;
}

export interface RunTaskOutcome {
  task: TaskRecord;
  openGate?: GateRecord;
  scores: ScoreRecord[];
}

interface StageRunResult {
  runId: string;
  succeeded: boolean;
  summary: string;
  sessionId?: string;
  checkpointKey?: string;
}

interface StageTransition extends TransitionDecision {
  fromStage: string;
}

/**
 * Where a task goes after a stage: on to `scopeStack`, or nowhere until `gate` is answered. A new
 * gate isn't saved yet.
 */
type LeaveResult =
  | { gate: GateRecord; isNew: boolean }
  | { scopeStack: ScopeFrame[]; feedback?: string };

/** A task this server holds the lease on. */
interface LeasedTask {
  factory: CompiledFactory;
  task: TaskRecord;
  /** Renews the lease. Throws `TaskReleasedError` if this server may not work on the task any more. */
  holdLease: () => Promise<void>;
  /** Like `holdLease`, but fine while this server stops, for what has to be finished first. */
  holdLeaseToFinish: () => Promise<void>;
  /** Saves the next step in one transaction, or throws `TaskReleasedError`. */
  commit: (step: Pick<TaskStep, "task" | "run" | "gate">) => Promise<void>;
}

/**
 * Thrown to leave a task alone once it has ended, this server has stopped, or another one has taken
 * it over.
 */
class TaskReleasedError extends Error {}

/** A task can't be stopped or retried the way it is now. The message is for the person who asked. */
export class TaskConflictError extends Error {
  constructor(
    message: string,
    readonly code: "TASK_CONFLICT" | typeof TASK_LIMIT_REACHED = "TASK_CONFLICT",
  ) {
    super(message);
  }
}

interface RetryPlan {
  scopeStack: ScopeFrame[];
  resume?: TaskRetry["resume"];
  /** Whether a stage has to start for sure, which a task at its limit isn't allowed. */
  startsStage: boolean;
}

/** The place of a task whose factory has no Blueprint. */
function createForemanFrame(factory: CompiledFactory): ScopeFrame {
  return {
    scopePath: [],
    currentStage: "__foreman__",
    scopeWorker: factory.foreman,
    previousRunId: null,
  };
}

/** Only the server's owner can raise the limits of a repo's own factory. */
function adviseOnLimit(task: TaskRecord, action: string): string {
  return task.factorySource ? "" : ` To go on, ${action} with a higher limit.`;
}

function toStageRunResult(run: RunRecord): StageRunResult {
  return {
    runId: run.id,
    succeeded: run.status === "succeeded" || run.status === "paused_on_gate",
    summary: typeof run.outputs?.summary === "string" ? run.outputs.summary : "",
    sessionId: run.harnessSessionId,
    checkpointKey: run.workspaceSnapshotKey,
  };
}

function isStageRun(run: RunRecord, frame: ScopeFrame): boolean {
  return (
    run.stageName === frame.currentStage && run.scopePath.join("/") === frame.scopePath.join("/")
  );
}

function describeClosedGate(gate: GateRecord): Error {
  return new TaskConflictError(
    gate.status === "expired"
      ? `Gate '${gate.id}' can't be answered, because its task was stopped. Retry the task to open it again.`
      : `Gate '${gate.id}' is already '${gate.status}'.`,
  );
}

function describeGateFeedback(gate: GateRecord): string {
  const note = gate.responseNote ? `: ${gate.responseNote}` : "";
  return `Human gate '${gate.gateName}' returned '${gate.responseAnswer}'${note}. Revise accordingly.`;
}

function createGate(
  task: TaskRecord,
  stage: ResolvedBlueprintStage,
  spec: BlueprintGate,
  { runId, checkpointKey }: StageRunResult,
): GateRecord {
  return {
    id: `gate-${randomUUID().slice(0, 8)}`,
    taskId: task.id,
    runId,
    stageName: stage.name,
    gateName: spec.name,
    prompt: spec.prompt,
    expectedOutputs: spec.outputs,
    status: "open",
    ...(checkpointKey ? { checkpointKey } : {}),
    createdAt: new Date().toISOString(),
  };
}

function resolveStageAtScope(
  blueprint: ResolvedBlueprint,
  scopePath: string[],
  stageName: string,
): ResolvedBlueprintStage | null {
  let stagesMap: Record<string, ResolvedBlueprintStage> = blueprint.stages;
  for (const segment of scopePath) {
    const scopeStage = stagesMap[segment];
    if (!scopeStage || scopeStage.kind !== "scope") return null;
    stagesMap = scopeStage.stages;
  }
  return stagesMap[stageName] ?? null;
}

function extractTaskRepoSpec(task: TaskRecord): RunRepoSpec | undefined {
  const raw = task.triggerPayload?._repo;
  if (!raw || typeof raw !== "object") return undefined;
  return raw as RunRepoSpec;
}

export class BlueprintOrchestrator {
  private readonly stateStore: StateStore;
  private readonly runEngine: CloudAgentRunEngine;
  private readonly evaluator: BlueprintEvaluator;
  private readonly scorerEngine: ScorerEngine;
  private readonly notifiers: GateNotifier[];
  private readonly onEvent?: OrchestratorOptions["onEvent"];
  private readonly maxSteps: number;
  readonly leaseTtlMs: number;
  private readonly maxStageRestarts: number;
  private readonly leases = new Set<{ taskId: string; owner: string }>();
  private readonly pushes = new Set<Promise<void>>();
  private stopped = false;

  constructor(options: OrchestratorOptions) {
    this.stateStore = options.stateStore;
    this.evaluator = options.evaluator ?? new DeterministicBlueprintEvaluator();
    this.scorerEngine = options.scorerEngine ?? new ScorerEngine({ stateStore: options.stateStore });
    this.notifiers = options.notifiers ?? [];
    this.onEvent = options.onEvent;
    this.maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
    this.leaseTtlMs = options.leaseTtlMs ?? 60_000;
    this.maxStageRestarts = options.maxStageRestarts ?? 1;
    this.runEngine =
      options.runEngine ??
      new CloudAgentRunEngine({
        stateStore: options.stateStore,
        artifactStore: options.artifactStore,
        sandboxProvider: options.sandboxProvider,
        secretProvider: options.secretProvider,
        harnesses: options.harnesses,
        codeForges: options.codeForges,
        forceHarnessType: options.forceHarnessType,
        onRunEvent: (runId, event, meta) => {
          if (meta.taskId) {
            this.onEvent?.(meta.taskId, event, {
              runId,
              ...(meta.stageName ? { stageName: meta.stageName } : {}),
            });
          }
        },
      });
  }

  async startTask(factory: CompiledFactory, req: StartTaskRequest): Promise<TaskRecord> {
    const now = new Date().toISOString();
    const snapshotId = `snap-${randomUUID().slice(0, 8)}`;
    await this.stateStore.saveSnapshot({
      id: snapshotId,
      factoryName: factory.name,
      ...(req.gitSha ? { gitSha: req.gitSha } : {}),
      compiledIr: factory,
      createdAt: now,
    });

    const scopeStack: ScopeFrame[] = [];
    if (factory.blueprint) {
      const { blueprint } = factory;
      let path: string[];
      if (req.startStage) {
        const entry = blueprint.stageIndex[req.startStage];
        if (!entry) {
          throw new Error(`Unknown startStage '${req.startStage}' in factory '${factory.name}'.`);
        }
        path = [...entry.scopePath, req.startStage];
      } else {
        const entryStage = await this.chooseStart("start", blueprint.start, req.prompt, "");
        if (!entryStage) {
          throw new Error(`Blueprint in factory '${factory.name}' has no start.to edge.`);
        }
        path = [entryStage];
      }
      // A start inside groups still has to leave them, through their approvals and conditions.
      path.forEach((currentStage, depth) => {
        const scopePath = path.slice(0, depth);
        scopeStack.push({
          scopePath,
          currentStage,
          scopeWorker:
            depth === 0 ? blueprint.worker : blueprint.stageIndex[scopePath.at(-1)!]!.worker,
          previousRunId: null,
        });
      });
    } else {
      scopeStack.push(createForemanFrame(factory));
    }

    const taskId = `task-${randomUUID().slice(0, 8)}`;
    const triggerPayload =
      req.repo || req.triggerPayload
        ? {
            ...(req.triggerPayload ?? {}),
            ...(req.repo
              ? {
                  _repo: {
                    ...req.repo,
                    workingBranch: req.repo.workingBranch ?? `specfoundry/${taskId}`,
                  },
                }
              : {}),
          }
        : undefined;

    const task: Omit<TaskRecord, "version"> = {
      id: taskId,
      snapshotId,
      ...(req.factorySource ? { factorySource: req.factorySource } : {}),
      triggerSource: req.triggerSource ?? "cli",
      ...(triggerPayload ? { triggerPayload } : {}),
      prompt: req.prompt,
      status: "queued",
      scopeStack,
      ...(req.budget ? { budget: req.budget } : {}),
      createdAt: now,
      updatedAt: now,
    };

    await this.stateStore.createTask(task);
    return { ...task, version: 0 };
  }

  async respondToGate(
    gateId: string,
    response: { answer: string; note?: string; answeredBy?: string },
  ): Promise<GateRecord> {
    const gate = await this.stateStore.getGate(gateId);
    if (!gate) throw new Error(`Gate '${gateId}' not found.`);
    if (gate.status !== "open") throw describeClosedGate(gate);

    const task = await this.stateStore.getTask(gate.taskId);
    if (!task) throw new Error(`Task '${gate.taskId}' for gate '${gateId}' not found.`);
    const snapshot = await this.stateStore.getSnapshot(task.snapshotId);

    const answeredAt = new Date().toISOString();
    const isAnswered = await this.stateStore.answerGate(gateId, {
      responseAnswer: response.answer,
      responseNote: response.note,
      answeredBy: response.answeredBy,
      answeredAt,
    });
    if (!isAnswered) throw describeClosedGate((await this.stateStore.getGate(gateId))!);

    await this.emitEvent(
      gate.taskId,
      {
        kind: "gate_answered",
        gateId: gate.id,
        gateName: gate.gateName,
        answer: response.answer,
        ...(response.note ? { note: response.note } : {}),
        ...(response.answeredBy ? { answeredBy: response.answeredBy } : {}),
      },
      { runId: gate.runId, stageName: gate.stageName },
    );

    const updatedGate = (await this.stateStore.getGate(gateId))!;
    for (const notifier of this.notifiers) {
      if (notifier.notifyGateResolved) {
        await notifier.notifyGateResolved(updatedGate, {
          id: task.id,
          factoryName: snapshot?.factoryName ?? "unknown",
          prompt: task.prompt,
          status: "running",
        });
      }
    }

    return updatedGate;
  }

  /**
   * Stops a task, with all its runs and their child runs. Throws `TaskConflictError` if it has
   * finished or its pull request is being opened.
   */
  async stopTask(taskId: string): Promise<TaskRecord> {
    const runs = await this.stateStore.stopTask(taskId, new Date().toISOString());
    const task = await this.stateStore.getTask(taskId);
    if (!task) throw new Error(`Task '${taskId}' not found.`);
    if (!runs) {
      if (task.status === "cancelled") return task;
      throw new TaskConflictError(
        task.status === "completed" || task.status === "failed"
          ? `Task '${taskId}' has already ended with status '${task.status}'.`
          : `The pull request of task '${taskId}' is being opened, so it can't be stopped any more.`,
      );
    }
    for (const run of runs) await this.runEngine.haltRun(run);
    // An agent may have started a child run while the stop was being saved.
    for (const run of await this.stateStore.listRunTree(taskId)) {
      if (run.status === "queued" || run.status === "running") await this.runEngine.cancelRun(run.id);
    }
    return task;
  }

  /**
   * Puts a failed or stopped task back to work where it ended. Stages that finished don't run again.
   * Call `runUntilBlocked` next. Throws `TaskConflictError` if it can't be retried.
   */
  async retryTask(taskId: string, options: { budget?: TaskBudget } = {}): Promise<TaskRecord> {
    const task = await this.stateStore.getTask(taskId);
    if (!task) throw new Error(`Task '${taskId}' not found.`);
    if (task.status !== "failed" && task.status !== "cancelled") {
      throw new TaskConflictError(
        `Task '${taskId}' has status '${task.status}'. Only a failed or stopped task can be retried.`,
      );
    }
    const snapshot = await this.stateStore.getSnapshot(task.snapshotId);
    if (!snapshot) throw new Error(`Snapshot '${task.snapshotId}' not found.`);
    const runs = await this.stateStore.listRunsForTask(taskId);
    if (runs.some((run) => ["queued", "running", "cancelling"].includes(run.status))) {
      throw new TaskConflictError(
        `A run of task '${taskId}' is still working or stopping. Try again once it has ended.`,
      );
    }

    const { startsStage, ...plan } = await this.planRetry(snapshot.compiledIr, task, runs);
    const budget = options.budget ? { ...task.budget, ...options.budget } : task.budget;
    const reachedLimit = startsStage && (await this.findReachedLimit({ ...task, budget }));
    if (reachedLimit) {
      throw new TaskConflictError(`${reachedLimit}${adviseOnLimit(task, "retry it")}`, TASK_LIMIT_REACHED);
    }
    const retry = { taskId, version: task.version, budget, retriedAt: new Date().toISOString(), ...plan };
    if (!(await this.stateStore.retryTask(retry))) {
      throw new TaskConflictError(`Task '${taskId}' changed in the meantime. Look at it again first.`);
    }
    const lastRun = runs.at(-1);
    if (lastRun) {
      // Nobody would collect their work any more.
      await this.runEngine.stopChildRuns(lastRun.id);
      this.runEngine.announceRun((await this.stateStore.getRun(lastRun.id))!);
    }
    return (await this.stateStore.getTask(taskId))!;
  }

  /** What a task has used so far, with all its child runs, and the limit that applies to it. */
  async getTaskUsage(
    task: TaskRecord,
  ): Promise<{ usage: TaskUsage; limit: TaskBudget; reachedLimit?: string }> {
    const { usage, limit } = await this.runEngine.getTaskUsage(task);
    const reachedLimit =
      describeReachedLimit(usage, limit) ?? (await this.runEngine.findReachedDayLimit(task.factorySource));
    return { usage, limit, ...(reachedLimit ? { reachedLimit } : {}) };
  }

  private async findReachedLimit(task: TaskRecord): Promise<string | undefined> {
    return (await this.getTaskUsage(task)).reachedLimit;
  }

  /** Works out where a task goes on after it failed or was stopped. */
  private async planRetry(
    factory: CompiledFactory,
    task: TaskRecord,
    runs: RunRecord[],
  ): Promise<RetryPlan> {
    const lastRun = runs.at(-1);
    const pushAgain = (run: RunRecord, requeue: boolean) => ({
      kind: "push" as const,
      runId: run.id,
      requeue,
      gitOutcome: { filesChanged: 0, insertions: 0, deletions: 0, ...run.gitOutcome, pushStarted: false },
    });

    if (!factory.blueprint) {
      const frame = createForemanFrame(factory);
      if (!lastRun) return { scopeStack: [frame], startsStage: true };
      if (lastRun.status === "succeeded") return { scopeStack: [frame], startsStage: false };
      const messages = await this.stateStore.listRunMessages(lastRun.id);
      const isOnlyPushLeft =
        lastRun.repoSpec?.autoCreatePr &&
        !lastRun.gitOutcome?.pushed &&
        messages.at(-1)?.status === "completed";
      return isOnlyPushLeft
        ? { scopeStack: [frame], resume: pushAgain(lastRun, true), startsStage: false }
        : { scopeStack: [{ ...frame, retriedRunId: lastRun.id }], startsStage: true };
    }

    const scopeStack = structuredClone(task.scopeStack);
    const frame = scopeStack.at(-1);
    if (!frame) {
      const needsPush = lastRun && !lastRun.gitOutcome?.pushed;
      return { scopeStack, ...(needsPush ? { resume: pushAgain(lastRun, false) } : {}), startsStage: false };
    }
    if (frame.previousRunId === undefined) {
      frame.previousRunId = (await this.findRunBefore(runs, frame))?.id ?? null;
    }
    if (!lastRun || !(await this.belongsToCurrentStage(lastRun, frame))) {
      return { scopeStack, startsStage: true };
    }
    if (lastRun.status !== "succeeded") {
      frame.retriedRunId = lastRun.id;
      return { scopeStack, startsStage: true };
    }
    const gates = await this.stateStore.listGatesForTask(task.id);
    const gate = gates.filter((g) => g.runId === lastRun.id).at(-1);
    return {
      scopeStack,
      ...(gate?.status === "expired"
        ? { resume: { kind: "gate" as const, gateId: gate.id, runId: lastRun.id } }
        : {}),
      startsStage: false,
    };
  }

  /**
   * Runs the task until it ends or waits for an approval. If someone else is working on the task,
   * this returns its current state instead.
   */
  async runUntilBlocked(taskId: string): Promise<RunTaskOutcome> {
    const owner = `orchestrator-${randomUUID().slice(0, 8)}`;
    if (!(await this.stateStore.getTask(taskId))) throw new Error(`Task '${taskId}' not found.`);
    if (this.stopped || !(await this.stateStore.leaseTask(taskId, owner, this.leaseTtlMs))) {
      return this.getOutcome(taskId);
    }
    return this.runLeasedTask(taskId, owner);
  }

  /** Takes over one task that a stopped server left behind. Returns null if there is none. */
  async recoverNextTask(): Promise<{ taskId: string; outcome: Promise<RunTaskOutcome> } | null> {
    if (this.stopped) return null;
    const owner = `orchestrator-${randomUUID().slice(0, 8)}`;
    const task = await this.stateStore.claimNextRunnableTask(owner, this.leaseTtlMs);
    if (!task) return null;
    return { taskId: task.id, outcome: this.runLeasedTask(task.id, owner) };
  }

  /**
   * Removes push sandboxes of tasks and runs that have failed already. Usually they're gone by then,
   * but Docker may not have answered when they failed.
   */
  async removeLeftoverPushSandboxes(): Promise<void> {
    const status: RunRecord["status"][] = ["succeeded", "failed", "cancelled"];
    for (const run of await this.stateStore.listRuns({ status, limit: 500 })) {
      if (!run.gitOutcome?.pushStarted || run.gitOutcome.pushed) continue;
      // Another server may be pushing right now, if the task is still going.
      const task = run.taskId ? await this.stateStore.getTask(run.taskId) : undefined;
      if (!task || task.status === "failed" || task.status === "cancelled") await this.runEngine.releaseLeftoverSandbox(run.id);
    }
  }

  /**
   * Stops moving tasks on, and gives up the leases of tasks and runs, so that the next server can
   * carry on at once.
   * Runs that are still going are left as they are: ending them would look like the agent failed.
   * A pull request that is being opened is finished first, because the next server can't tell
   * whether it was.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    await Promise.all([...this.pushes, this.runEngine.finishPushes()]);
    await Promise.allSettled([
      ...[...this.leases].map(({ taskId, owner }) => this.stateStore.renewTaskLease(taskId, owner, 0)),
      this.runEngine.releaseRuns(),
    ]);
  }

  private async getOutcome(taskId: string): Promise<RunTaskOutcome> {
    const task = (await this.stateStore.getTask(taskId))!;
    const openGate = (await this.stateStore.listGatesForTask(taskId)).find((g) => g.status === "open");
    const scores = await this.stateStore.listScoresForTask(taskId);
    return { task, ...(openGate ? { openGate } : {}), scores };
  }

  private async runLeasedTask(taskId: string, owner: string): Promise<RunTaskOutcome> {
    const lease = { taskId, owner };
    const holdLeaseToFinish = async () => {
      if (!(await this.stateStore.renewTaskLease(taskId, owner, this.leaseTtlMs))) {
        throw new TaskReleasedError();
      }
    };
    const holdLease = async () => {
      if (this.stopped) throw new TaskReleasedError();
      await holdLeaseToFinish();
    };
    this.leases.add(lease);
    // A failed renewal needs nothing here, because the lease is checked before each step.
    const heartbeat = setInterval(() => void holdLease().catch(() => {}), this.leaseTtlMs / 3);
    try {
      return await this.advanceTask(taskId, owner, { holdLease, holdLeaseToFinish });
    } catch (err) {
      if (err instanceof TaskReleasedError) return this.getOutcome(taskId);
      const reason = err instanceof Error ? err.message : String(err);
      if (!(await this.failTask(taskId, owner, `This task couldn't carry on: ${reason}`))) throw err;
      return this.getOutcome(taskId);
    } finally {
      clearInterval(heartbeat);
      this.leases.delete(lease);
    }
  }

  /** Fails a task for a reason that none of its runs has. Returns false if it wasn't running. */
  private async failTask(taskId: string, leaseOwner: string, reason: string): Promise<boolean> {
    const task = await this.stateStore.getTask(taskId);
    if (task?.status !== "running") return false;
    const message = new SecretRedactor().redactString(reason);
    const lastRun = (await this.stateStore.listRunsForTask(taskId)).at(-1);
    // Once the task has ended, a queued run of it would count as a reply and start after all.
    if (lastRun?.status === "queued") await this.runEngine.cancelRun(lastRun.id);
    const { version } = task;
    const patch = { status: "failed", errorMessage: message } as const;
    // Someone else has it by now, or stopped it.
    if (!(await this.stateStore.commitTaskStep({ taskId, leaseOwner, version, task: patch }))) return true;
    await this.emitEvent(
      taskId,
      { kind: "error", code: "TASK_FAILED", message, fatal: true },
      lastRun ? { runId: lastRun.id, stageName: lastRun.stageName } : {},
    );
    return true;
  }

  /** Whether the task's latest run is for its current visit to the stage, not an earlier one. */
  private async belongsToCurrentStage(run: RunRecord, frame: ScopeFrame): Promise<boolean> {
    if (frame.previousRunId !== undefined) {
      return run.id !== frame.previousRunId && run.id !== frame.retriedRunId;
    }
    return isStageRun(run, frame) && (await this.listTransitions(run.id)).length === 0;
  }

  /** The last run before the current visit to a stage, for a task from before `previousRunId`. */
  private async findRunBefore(runs: RunRecord[], frame: ScopeFrame): Promise<RunRecord | undefined> {
    for (const run of [...runs].reverse()) {
      if (!(await this.belongsToCurrentStage(run, frame))) return run;
    }
    return undefined;
  }

  /** The decisions already made after a run, which must not be made again with another result. */
  private async listTransitions(runId: string): Promise<StageTransition[]> {
    return (await this.stateStore.listEvents({ runId })).flatMap(({ event }) =>
      event.kind === "stage_transition" && event.fromStage !== null
        ? [{ fromStage: event.fromStage, nextStage: event.toStage, reason: event.reason ?? "" }]
        : [],
    );
  }

  /**
   * Gets the result of the task's latest run, which another call to `runUntilBlocked` started. If a
   * stopped server cut the run short, this ends it, or runs its stage again.
   */
  private async settleEarlierRun(
    leased: LeasedTask,
    taskRuns: RunRecord[],
  ): Promise<StageRunResult> {
    const { factory } = leased;
    const run = taskRuns.at(-1)!;
    if (run.status === "paused_on_gate") return toStageRunResult(run);
    // The server stopped while the stage waited for its turn, so nothing was interrupted.
    if (run.status === "queued") return this.executeStage(leased, run);
    const messages = await this.stateStore.listRunMessages(run.id);
    const plan = planInterruptedRun({
      run,
      messages,
      taskRuns,
      childRuns: await this.stateStore.listRuns({ parentRunId: run.id }),
      maxRestarts: this.maxStageRestarts,
    });
    if (!plan) return toStageRunResult(run);

    if (plan.action === "end") {
      const snapshotKey = messages.at(-1)?.snapshotKey;
      if (snapshotKey && snapshotKey !== run.workspaceSnapshotKey) {
        await this.runEngine.saveTurnResult(run.id, snapshotKey);
      }
      return toStageRunResult(await this.runEngine.endInterruptedRun(run.id, plan.status, plan.error));
    }

    await this.runEngine.endInterruptedRun(run.id, "failed", {
      code: SERVER_STOPPED,
      message: plan.reason,
    });
    return this.startStage(leased, {
      worker: factory.workers[run.workerName]!,
      scopePath: run.scopePath,
      stageName: run.stageName,
      prompt: plan.prompt,
      resumeSessionId: run.harnessSessionId,
      restoreCheckpointKey: run.workspaceSnapshotKey,
      // Earlier versions let the last stage of a group open the pull request itself.
      repo:
        factory.blueprint && run.repoSpec ? { ...run.repoSpec, autoCreatePr: false } : run.repoSpec,
    });
  }

  private async advanceTask(
    taskId: string,
    leaseOwner: string,
    { holdLease, holdLeaseToFinish }: Pick<LeasedTask, "holdLease" | "holdLeaseToFinish">,
  ): Promise<RunTaskOutcome> {
    const task = (await this.stateStore.getTask(taskId))!;

    const snapshot = await this.stateStore.getSnapshot(task.snapshotId);
    if (!snapshot) throw new Error(`Snapshot '${task.snapshotId}' not found.`);
    const factory = snapshot.compiledIr;

    let { version } = task;
    const commit: LeasedTask["commit"] = async (step) => {
      await holdLease();
      if (!(await this.stateStore.commitTaskStep({ taskId, leaseOwner, version, ...step }))) {
        throw new TaskReleasedError();
      }
      version += 1;
    };
    const leased: LeasedTask = { factory, task, holdLease, holdLeaseToFinish, commit };

    // Non-blueprint mode: run foreman directly
    if (!factory.blueprint) {
      const foreman = factory.workers[factory.foreman]!;
      const earlierRuns = await this.stateStore.listRunsForTask(taskId);
      const retriedRunId = task.scopeStack.at(-1)?.retriedRunId;
      const runResult =
        earlierRuns.length > 0 && earlierRuns.at(-1)!.id !== retriedRunId
          ? await this.settleEarlierRun(leased, earlierRuns)
          : await this.startStage(leased, {
              worker: foreman,
              scopePath: [],
              stageName: undefined,
              prompt: await this.addRetryNote(task.prompt, retriedRunId),
              repo: extractTaskRepoSpec(task),
            });

      const finalStatus = runResult.succeeded ? "completed" : "failed";
      await commit({ task: { status: finalStatus, scopeStack: [] } });
      const finalTask = (await this.stateStore.getTask(taskId))!;
      const scores =
        finalStatus === "completed"
          ? await this.scorerEngine.scoreCompletedTask(factory, taskId)
          : [];
      return { task: finalTask, scores };
    }

    const blueprint = factory.blueprint;
    let scopeStack: ScopeFrame[] = structuredClone(task.scopeStack);
    let lastStageOutputs = "";
    let pendingGateFeedback: string | undefined;

    // The latest run may be waiting for its gate or transition, or have been cut short by a restart
    const allGates = await this.stateStore.listGatesForTask(taskId);
    const allRuns = await this.stateStore.listRunsForTask(taskId);
    const current = scopeStack.at(-1);
    // A retried stage starts again from what the stage before it left, not from the failed attempt.
    const isRetry = current?.retriedRunId !== undefined && current.retriedRunId === allRuns.at(-1)?.id;
    const lastRun = isRetry ? allRuns.find((r) => r.id === current.previousRunId) : allRuns.at(-1);
    let latestWorkspaceSnapshotKey = lastRun?.workspaceSnapshotKey;
    if (lastRun?.outputs && typeof lastRun.outputs.summary === "string") {
      lastStageOutputs = lastRun.outputs.summary;
    }

    let latestRunId = lastRun?.id ?? null;
    let earlierResult: StageRunResult | undefined;
    if (current && lastRun) {
      if (await this.belongsToCurrentStage(lastRun, current)) {
        if (current.previousRunId === undefined) {
          // Without this, the decision to leave the stage would look like the visit is over.
          current.previousRunId = null;
          await commit({ task: { scopeStack } });
        }
        earlierResult = await this.settleEarlierRun(leased, allRuns);
        latestRunId = earlierResult.runId;
      } else {
        // Earlier versions saved the next stage before its run, which then never started. What a
        // person asked for hasn't been passed on yet.
        pendingGateFeedback = this.findFeedback(
          blueprint,
          allGates.filter((g) => g.runId === lastRun.id),
          await this.listTransitions(lastRun.id),
        );
      }
    }

    // Stages from before a restart still count towards the limit. Second attempts don't, and a retry
    // starts counting again.
    const answeredRunIds = new Set(allGates.filter((g) => g.status === "answered").map((g) => g.runId));
    let steps = 0;
    for (const run of allRuns.filter((r) => !task.retriedAt || r.createdAt! > task.retriedAt)) {
      if (run.errorCode !== SERVER_STOPPED || run === lastRun) steps += 1;
      if (answeredRunIds.has(run.id)) steps = 0;
    }
    while (scopeStack.length > 0) {
      const top = scopeStack[scopeStack.length - 1]!;
      const stage = resolveStageAtScope(blueprint, top.scopePath, top.currentStage);
      if (!stage) {
        throw new Error(
          `Blueprint stage '${top.currentStage}' not found at scope '${top.scopePath.join("/")}'.`,
        );
      }

      // Nested scope: push child frame and continue
      if (stage.kind === "scope") {
        const entry = await this.chooseStart(
          `${stage.name}/start`,
          stage.start,
          task.prompt,
          [lastStageOutputs, pendingGateFeedback].filter(Boolean).join("\n\n"),
        );
        if (!entry) {
          throw new Error(`Nested scope '${stage.name}' has no start.to edge.`);
        }
        scopeStack.push({
          scopePath: [...top.scopePath, stage.name],
          currentStage: entry,
          scopeWorker: stage.worker,
          previousRunId: latestRunId,
        });
        continue;
      }

      if (!earlierResult && ++steps > this.maxSteps) {
        await commit({
          task: {
            status: "failed",
            scopeStack,
            errorMessage: `Stopped before '${stage.displayName ?? stage.name}' after ${this.maxSteps} stages without an approval. If the Blueprint isn't stuck in a loop, raise blueprint.maxSteps in runtime.yaml.`,
          },
        });
        return { task: (await this.stateStore.getTask(taskId))!, scores: [] };
      }

      // Leaf stage execution
      const worker = factory.workers[stage.worker];
      if (!worker) {
        throw new Error(`Stage '${stage.name}' references unknown worker '${stage.worker}'.`);
      }

      const sameWorkerAsFrame = top.scopeWorker === worker.name || top.activeSessionId !== undefined;
      const resumeSessionId = sameWorkerAsFrame ? top.activeSessionId : undefined;
      const taskRepo = extractTaskRepoSpec(task);
      // Carry git workspace snapshots across all stages of a repo-backed task;
      // otherwise restore session checkpoint only on same-worker continuation
      const restoreCheckpointKey = taskRepo
        ? (latestWorkspaceSnapshotKey ?? top.activeCheckpointKey)
        : sameWorkerAsFrame
          ? top.activeCheckpointKey
          : undefined;

      // The task opens one itself, once every stage has finished.
      const stageRepo = taskRepo && { ...taskRepo, autoCreatePr: false };

      const stagePrompt = [
        `Task: ${task.prompt}`,
        `Blueprint Stage: ${stage.name}`,
        ...(stage.inputs && lastStageOutputs ? [`Prior Context (${stage.inputs}):\n${lastStageOutputs}`] : []),
        ...(pendingGateFeedback ? [`Gate Feedback:\n${pendingGateFeedback}`] : []),
        `Instructions:\n${stage.prompt}`,
        ...(stage.outputs ? [`Expected Outputs: ${stage.outputs}`] : []),
      ].join("\n\n");
      pendingGateFeedback = undefined;

      const isEarlierRun = earlierResult !== undefined;
      const runResult =
        earlierResult ??
        (await this.startStage(leased, {
          scopeStack,
          worker,
          scopePath: top.scopePath,
          stageName: stage.name,
          prompt: await this.addRetryNote(stagePrompt, top.retriedRunId),
          resumeSessionId,
          restoreCheckpointKey,
          repo: stageRepo,
        }));
      earlierResult = undefined;
      latestRunId = runResult.runId;

      lastStageOutputs = runResult.summary;
      if (runResult.checkpointKey) {
        latestWorkspaceSnapshotKey = runResult.checkpointKey;
      }

      if (!runResult.succeeded) {
        await commit({ task: { status: "failed", scopeStack } });
        const failedTask = (await this.stateStore.getTask(taskId))!;
        return { task: failedTask, scores: [] };
      }

      // Update frame with latest session & checkpoint so same-worker next stages can --resume
      top.activeSessionId = runResult.sessionId ?? top.activeSessionId;
      top.activeCheckpointKey = runResult.checkpointKey ?? top.activeCheckpointKey;

      const left = await this.leaveStage({
        blueprint,
        task,
        runResult,
        scopeStack,
        gates: isEarlierRun ? allGates.filter((g) => g.runId === runResult.runId) : [],
        transitions: isEarlierRun ? await this.listTransitions(runResult.runId) : [],
        holdLease,
      });
      if ("gate" in left) return this.waitForGate(leased, scopeStack, left);
      // Saved together with the next run. Until then, a restart comes to the same decision.
      scopeStack = left.scopeStack;
      pendingGateFeedback = left.feedback;
    }

    if (latestRunId) {
      if (task.scopeStack.length > 0) await commit({ task: { scopeStack } });
      const problem = await this.openPullRequest(leased, latestRunId);
      if (problem) {
        await commit({ task: { status: "failed", errorMessage: problem } });
        return { task: (await this.stateStore.getTask(taskId))!, scores: [] };
      }
    }

    await commit({ task: { status: "completed", scopeStack: [] } });
    const completedTask = (await this.stateStore.getTask(taskId))!;
    const scores = await this.scorerEngine.scoreCompletedTask(factory, taskId);
    return { task: completedTask, scores };
  }

  /**
   * Opens the task's pull request after its last stage, if it should have one. Returns why the task
   * fails when that didn't work, or when a stopped server may have done it already.
   */
  private async openPullRequest(
    { factory, task, holdLease, holdLeaseToFinish }: LeasedTask,
    runId: string,
  ): Promise<string | undefined> {
    const repo = extractTaskRepoSpec(task);
    const run = (await this.stateStore.getRun(runId))!;
    if (!repo?.autoCreatePr || run.gitOutcome?.pushed) return undefined;

    const fail = async (problem: string) => {
      await holdLease();
      // A reply to the run then pushes its work and opens the pull request too.
      await this.stateStore.updateRun(runId, { repoSpec: repo });
      const message = `${problem} To try again, retry the task in the app or run \`specfoundry task retry ${task.id} --server <url> --token <key>\`. That only opens the pull request, and no stage runs again. With sign-in on, the key has to be one of the server's API keys. Without it, leave out --token.`;
      const event = { kind: "error", code: "PULL_REQUEST_NOT_OPENED", message, fatal: true } as const;
      await this.emitEvent(task.id, event, { runId, stageName: run.stageName });
      return message;
    };
    const branch = repo.workingBranch;
    if (run.gitOutcome?.pushStarted) {
      await holdLease();
      await this.runEngine.releaseLeftoverSandbox(runId);
      return fail(
        `The server stopped while it was pushing '${branch}' or opening its pull request, so there may already be one. Every stage had finished and the work is saved. Look for one from that branch first.`,
      );
    }

    const push = Promise.withResolvers<void>();
    try {
      await this.runEngine.openPullRequest(runId, {
        factory,
        repo,
        taskId: task.id,
        onBeforePush: async () => {
          await holdLease();
          this.pushes.add(push.promise);
        },
        onPushStarted: holdLeaseToFinish,
      });
      return undefined;
    } catch (err) {
      if (err instanceof TaskReleasedError) throw err;
      const reason = new SecretRedactor().redactString(err instanceof Error ? err.message : String(err));
      return fail(
        `Every stage finished and the work is saved, but '${branch}' couldn't be pushed or its pull request couldn't be opened. ${reason}`,
      );
    } finally {
      push.resolve();
      this.pushes.delete(push.promise);
    }
  }

  private async chooseStart(
    name: string,
    edges: BlueprintEdge[],
    taskPrompt: string,
    stageOutputsSummary: string,
  ): Promise<string | undefined> {
    if (edges.length < 2) return edges[0]?.stage;
    const { nextStage } = await this.evaluator.evaluateTransition({
      taskPrompt,
      stage: { name },
      edges,
      stageOutputsSummary,
      gateAnswers: {},
    });
    return nextStage;
  }

  /**
   * Works out where the task goes after a run: through the approvals and conditions of its stage,
   * then of each group that this finishes. Approvals are asked one at a time, in the order the
   * Blueprint lists them. What was already asked, answered and decided after this run is kept, so
   * this can be called again after an answer or a restart.
   */
  private async leaveStage(params: {
    blueprint: ResolvedBlueprint;
    task: TaskRecord;
    runResult: StageRunResult;
    scopeStack: ScopeFrame[];
    gates: GateRecord[];
    transitions: StageTransition[];
    holdLease: () => Promise<void>;
  }): Promise<LeaveResult> {
    const { blueprint, task, runResult, gates, holdLease } = params;
    const { runId, summary } = runResult;
    const scopeStack = structuredClone(params.scopeStack);
    const transitions = [...params.transitions];
    const leafDepth = scopeStack.length;

    while (scopeStack.length > 0) {
      const frame = scopeStack.at(-1)!;
      const stage = resolveStageAtScope(blueprint, frame.scopePath, frame.currentStage);
      if (!stage) {
        scopeStack.pop();
        continue;
      }

      let transition = transitions.find((t) => t.fromStage === stage.name);
      if (!transition) {
        const asked = gates.filter((g) => g.stageName === stage.name);
        const open = asked.find((g) => g.status === "open");
        if (open) return { gate: open, isNew: false };

        const last = asked.at(-1);
        const isSentBack = last !== undefined && isSendBack(last.responseAnswer ?? "", stage.to);
        if (!isSentBack) {
          const next = await this.findNextGate(task, stage, last, summary);
          await holdLease();
          if (next) return { gate: createGate(task, stage, next, runResult), isNew: true };
        }

        const decision = await this.decideTransition(task, stage, asked, isSentBack, summary);
        await holdLease();
        transition = { ...decision, fromStage: stage.name };
        transitions.push(transition);
        await this.emitEvent(
          task.id,
          {
            kind: "stage_transition",
            fromStage: stage.name,
            toStage: transition.nextStage,
            reason: transition.reason,
          },
          { runId, stageName: stage.name },
        );
      }

      if (transition.nextStage !== "end") {
        const next = resolveStageAtScope(blueprint, frame.scopePath, transition.nextStage);
        // The next stage only carries on the conversation if the same worker had it just before.
        if (scopeStack.length < leafDepth || next?.worker !== stage.worker) {
          frame.activeSessionId = undefined;
          frame.activeCheckpointKey = undefined;
        }
        frame.currentStage = transition.nextStage;
        frame.previousRunId = runId;
        frame.retriedRunId = undefined;
        break;
      }
      scopeStack.pop();
    }

    if (gates.length > 0) {
      await this.stateStore.updateRun(runId, {
        status: "succeeded",
        finishedAt: new Date().toISOString(),
      });
    }
    return { scopeStack, feedback: this.findFeedback(blueprint, gates, transitions) };
  }

  /** The stage's next approval to ask for after `last`, leaving out those whose condition isn't met. */
  private async findNextGate(
    task: TaskRecord,
    stage: ResolvedBlueprintStage,
    last: GateRecord | undefined,
    stageOutputsSummary: string,
  ): Promise<BlueprintGate | null> {
    const gates = stage.gates.slice(stage.gates.findIndex((g) => g.name === last?.gateName) + 1);
    if (gates.length === 0) return null;
    return this.evaluator.evaluateGates({
      taskPrompt: task.prompt,
      stage: { ...stage, gates },
      stageOutputsSummary,
    });
  }

  private async decideTransition(
    task: TaskRecord,
    stage: ResolvedBlueprintStage,
    answered: GateRecord[],
    isSentBack: boolean,
    stageOutputsSummary: string,
  ): Promise<TransitionDecision> {
    let edges = stage.to;
    if (isSentBack) {
      edges = findSendBackEdges(stage, answered.at(-1)!);
      if (edges.length === 1) return describeSendBack(answered.at(-1)!, edges[0]!.stage);
    }
    return this.evaluator.evaluateTransition({
      taskPrompt: task.prompt,
      stage,
      edges,
      stageOutputsSummary,
      gateAnswers: Object.fromEntries(
        answered.map((g) => [g.gateName, { answer: g.responseAnswer ?? "", note: g.responseNote }]),
      ),
    });
  }

  /** What the next agent has to be told when a person sent the work back. */
  private findFeedback(
    blueprint: ResolvedBlueprint,
    gates: GateRecord[],
    transitions: StageTransition[],
  ): string | undefined {
    const gate = gates.filter((g) => g.status === "answered").at(-1);
    const entry = gate && blueprint.stageIndex[gate.stageName];
    const stage = entry && resolveStageAtScope(blueprint, entry.scopePath, gate.stageName);
    if (!stage) return undefined;
    const runsAgain = transitions.some(
      (t) => t.fromStage === stage.name && t.nextStage === stage.name,
    );
    return runsAgain || isSendBack(gate.responseAnswer ?? "", stage.to)
      ? describeGateFeedback(gate)
      : undefined;
  }

  private async waitForGate(
    { factory, task: { id: taskId }, commit }: LeasedTask,
    scopeStack: ScopeFrame[],
    { gate, isNew }: { gate: GateRecord; isNew: boolean },
  ): Promise<RunTaskOutcome> {
    // A task from before this field may have decided to leave its stage already, for a group's
    // approval. That must not look like a visit that is over.
    scopeStack.at(-1)!.previousRunId ??= null;
    await commit({ task: { status: "waiting_on_gate", scopeStack }, ...(isNew ? { gate } : {}) });

    await this.emitEvent(
      taskId,
      {
        kind: "gate_opened",
        gateId: gate.id,
        gateName: gate.gateName,
        prompt: gate.prompt,
        expectedOutputs: gate.expectedOutputs,
      },
      { runId: gate.runId, stageName: gate.stageName },
    );

    const pausedTask = (await this.stateStore.getTask(taskId))!;
    for (const notifier of this.notifiers) {
      await notifier.notifyGateOpened(gate, {
        id: pausedTask.id,
        factoryName: factory.name,
        prompt: pausedTask.prompt,
        status: pausedTask.status,
      });
    }
    return { task: pausedTask, openGate: gate, scores: [] };
  }

  /** Tells the agent that this isn't the first attempt, if the first one got as far as starting. */
  private async addRetryNote(prompt: string, retriedRunId: string | undefined): Promise<string> {
    if (!retriedRunId) return prompt;
    const messages = await this.stateStore.listRunMessages(retriedRunId);
    return messages.some((m) => m.startedAt) ? addRetryNote(prompt) : prompt;
  }

  /** Saves the stage's run, along with the task's place in the Blueprint, and then runs it. */
  private async startStage(
    leased: LeasedTask,
    params: {
      scopeStack?: ScopeFrame[];
      worker: ResolvedWorker;
      scopePath: string[];
      stageName?: string;
      prompt: string;
      resumeSessionId?: string;
      restoreCheckpointKey?: string;
      repo?: RunRepoSpec;
    },
  ): Promise<StageRunResult> {
    const { factory, task, commit } = leased;
    const { scopeStack, worker, scopePath, stageName, prompt } = params;
    const reachedLimit = await this.findReachedLimit(task);
    if (reachedLimit) {
      const errorMessage = `${reachedLimit} ${stageName ? `'${stageName}' didn't start` : "The agent didn't start"}, and the work so far is saved.${adviseOnLimit(task, "retry the task")}`;
      await commit({ task: { status: "failed", errorMessage, ...(scopeStack ? { scopeStack } : {}) } });
      throw new TaskReleasedError();
    }
    const { run } = await this.runEngine.enqueueRun(
      {
        prompt,
        title: stageName ? `[${stageName}] ${task.prompt.slice(0, 56)}` : task.prompt.slice(0, 72),
        worker: worker.name,
        taskId: task.id,
        ...(stageName ? { stageName } : {}),
        scopePath,
        triggerSource: task.triggerSource || "blueprint",
        ...(params.resumeSessionId ? { resumeSessionId: params.resumeSessionId } : {}),
        ...(params.restoreCheckpointKey ? { restoreSnapshotKey: params.restoreCheckpointKey } : {}),
        ...(params.repo ? { repo: params.repo } : {}),
        factory,
        ...(task.factorySource ? { factorySource: task.factorySource } : {}),
      },
      {
        deferWake: true,
        save: (record, message) =>
          commit({ task: scopeStack ? { scopeStack } : {}, run: { record, message } }),
      },
    );
    return this.executeStage(leased, run);
  }

  /** Runs a queued stage when it's its turn. */
  private async executeStage(
    { factory, task, holdLease }: LeasedTask,
    run: RunRecord,
  ): Promise<StageRunResult> {
    return toStageRunResult(
      await this.runEngine.executeStage(run.id, `blueprint:${task.id}`, {
        factoryOverride: factory,
        beforeStart: holdLease,
      }),
    );
  }

  private async emitEvent(
    taskId: string,
    event: NormalizedEvent,
    meta: { runId?: string; stageName?: string },
  ): Promise<void> {
    await this.stateStore.appendEvent({
      taskId,
      ...(meta.runId ? { runId: meta.runId } : {}),
      ...(meta.stageName ? { stageName: meta.stageName } : {}),
      event,
      ts: new Date().toISOString(),
    });
    this.onEvent?.(taskId, event, meta);
  }
}
