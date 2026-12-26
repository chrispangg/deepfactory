import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type {
  ArtifactStore,
  CodeForgeAdapter,
  FactorySource,
  FactorySourceFile,
  GateNotifier,
  GateRecord,
  HarnessAdapter,
  NormalizedEvent,
  ParallelBranch,
  RunRecord,
  RunRepoSpec,
  SandboxProvider,
  ScopeFrame,
  MissingScoreRecord,
  ScoreRecord,
  SecretProvider,
  StateStore,
  TaskBudget,
  TaskRecord,
  TaskRetry,
  TaskStep,
} from "@deepagentsdk/factory-protocol";
import type {
  CompiledFactory,
  BlueprintEdge,
  BlueprintGate,
  ResolvedBlueprint,
  ResolvedBlueprintStage,
  ResolvedWorker,
} from "@deepagentsdk/factory-spec";
import { CloudAgentRunEngine, type FinishedWork } from "./cloud-agent-runner.ts";
import { DEFAULT_COORDINATOR_DEBOUNCE_MS } from "./coordinator-loop.ts";
import {
  DeterministicBlueprintEvaluator,
  type BlueprintEvaluator,
  type TransitionDecision,
} from "./evaluator.ts";
import { saveFactoryVersion } from "./factory-version.ts";
import { describeSendBack, findSendBackEdges, isSendBack } from "./gate-answers.ts";
import { addRetryNote, planInterruptedRun, SERVER_STOPPED } from "./interrupted-run.ts";
import { SecretRedactor } from "./auth-guardrails.ts";
import {
  buildConflictPrompt,
  describeMerge,
  describeWork,
  findParallelStages,
  joinNames,
  readMergedRunIds,
  splitIntoBranches,
} from "./parallel-stages.ts";
import {
  syncBlueprintGateAnsweredToProjectTasks,
  syncBlueprintGateOpenedToProjectTasks,
  syncBlueprintTaskFinishedToProjectTasks,
  type ProjectTaskUpdatedCallback,
} from "./project-task-sync.ts";
import type { RepoFactories } from "./repo-factories.ts";
import { assertRepoStart } from "./repo-spec.ts";
import { ScorerEngine } from "./scorer-engine.ts";
import { describeReachedLimit, TASK_LIMIT_REACHED, type TaskUsage } from "./task-limit.ts";
import { normalizeAllowedWritePaths } from "./workspace-library.ts";

const DEFAULT_MAX_STEPS = 100;
/** How often to look for answers while one parallel stage waits for an approval and others work. */
const ANSWER_POLL_MS = 1000;

export interface OrchestratorOptions {
  stateStore: StateStore;
  artifactStore: ArtifactStore;
  sandboxProvider: SandboxProvider;
  secretProvider: SecretProvider;
  repoFactories?: RepoFactories;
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
  /** Debounce delay in ms applied to Blueprint coordinator wake events (default 3_000). */
  coordinatorDebounceMs?: number;
  /**
   * How often a stage starts again after the server stopped while its agent was working. Defaults
   * to 1. With 0, the task fails instead.
   */
  maxStageRestarts?: number;
  onProjectTaskUpdated?: ProjectTaskUpdatedCallback;
}

export interface StartTaskRequest {
  prompt: string;
  /** Optional Foreman workspace ID owning this Blueprint task. */
  workspaceId?: string;
  /** Optional Project Task Board ID linked to this Blueprint task for automatic status/PR syncing. */
  projectTaskId?: string;
  /** Optional explicit normalized Workspace Library paths stage runs are permitted to write. */
  allowedWritePaths?: string[];
  triggerSource?: string;
  triggerPayload?: Record<string, unknown>;
  startStage?: string;
  gitSha?: string;
  /** The repo the factory came from, unless it's the server's own. Its commit takes the place of `gitSha`. */
  factorySource?: FactorySource;
  /** Source files captured for `factory` when starting from a repo factory. */
  factoryFiles?: FactorySourceFile[];
  /** Optional repository context hydrated across every Blueprint stage run. */
  repo?: RunRepoSpec;
  /** What this task may use, where that differs from the server's limits. */
  budget?: TaskBudget;
}

export interface RunTaskOutcome {
  task: TaskRecord;
  /** The approval that has been open the longest. */
  openGate?: GateRecord;
  /** Every open approval, oldest first. Stages that run at the same time can each have one. */
  openGates: GateRecord[];
  scores: ScoreRecord[];
  missingScores: MissingScoreRecord[];
}

interface StageRunResult {
  runId: string;
  succeeded: boolean;
  sessionId?: string;
  checkpointKey?: string;
}

interface StageTransition extends TransitionDecision {
  fromStage: string;
}

/**
 * Where a task goes after a stage: on to `scopeStack`, or nowhere until `gate` is answered. A new
 * gate isn't saved yet. `nextStage` is set once a parallel stage has finished.
 */
type LeaveResult =
  | { gate: GateRecord; isNew: boolean }
  | { scopeStack: ScopeFrame[]; nextStage?: string; feedback?: string };

/**
 * A point the task is at. There's one, and one more for each stage while several run at the same
 * time.
 */
interface Position {
  scopeStack: ScopeFrame[];
  /** The parallel stage this position is in. */
  branch?: ParallelBranch & { startRunId: string | null; startSnapshotKey?: string };
  /** Saves a step along with this position, or throws `TaskReleasedError`. */
  save: (step?: PositionStep) => Promise<void>;
  /** Called once the position's stage is in line for its place on this server. */
  onInLine?: () => void;
}

interface PositionStep {
  task?: Omit<TaskStep["task"], "scopeStack">;
  run?: TaskStep["run"];
  gate?: TaskStep["gate"];
}

/** Why a position doesn't move on. */
type Stop =
  | { reason: "finished"; runId: string | null; nextStage?: string }
  | { reason: "approval" }
  /** Without a problem, its latest run says what went wrong. */
  | { reason: "failed"; problem?: string };

/** A task this server holds the lease on. */
interface LeasedTask {
  factory: CompiledFactory;
  task: TaskRecord;
  /** Renews the lease. Throws `TaskReleasedError` if this server may not work on the task any more. */
  holdLease: () => Promise<void>;
  /** Like `holdLease`, but fine while this server stops, for what has to be finished first. */
  holdLeaseToFinish: () => Promise<void>;
  /**
   * Saves the next step in one transaction, or throws `TaskReleasedError`. `prepare` is called when
   * it's this step's turn, because parallel stages save theirs in the same task.
   */
  commit: (prepare: () => Pick<TaskStep, "task" | "run" | "gate">) => Promise<void>;
  /** Stages since the last approval. */
  steps: number;
}

/** Does one piece of work after another, in the order it's asked to. */
function createQueue(): <T>(work: () => Promise<T>) => Promise<T> {
  let last: Promise<unknown> = Promise.resolve();
  return (work) => {
    const result = last.then(work);
    last = result.catch(() => {});
    return result;
  };
}

/**
 * Thrown to leave a task alone once it has ended, this server has stopped, or another one has taken
 * it over.
 */
class TaskReleasedError extends Error {}

/** The next stage couldn't start. The message says why, and what someone can do about it. */
class StageNotStartedError extends Error {}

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
  reopen?: TaskRetry["reopen"];
  waits?: boolean;
  push?: TaskRetry["push"];
  /** Whether a stage has to start for sure, which a task at its limit isn't allowed. */
  startsStage: boolean;
}

function toError(err: unknown): string {
  return new SecretRedactor().redactString(err instanceof Error ? err.message : String(err));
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

function toTaskStep(
  scopeStack: ScopeFrame[],
  { task, ...rest }: PositionStep = {},
): Pick<TaskStep, "task" | "run" | "gate"> {
  return { task: { ...task, scopeStack: structuredClone(scopeStack) }, ...rest };
}

function toStageRunResult(run: RunRecord): StageRunResult {
  return {
    runId: run.id,
    succeeded: run.status === "succeeded" || run.status === "paused_on_gate",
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

/** The task opens a pull request itself, once every stage has finished. */
function withoutPullRequest(repo: RunRepoSpec | undefined): RunRepoSpec | undefined {
  return repo && { ...repo, autoCreatePr: false };
}

/** The stage after a merge doesn't carry on the conversation about the conflicts. */
function withoutSession(result: StageRunResult): StageRunResult {
  return { ...result, sessionId: undefined };
}

interface StageParams {
  worker: ResolvedWorker;
  scopePath: string[];
  stageName?: string;
  prompt: string;
  resumeSessionId?: string;
  restoreCheckpointKey?: string;
  /** What a parallel stage starts from. */
  startSnapshotKeys?: string[];
  mergedRunIds?: string[];
  repo?: RunRepoSpec;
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
  private readonly coordinatorDebounceMs: number;
  private readonly maxStageRestarts: number;
  private readonly leases = new Set<{ taskId: string; owner: string }>();
  private readonly pushes = new Set<Promise<void>>();
  private coordinatorWakeCallback?: (workspaceId: string, delayMs: number) => void;
  private onProjectTaskUpdated?: ProjectTaskUpdatedCallback;
  private stopped = false;

  constructor(options: OrchestratorOptions) {
    this.stateStore = options.stateStore;
    this.evaluator = options.evaluator ?? new DeterministicBlueprintEvaluator();
    this.scorerEngine = options.scorerEngine ?? new ScorerEngine({ stateStore: options.stateStore });
    this.notifiers = options.notifiers ?? [];
    this.onEvent = options.onEvent;
    this.onProjectTaskUpdated = options.onProjectTaskUpdated;
    this.maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
    this.leaseTtlMs = options.leaseTtlMs ?? 60_000;
    this.coordinatorDebounceMs = Math.max(0, options.coordinatorDebounceMs ?? DEFAULT_COORDINATOR_DEBOUNCE_MS);
    this.maxStageRestarts = options.maxStageRestarts ?? 1;
    this.runEngine =
      options.runEngine ??
      new CloudAgentRunEngine({
        stateStore: options.stateStore,
        artifactStore: options.artifactStore,
        sandboxProvider: options.sandboxProvider,
        secretProvider: options.secretProvider,
        repoFactories: options.repoFactories,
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
    assertRepoStart(req.repo);
    const now = new Date().toISOString();
    const snapshotId = await saveFactoryVersion(
      this.stateStore,
      factory,
      req.factorySource?.commit ?? req.gitSha,
      req.factoryFiles,
    );

    const taskId = `task-${randomUUID().slice(0, 8)}`;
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
        const entryStage = await this.chooseStart({ ...req, id: taskId }, "start", blueprint.start, "");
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

    const allowedWritePaths =
      req.allowedWritePaths && req.allowedWritePaths.length > 0
        ? normalizeAllowedWritePaths(req.allowedWritePaths)
        : undefined;

    const triggerPayload =
      req.repo || req.triggerPayload || req.projectTaskId || allowedWritePaths
        ? {
            ...(req.triggerPayload ?? {}),
            ...(req.projectTaskId ? { _projectTaskId: req.projectTaskId } : {}),
            ...(allowedWritePaths && allowedWritePaths.length > 0
              ? { _allowedWritePaths: allowedWritePaths }
              : {}),
            ...(req.repo
              ? {
                  _repo: {
                    ...req.repo,
                    workingBranch: req.repo.workingBranch ?? `deepfactory/${taskId}`,
                  },
                }
              : {}),
          }
        : undefined;

    const task: Omit<TaskRecord, "version"> = {
      id: taskId,
      snapshotId,
      ...(req.workspaceId ? { workspaceId: req.workspaceId } : {}),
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
    if (task.workspaceId) {
      try {
        await syncBlueprintGateAnsweredToProjectTasks(this.stateStore, task, this.onProjectTaskUpdated);
      } catch {
        // Never fail gate response if project task sync fails.
      }
    }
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
    await this.notifyWorkspaceTaskFinished(taskId, "cancelled");
    return task;
  }

  setCoordinatorWakeCallback(fn: ((workspaceId: string, delayMs: number) => void) | undefined): void {
    this.coordinatorWakeCallback = fn;
  }

  setProjectTaskUpdatedCallback(fn: ProjectTaskUpdatedCallback | undefined): void {
    this.onProjectTaskUpdated = fn;
  }

  /**
   * Puts a failed or stopped task back to work where it ended. Stages that finished don't run again.
   * Call `runUntilBlocked` next. Throws `TaskConflictError` if it can't be retried.
   */
  async retryTask(taskId: string, options: { budget?: TaskBudget } = {}): Promise<TaskRecord> {
    const task = await this.stateStore.getTask(taskId);
    if (!task) throw new Error(`Task '${taskId}' not found.`);
    const refusal = () =>
      new TaskConflictError(
        `Task '${taskId}' has status '${task.status}'. Only a failed or stopped task can be retried.`,
      );
    if (!["failed", "cancelled", "waiting_on_gate"].includes(task.status)) throw refusal();
    const snapshot = await this.stateStore.getSnapshot(task.snapshotId);
    if (!snapshot) throw new Error(`Snapshot '${task.snapshotId}' not found.`);
    const runs = await this.stateStore.listRunsForTask(taskId);
    if (runs.some((run) => ["queued", "running", "cancelling"].includes(run.status))) {
      throw new TaskConflictError(
        `A run of task '${taskId}' is still working or stopping. Try again once it has ended.`,
      );
    }

    const { startsStage, ...plan } = await this.planRetry(snapshot.compiledIr, task, runs);
    // One of its parallel stages may have failed while another waits for an approval.
    if (task.status === "waiting_on_gate" && !startsStage) throw refusal();
    const budget = options.budget ? { ...task.budget, ...options.budget } : task.budget;
    const reachedLimit = startsStage && (await this.findReachedLimit({ ...task, budget }));
    if (reachedLimit) {
      throw new TaskConflictError(`${reachedLimit}${adviseOnLimit(task, "retry it")}`, TASK_LIMIT_REACHED);
    }
    const retry = { taskId, version: task.version, budget, retriedAt: new Date().toISOString(), ...plan };
    if (!(await this.stateStore.retryTask(retry))) {
      throw new TaskConflictError(`Task '${taskId}' changed in the meantime. Look at it again first.`);
    }
    const parallelRunIds = task.scopeStack.at(-1)?.parallel?.branches.map((branch) => branch.lastRunId);
    for (const { id } of runs.filter((run) => run === runs.at(-1) || parallelRunIds?.includes(run.id))) {
      // Nobody would collect their work any more.
      await this.runEngine.stopChildRuns(id);
      this.runEngine.announceRun((await this.stateStore.getRun(id))!);
    }
    return (await this.stateStore.getTask(taskId))!;
  }

  /** What a task has used so far, with all its child runs, and the limit that applies to it. */
  async getTaskUsage(
    task: TaskRecord,
  ): Promise<{ usage: TaskUsage; limit: TaskBudget; reachedLimit?: string }> {
    const { usage, limit } = await this.runEngine.usageLimits.getTaskUsage(task);
    const reachedLimit =
      describeReachedLimit(usage, limit) ?? (await this.runEngine.usageLimits.findReachedDayLimit(task.factorySource));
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
        ? { scopeStack: [frame], push: pushAgain(lastRun, true), startsStage: false }
        : { scopeStack: [{ ...frame, retriedRunId: lastRun.id }], startsStage: true };
    }

    const scopeStack = structuredClone(task.scopeStack);
    const frame = scopeStack.at(-1);
    if (!frame) {
      const needsPush = lastRun && !lastRun.gitOutcome?.pushed;
      return { scopeStack, ...(needsPush ? { push: pushAgain(lastRun, false) } : {}), startsStage: false };
    }
    if (frame.previousRunId === undefined) {
      frame.previousRunId = (await this.findRunBefore(runs, frame))?.id ?? null;
    }
    const gates = await this.stateStore.listGatesForTask(task.id);
    const reopen: NonNullable<RetryPlan["reopen"]> = [];
    const planPosition = async (place: ScopeFrame, run: RunRecord | undefined) => {
      if (!run || !(await this.belongsToCurrentStage(run, place))) return "starts";
      if (run.status === "paused_on_gate") return "waits";
      if (run.status !== "succeeded") {
        place.retriedRunId = run.id;
        return "starts";
      }
      const gate = gates.filter((g) => g.runId === run.id).at(-1);
      if (gate?.status !== "expired") return "goes on";
      reopen.push({ gateId: gate.id, runId: run.id });
      return "waits";
    };

    const { parallel } = frame;
    const unfinished = parallel?.branches.filter((branch) => branch.scopeStack.length > 0) ?? [];
    const findRun = (id: string | null | undefined) => runs.find((run) => run.id === id);
    const plans = [];
    if (unfinished.length > 0) {
      for (const { scopeStack: place, lastRunId } of unfinished) {
        plans.push(await planPosition(place.at(-1)!, findRun(lastRunId)));
      }
    } else if (parallel && !parallel.mergeRunId) {
      plans.push("goes on");
    } else {
      plans.push(await planPosition(frame, parallel ? findRun(parallel.mergeRunId) : lastRun));
    }
    return {
      scopeStack,
      reopen,
      waits: plans.every((plan) => plan === "waits"),
      startsStage: plans.includes("starts"),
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
    const gates = await this.stateStore.listGatesForTask(taskId);
    const openGates = gates.filter((gate) => gate.status === "open");
    const scores = await this.stateStore.listScoresForTask(taskId);
    const missingScores = await this.stateStore.listMissingScores({ taskId });
    return { task, ...(openGates[0] ? { openGate: openGates[0] } : {}), openGates, scores, missingScores };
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
      await this.advanceTask(taskId, owner, { holdLease, holdLeaseToFinish });
      return this.getOutcome(taskId);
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
    const runs = await this.stateStore.listRunsForTask(taskId);
    const lastRun = runs.at(-1);
    // Once the task has ended, a queued run of it would count as a reply and start after all.
    for (const run of runs) if (run.status === "queued") await this.runEngine.cancelRun(run.id);
    const { version } = task;
    const patch = { status: "failed", errorMessage: message } as const;
    // Someone else has it by now, or stopped it.
    if (!(await this.stateStore.commitTaskStep({ taskId, leaseOwner, version, task: patch }))) return true;
    await this.emitEvent(
      taskId,
      { kind: "error", code: "TASK_FAILED", message, fatal: true },
      lastRun ? { runId: lastRun.id, stageName: lastRun.stageName } : {},
    );
    await this.notifyWorkspaceTaskFinished(taskId, "failed", message);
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
   * Gets the result of a position's latest run, which another call to `runUntilBlocked` started. If
   * a stopped server cut the run short, this ends it, or runs its stage again.
   */
  private async settleEarlierRun(
    leased: LeasedTask,
    position: Pick<Position, "save" | "onInLine">,
    run: RunRecord,
    taskRuns: RunRecord[],
  ): Promise<StageRunResult> {
    const { factory } = leased;
    if (run.status === "paused_on_gate") return toStageRunResult(run);
    // The server stopped while the stage waited for its turn, so nothing was interrupted.
    if (run.status === "queued") return this.executeStage(leased, position, run);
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
    const startSnapshotKeys = run.inputs?.startSnapshotKeys as string[] | undefined;
    const mergedRunIds = readMergedRunIds(run);
    return this.startStage(leased, position, {
      worker: factory.workers[run.workerName]!,
      scopePath: run.scopePath,
      stageName: run.stageName,
      prompt: plan.prompt,
      resumeSessionId: run.harnessSessionId,
      restoreCheckpointKey: run.workspaceSnapshotKey,
      ...(startSnapshotKeys ? { startSnapshotKeys } : {}),
      ...(mergedRunIds.length > 0 ? { mergedRunIds } : {}),
      // Earlier versions let the last stage of a group open the pull request itself.
      repo:
        factory.blueprint && run.repoSpec ? { ...run.repoSpec, autoCreatePr: false } : run.repoSpec,
    });
  }

  /** Works on a task until it ends or waits for an approval. */
  private async advanceTask(
    taskId: string,
    leaseOwner: string,
    { holdLease, holdLeaseToFinish }: Pick<LeasedTask, "holdLease" | "holdLeaseToFinish">,
  ): Promise<void> {
    const task = (await this.stateStore.getTask(taskId))!;

    const snapshot = await this.stateStore.getSnapshot(task.snapshotId);
    if (!snapshot) throw new Error(`Snapshot '${task.snapshotId}' not found.`);
    const factory = snapshot.compiledIr;

    let { version } = task;
    const commitNow: LeasedTask["commit"] = async (prepare) => {
      await holdLease();
      if (!(await this.stateStore.commitTaskStep({ taskId, leaseOwner, version, ...prepare() }))) {
        throw new TaskReleasedError();
      }
      version += 1;
    };
    const commitInOrder = createQueue();
    const commit: LeasedTask["commit"] = (prepare) => commitInOrder(() => commitNow(prepare));
    const leased: LeasedTask = { factory, task, holdLease, holdLeaseToFinish, commit, steps: 0 };
    const position: Position = {
      scopeStack: structuredClone(task.scopeStack),
      save: (step) => commit(() => toTaskStep(position.scopeStack, step)),
    };

    let stop: Stop;
    do {
      stop = await this.runPosition(leased, position).catch((err): Stop => {
        if (err instanceof StageNotStartedError) return { reason: "failed", problem: err.message };
        throw err;
      });
      // Someone may have answered one approval while others were still being opened.
    } while (stop.reason === "approval" && (await this.stateStore.getTask(taskId))?.status === "running");
    if (stop.reason === "approval") return;

    const fail = async (errorMessage?: string) => {
      await position.save({ task: { status: "failed", ...(errorMessage ? { errorMessage } : {}) } });
      await this.notifyWorkspaceTaskFinished(taskId, "failed", errorMessage);
    };
    if (stop.reason === "failed") return fail(stop.problem);
    if (factory.blueprint && stop.runId) {
      if (task.scopeStack.length > 0) await position.save();
      const problem = await this.openPullRequest(leased, stop.runId);
      if (problem) return fail(problem);
    }
    position.scopeStack = [];
    await position.save({ task: { status: "completed" } });
    await this.scorerEngine.scoreCompletedTask(factory, taskId);
    await this.notifyWorkspaceTaskFinished(taskId, "completed");
  }

  private async runPosition(leased: LeasedTask, position: Position): Promise<Stop> {
    return leased.factory.blueprint
      ? this.runStages(leased, leased.factory.blueprint, position)
      : this.runForeman(leased, position);
  }

  /** Runs a task of a factory without a Blueprint. */
  private async runForeman(leased: LeasedTask, position: Position): Promise<Stop> {
    const { factory, task } = leased;
    const runs = await this.stateStore.listRunsForTask(task.id);
    const latestRun = runs.at(-1);
    const retriedRunId = position.scopeStack.at(-1)?.retriedRunId;
    const { runId, succeeded } =
      latestRun && latestRun.id !== retriedRunId
        ? await this.settleEarlierRun(leased, position, latestRun, runs)
        : await this.startStage(leased, position, {
            worker: factory.workers[factory.foreman]!,
            scopePath: [],
            stageName: undefined,
            prompt: await this.addRetryNote(task.prompt, retriedRunId),
            repo: extractTaskRepoSpec(task),
          });
    return succeeded ? { reason: "finished", runId } : { reason: "failed" };
  }

  /**
   * Runs one stage after another, from where a position is until it can't go on. After a restart or
   * an answer, this picks up what its latest run left.
   */
  private async runStages(
    leased: LeasedTask,
    blueprint: ResolvedBlueprint,
    position: Position,
  ): Promise<Stop> {
    const { factory, task, holdLease } = leased;
    const { branch } = position;
    const [allGates, allRuns] = await Promise.all([
      this.stateStore.listGatesForTask(task.id),
      this.stateStore.listRunsForTask(task.id),
    ]);
    const findRun = (id: string | null | undefined) => allRuns.find((run) => run.id === id);
    if (!branch) leased.steps = this.countSteps(task, position, allRuns, allGates);

    // The latest run may be waiting for its gate or transition, or have been cut short by a restart
    const current = position.scopeStack.at(-1);
    const latestRun = branch
      ? findRun(branch.lastRunId ?? branch.startRunId)
      : current?.parallel
        ? findRun(current.parallel.startRunId)
        : allRuns.at(-1);
    // A retried stage starts again from what the stage before it left, not from the failed attempt.
    const isRetry = current?.retriedRunId !== undefined && current.retriedRunId === latestRun?.id;
    const lastRun = isRetry ? findRun(current.previousRunId) : latestRun;
    // The first stage of a branch gets those files as the commit it starts from.
    const isBranchStart = branch !== undefined && (lastRun?.id ?? null) === branch.startRunId;
    let latestWorkspaceSnapshotKey = isBranchStart ? undefined : lastRun?.workspaceSnapshotKey;
    let lastStageOutputs = lastRun ? await this.describeWork(lastRun) : "";
    let pendingGateFeedback: string | undefined;

    let latestRunId = lastRun?.id ?? null;
    let earlierResult: StageRunResult | undefined;
    if (current && lastRun && !current.parallel) {
      const isCurrentRun = await this.belongsToCurrentStage(lastRun, current);
      if (!branch) await this.closeAnsweredRuns(allRuns, allGates, isCurrentRun ? lastRun : undefined);
      if (isCurrentRun) {
        if (current.previousRunId === undefined) {
          // Without this, the decision to leave the stage would look like the visit is over.
          current.previousRunId = null;
          await position.save();
        }
        earlierResult = await this.settleEarlierRun(leased, position, lastRun, allRuns);
      } else {
        // Earlier versions saved the next stage before its run, which then never started. What a
        // person asked for hasn't been passed on yet.
        pendingGateFeedback = await this.findFeedbackAfter(blueprint, lastRun);
      }
    }

    while (position.scopeStack.length > 0) {
      const { scopeStack } = position;
      const top = scopeStack[scopeStack.length - 1]!;
      const stage = resolveStageAtScope(blueprint, top.scopePath, top.currentStage);
      if (!stage) {
        throw new Error(
          `Blueprint stage '${top.currentStage}' not found at scope '${top.scopePath.join("/")}'.`,
        );
      }

      let runResult: StageRunResult;
      let isEarlierRun = earlierResult !== undefined;
      const parallelStages = branch ? undefined : findParallelStages(blueprint, top);
      if (top.parallel || (parallelStages && !earlierResult)) {
        top.parallel ??= splitIntoBranches(top, parallelStages!, {
          runId: latestRunId,
          snapshotKey: extractTaskRepoSpec(task) && latestWorkspaceSnapshotKey,
        });
        const merged = await this.runParallelStages(leased, blueprint, position);
        if ("reason" in merged) return merged;
        runResult = merged;
        // Its group's approval may have been asked for before a restart.
        isEarlierRun = true;
      } else if (stage.kind === "scope") {
        // Nested scope: push child frame and continue
        const entry = await this.chooseStart(
          task,
          `${stage.name}/start`,
          stage.start,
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
      } else if (earlierResult) {
        runResult = earlierResult;
      } else {
        leased.steps += 1;
        if (leased.steps > this.maxSteps) {
          throw new StageNotStartedError(
            `Stopped before '${stage.displayName ?? stage.name}' after ${this.maxSteps} stages without an approval. If the Blueprint isn't stuck in a loop, raise blueprint.maxSteps in runtime.yaml.`,
          );
        }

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

        const stagePrompt = [
          `Task: ${task.prompt}`,
          `Blueprint Stage: ${stage.name}`,
          ...(stage.inputs && lastStageOutputs ? [`Prior Context (${stage.inputs}):\n${lastStageOutputs}`] : []),
          ...(pendingGateFeedback ? [`Gate Feedback:\n${pendingGateFeedback}`] : []),
          `Instructions:\n${stage.prompt}`,
          ...(stage.outputs ? [`Expected Outputs: ${stage.outputs}`] : []),
        ].join("\n\n");

        runResult = await this.startStage(leased, position, {
          worker,
          scopePath: top.scopePath,
          stageName: stage.name,
          prompt: await this.addRetryNote(stagePrompt, top.retriedRunId),
          resumeSessionId,
          restoreCheckpointKey,
          ...(branch?.startSnapshotKey ? { startSnapshotKeys: [branch.startSnapshotKey] } : {}),
          repo: withoutPullRequest(taskRepo),
        });
      }
      earlierResult = undefined;
      pendingGateFeedback = undefined;
      latestRunId = runResult.runId;
      if (!runResult.succeeded) return { reason: "failed" };

      const run = (await this.stateStore.getRun(latestRunId))!;
      lastStageOutputs = await this.describeWork(run);
      latestWorkspaceSnapshotKey = runResult.checkpointKey ?? latestWorkspaceSnapshotKey;

      // Update frame with latest session & checkpoint so same-worker next stages can --resume
      top.activeSessionId = runResult.sessionId ?? top.activeSessionId;
      top.activeCheckpointKey = runResult.checkpointKey ?? top.activeCheckpointKey;

      const left = await this.leaveStage({
        blueprint,
        task,
        runResult,
        summary: lastStageOutputs,
        position,
        gates: isEarlierRun ? allGates.filter((g) => g.runId === latestRunId) : [],
        transitions: isEarlierRun ? await this.listTransitions(latestRunId) : [],
        holdLease,
      });
      if ("gate" in left) {
        await this.waitForGate(leased, position, left);
        return { reason: "approval" };
      }
      // Saved together with the next run. Until then, a restart comes to the same decision.
      position.scopeStack = left.scopeStack;
      pendingGateFeedback = left.feedback;
      if (!pendingGateFeedback && readMergedRunIds(run).length > 0) {
        pendingGateFeedback = await this.findFeedbackAfter(blueprint, run);
      }
      if (left.nextStage) return { reason: "finished", runId: latestRunId, nextStage: left.nextStage };
    }
    return { reason: "finished", runId: latestRunId };
  }

  /**
   * Ends runs whose approval was acted on before a crash or by an earlier version, but which still
   * look like they wait for it. Otherwise the task's next approval would seem to be answered.
   */
  private async closeAnsweredRuns(runs: RunRecord[], gates: GateRecord[], current?: RunRecord): Promise<void> {
    const openRunIds = new Set(gates.filter((gate) => gate.status === "open").map((gate) => gate.runId));
    for (const run of runs) {
      if (run.status !== "paused_on_gate" || run === current || openRunIds.has(run.id)) continue;
      await this.stateStore.updateRun(run.id, { status: "succeeded", finishedAt: new Date().toISOString() });
    }
  }

  /**
   * How many stages the task has run since its last approval. Those from before a restart still
   * count. Second attempts don't, and a retry starts counting again.
   */
  private countSteps(task: TaskRecord, position: Position, runs: RunRecord[], gates: GateRecord[]): number {
    const branches = position.scopeStack.at(-1)?.parallel?.branches;
    const latestRunIds = branches?.map(({ lastRunId }) => lastRunId) ?? [runs.at(-1)?.id];
    const answeredRunIds = new Set(gates.filter((g) => g.status === "answered").map((g) => g.runId));
    let steps = 0;
    for (const run of runs) {
      if (task.retriedAt && run.createdAt! <= task.retriedAt) continue;
      const isSecondAttemptComing = run.errorCode === SERVER_STOPPED && !latestRunIds.includes(run.id);
      if (!isSecondAttemptComing && readMergedRunIds(run).length === 0) steps += 1;
      if (answeredRunIds.has(run.id)) steps = 0;
    }
    return steps;
  }

  /**
   * Runs the stages that a position says run at the same time, and merges their work once all have
   * finished. If one fails or waits for an approval, the others still carry on as far as they can.
   */
  private async runParallelStages(
    leased: LeasedTask,
    blueprint: ResolvedBlueprint,
    position: Position,
  ): Promise<StageRunResult | Stop> {
    const { task, commit } = leased;
    const parallel = position.scopeStack.at(-1)!.parallel!;
    const stops = new Map<ParallelBranch, Stop>();
    const working = new Map<ParallelBranch, Promise<void>>();
    let released: TaskReleasedError | undefined;

    const work = async (branch: ParallelBranch, onInLine: () => void) => {
      const place: Position = {
        onInLine,
        scopeStack: structuredClone(branch.scopeStack),
        branch: { ...branch, startRunId: parallel.startRunId, startSnapshotKey: parallel.startSnapshotKey },
        save: (step) =>
          commit(() => {
            branch.scopeStack = structuredClone(place.scopeStack);
            branch.lastRunId = step?.run?.record.id ?? branch.lastRunId;
            return toTaskStep(position.scopeStack, step);
          }),
      };
      try {
        const stop = await this.runStages(leased, blueprint, place);
        if (stop.reason === "finished") {
          branch.nextStage = stop.nextStage;
          await place.save();
        }
        stops.set(branch, stop);
      } catch (err) {
        if (err instanceof TaskReleasedError) {
          released = err;
          return;
        }
        const problem =
          err instanceof StageNotStartedError
            ? err.message
            : `'${branch.stage}' couldn't carry on: ${toError(err)}`;
        stops.set(branch, { reason: "failed", problem });
        await place.save().catch((saveError) => {
          released = saveError as TaskReleasedError;
        });
      }
    };
    // The next stage only starts once the one before is in line or has stopped. Otherwise a slow
    // answer from the database could let it get in line first.
    const startInOrder = createQueue();
    const start = (branch: ParallelBranch) => {
      stops.delete(branch);
      const ended = Promise.withResolvers<void>();
      void startInOrder(async () => {
        const inLine = Promise.withResolvers<void>();
        ended.resolve(work(branch, inLine.resolve).finally(inLine.resolve));
        await inLine.promise;
      });
      working.set(branch, ended.promise.finally(() => working.delete(branch)));
    };

    for (const branch of parallel.branches) if (branch.scopeStack.length > 0) start(branch);
    while (working.size > 0) {
      const waiting = [...stops].filter(([, { reason }]) => reason === "approval").map(([branch]) => branch);
      await Promise.race([...working.values(), ...(waiting.length > 0 ? [sleep(ANSWER_POLL_MS)] : [])]);
      if (waiting.length === 0 || working.size === 0 || released) continue;
      const gates = await this.stateStore.listGatesForTask(task.id);
      for (const branch of waiting) {
        if (gates.some((gate) => gate.runId === branch.lastRunId && gate.status === "open")) continue;
        leased.steps = 0;
        start(branch);
      }
    }
    if (released) throw released;

    const results = [...stops.values()];
    const problems = results.flatMap((stop) => (stop.reason === "failed" && stop.problem ? [stop.problem] : []));
    if (results.some(({ reason }) => reason === "approval")) {
      await position.save({ task: { status: "waiting_on_gate" } });
      for (const [branch, stop] of stops) {
        if (stop.reason !== "failed" || !stop.problem) continue;
        const event = { kind: "error", code: "STAGE_NOT_STARTED", message: stop.problem, fatal: false } as const;
        await this.emitEvent(task.id, event, { runId: branch.lastRunId ?? undefined, stageName: branch.stage });
      }
      return { reason: "approval" };
    }
    if (results.some(({ reason }) => reason === "failed")) {
      const problem = [...new Set(problems)].join(" ");
      return { reason: "failed", ...(problem ? { problem } : {}) };
    }
    return this.mergeParallelStages(leased, position);
  }

  /**
   * Merges the work of parallel stages that have all finished. An agent only starts if there are
   * conflicts. Either way there is a run for it, which the next stage goes on from.
   */
  private async mergeParallelStages(leased: LeasedTask, position: Position): Promise<StageRunResult> {
    const { factory, task, commit, holdLease } = leased;
    const top = position.scopeStack.at(-1)!;
    const parallel = top.parallel!;
    const save: Position["save"] = (step) =>
      commit(() => {
        parallel.mergeRunId = step?.run?.record.id ?? parallel.mergeRunId;
        return toTaskStep(position.scopeStack, step);
      });

    const runs = await this.stateStore.listRunsForTask(task.id);
    const earlierRun = runs.find((run) => run.id === parallel.mergeRunId);
    if (earlierRun && earlierRun.id !== top.retriedRunId) {
      return withoutSession(await this.settleEarlierRun(leased, { save }, earlierRun, runs));
    }

    const branches = parallel.branches.map(({ stage, lastRunId }) => ({
      stage,
      run: runs.find((run) => run.id === lastRunId)!,
    }));
    const stages = branches.map(({ stage }) => stage);
    const repo = withoutPullRequest(extractTaskRepoSpec(task));
    const { startSnapshotKey } = parallel;
    await holdLease();
    const merged = repo
      ? await this.runEngine
          .mergeStages({ factory, repo, taskId: task.id, startSnapshotKey, branches })
          .catch((err) => {
            const names = joinNames(stages.map((stage) => `'${stage}'`));
            throw new StageNotStartedError(
              `${names} have finished and their work is saved, but it couldn't be merged: ${toError(err)} To try again, retry the task.`,
            );
          })
      : undefined;
    const { conflicts = [], leftOut = [] } = merged ?? {};
    const params = {
      worker: factory.workers[top.scopeWorker]!,
      scopePath: top.scopePath,
      restoreCheckpointKey: merged?.snapshotKey,
      repo,
      mergedRunIds: branches.map(({ run }) => run.id),
    };
    if (conflicts.length === 0) {
      const summary = describeMerge(stages, leftOut);
      const finished = { summary, gitOutcome: merged?.gitOutcome };
      return toStageRunResult(await this.enqueueStage(leased, { save }, { ...params, prompt: summary, finished }));
    }
    const prompt = buildConflictPrompt({ taskPrompt: task.prompt, branches, conflicts, leftOut });
    return withoutSession(
      await this.startStage(leased, { save }, {
        ...params,
        prompt: await this.addRetryNote(prompt, top.retriedRunId),
      }),
    );
  }

  /** What a run did, or what each of the stages did whose work it merged. */
  private async describeWork(run: RunRecord): Promise<string> {
    const merged = await Promise.all(readMergedRunIds(run).map((id) => this.stateStore.getRun(id)));
    return describeWork(run, merged.filter((r) => r !== null));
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
      const message = `${problem} To try again, retry the task in the app or run \`deepfactory task retry ${task.id} --server <url> --token <key>\`. That only opens the pull request, and no stage runs again. With sign-in on, the key has to be one of the server's API keys. Without it, leave out --token.`;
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
        summary: await this.describeWork(run),
        onBeforePush: async () => {
          await holdLease();
          this.pushes.add(push.promise);
        },
        onPushStarted: holdLeaseToFinish,
      });
      return undefined;
    } catch (err) {
      if (err instanceof TaskReleasedError) throw err;
      return fail(
        `Every stage finished and the work is saved, but '${branch}' couldn't be pushed or its pull request couldn't be opened. ${toError(err)}`,
      );
    } finally {
      push.resolve();
      this.pushes.delete(push.promise);
    }
  }

  private async chooseStart(
    task: Pick<TaskRecord, "id" | "prompt" | "factorySource" | "budget">,
    name: string,
    edges: BlueprintEdge[],
    stageOutputsSummary: string,
  ): Promise<string | undefined> {
    if (edges.length < 2) return edges[0]?.stage;
    const { nextStage } = await this.evaluator.evaluateTransition({
      task,
      taskPrompt: task.prompt,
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
    summary: string;
    position: Position;
    gates: GateRecord[];
    transitions: StageTransition[];
    holdLease: () => Promise<void>;
  }): Promise<LeaveResult> {
    const { blueprint, task, runResult, summary, position, gates, holdLease } = params;
    const { runId } = runResult;
    let scopeStack = structuredClone(position.scopeStack);
    let nextStage: string | undefined;
    const transitions = [...params.transitions];
    const leafDepth = scopeStack.length;

    while (scopeStack.length > 0) {
      const frame = scopeStack.at(-1)!;
      const stage = resolveStageAtScope(blueprint, frame.scopePath, frame.currentStage);
      if (!stage) {
        scopeStack.pop();
        continue;
      }

      // Parallel stages have been through their own approvals. The last one says where to go next.
      const afterParallel = frame.parallel?.branches.at(-1)!.nextStage;
      let transition =
        afterParallel === undefined
          ? transitions.find((t) => t.fromStage === stage.name)
          : { fromStage: stage.name, nextStage: afterParallel, reason: "" };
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

      if (position.branch && scopeStack.length === 1 && transition.nextStage !== stage.name) {
        nextStage = transition.nextStage;
        scopeStack = [];
        break;
      }
      if (transition.nextStage !== "end") {
        const next = resolveStageAtScope(blueprint, frame.scopePath, transition.nextStage);
        // The next stage only carries on the conversation if the same worker had it just before.
        if (scopeStack.length < leafDepth || frame.parallel || next?.worker !== stage.worker) {
          frame.activeSessionId = undefined;
          frame.activeCheckpointKey = undefined;
        }
        frame.currentStage = transition.nextStage;
        frame.previousRunId = runId;
        frame.retriedRunId = undefined;
        frame.parallel = undefined;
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
    return { scopeStack, nextStage, feedback: this.findFeedback(blueprint, gates, transitions) };
  }

  /** What a person asked for after a run, for a stage that starts from what the run left. */
  private async findFeedbackAfter(blueprint: ResolvedBlueprint, run: RunRecord): Promise<string | undefined> {
    const gates = await this.stateStore.listGatesForTask(run.taskId!);
    // The last of the parallel stages can have been sent on to a stage after them.
    for (const runId of [run.id, ...readMergedRunIds(run).slice(-1)]) {
      const asked = gates.filter((gate) => gate.runId === runId);
      const feedback = this.findFeedback(blueprint, asked, await this.listTransitions(runId));
      if (feedback) return feedback;
    }
    return undefined;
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
      task,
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
      task,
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

  /** Asks for an approval, if that hasn't happened yet. The position waits until it's answered. */
  private async waitForGate(
    { factory, task: { id: taskId } }: LeasedTask,
    position: Position,
    { gate, isNew }: { gate: GateRecord; isNew: boolean },
  ): Promise<void> {
    // A task from before this field may have decided to leave its stage already, for a group's
    // approval. That must not look like a visit that is over.
    position.scopeStack.at(-1)!.previousRunId ??= null;
    await position.save({
      // Other parallel stages may still be at work.
      ...(position.branch ? {} : { task: { status: "waiting_on_gate" } }),
      ...(isNew ? { gate } : {}),
    });
    const events = isNew ? [] : await this.stateStore.listEvents({ runId: gate.runId });
    if (events.some(({ event }) => event.kind === "gate_opened" && event.gateId === gate.id)) return;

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
    await this.notifyWorkspaceGateOpened(pausedTask, gate);
    for (const notifier of this.notifiers) {
      await notifier.notifyGateOpened(gate, {
        id: pausedTask.id,
        factoryName: factory.name,
        prompt: pausedTask.prompt,
        status: pausedTask.status,
      });
    }
  }

  private async notifyWorkspaceGateOpened(task: TaskRecord, gate: GateRecord): Promise<void> {
    if (!task.workspaceId) return;
    try {
      await syncBlueprintGateOpenedToProjectTasks(this.stateStore, task, gate, this.onProjectTaskUpdated);
    } catch {
      // Never block Blueprint gate creation if project task sync fails.
    }
    const nowMs = Date.now();
    const availableAt = new Date(nowMs + this.coordinatorDebounceMs).toISOString();
    const redactor = new SecretRedactor();
    try {
      const event = await this.stateStore.enqueueCoordinatorEvent({
        workspaceId: task.workspaceId,
        kind: "blueprint_gate_opened",
        dedupeKey: `gate:${gate.id}:opened`,
        payload: {
          taskId: task.id,
          gateId: gate.id,
          runId: gate.runId,
          stageName: gate.stageName,
          gateName: gate.gateName,
          prompt: redactor.redactString(gate.prompt).slice(0, 500),
          expectedOutputs: redactor.redactString(gate.expectedOutputs).slice(0, 300),
        },
        availableAt,
        createdAt: new Date(nowMs).toISOString(),
      });
      if (event) {
        this.coordinatorWakeCallback?.(task.workspaceId, this.coordinatorDebounceMs);
      }
    } catch {
      // Never block Blueprint gate creation if workspace event enqueue fails.
    }
  }

  private async notifyWorkspaceTaskFinished(
    taskId: string,
    status: "completed" | "failed" | "cancelled",
    errorMessage?: string,
  ): Promise<void> {
    try {
      const task = await this.stateStore.getTask(taskId);
      if (!task?.workspaceId) return;
      const runs = await this.stateStore.listRunsForTask(task.id);
      try {
        await syncBlueprintTaskFinishedToProjectTasks(
          this.stateStore,
          task,
          status,
          runs,
          this.onProjectTaskUpdated,
        );
      } catch {
        // Never fail Blueprint task completion if project task sync fails.
      }
      const nowMs = Date.now();
      const availableAt = new Date(nowMs + this.coordinatorDebounceMs).toISOString();
      const redactor = new SecretRedactor();
      const latestRun = runs.at(-1);
      const effectiveError = errorMessage ?? task.errorMessage;
      const event = await this.stateStore.enqueueCoordinatorEvent({
        workspaceId: task.workspaceId,
        kind: "blueprint_task_finished",
        dedupeKey: `task:${task.id}:${status}:${task.updatedAt}`,
        payload: {
          taskId: task.id,
          status,
          prompt: redactor.redactString(task.prompt).slice(0, 400),
          ...(effectiveError ? { errorMessage: redactor.redactString(effectiveError).slice(0, 500) } : {}),
          ...(latestRun?.gitOutcome ? { gitOutcome: latestRun.gitOutcome } : {}),
          updatedAt: task.updatedAt,
        },
        availableAt,
        createdAt: new Date(nowMs).toISOString(),
      });
      if (event) {
        this.coordinatorWakeCallback?.(task.workspaceId, this.coordinatorDebounceMs);
      }
    } catch {
      // Never fail Blueprint task completion if workspace event enqueue fails.
    }
  }

  /** Tells the agent that this isn't the first attempt, if the first one got as far as starting. */
  private async addRetryNote(prompt: string, retriedRunId: string | undefined): Promise<string> {
    if (!retriedRunId) return prompt;
    const messages = await this.stateStore.listRunMessages(retriedRunId);
    return messages.some((m) => m.startedAt) ? addRetryNote(prompt) : prompt;
  }

  /** Saves the stage's run, along with the position it's for, and then runs it. */
  private async startStage(
    leased: LeasedTask,
    position: Pick<Position, "save" | "onInLine">,
    params: StageParams,
  ): Promise<StageRunResult> {
    const { stageName } = params;
    const reachedLimit = await this.findReachedLimit(leased.task);
    if (reachedLimit) {
      throw new StageNotStartedError(
        `${reachedLimit} ${stageName ? `'${stageName}' didn't start` : "The agent didn't start"}, and the work so far is saved.${adviseOnLimit(leased.task, "retry the task")}`,
      );
    }
    return this.executeStage(leased, position, await this.enqueueStage(leased, position, params));
  }

  private async enqueueStage(
    { factory, task }: LeasedTask,
    position: Pick<Position, "save">,
    params: StageParams & { finished?: FinishedWork },
  ): Promise<RunRecord> {
    const { worker, scopePath, stageName, prompt } = params;
    const projectTaskId =
      typeof task.triggerPayload?._projectTaskId === "string"
        ? task.triggerPayload._projectTaskId
        : undefined;
    const allowedWritePaths = Array.isArray(task.triggerPayload?._allowedWritePaths)
      ? task.triggerPayload._allowedWritePaths.filter((p): p is string => typeof p === "string")
      : undefined;
    const { run } = await this.runEngine.enqueueRun(
      {
        prompt,
        title: stageName ? `[${stageName}] ${task.prompt.slice(0, 56)}` : task.prompt.slice(0, 72),
        worker: worker.name,
        taskId: task.id,
        ...(projectTaskId ? { projectTaskId } : {}),
        ...(allowedWritePaths && allowedWritePaths.length > 0 ? { allowedWritePaths } : {}),
        ...(stageName ? { stageName } : {}),
        scopePath,
        triggerSource: task.triggerSource || "blueprint",
        ...(params.resumeSessionId ? { resumeSessionId: params.resumeSessionId } : {}),
        ...(params.restoreCheckpointKey ? { restoreSnapshotKey: params.restoreCheckpointKey } : {}),
        ...(params.startSnapshotKeys ? { startSnapshotKeys: params.startSnapshotKeys } : {}),
        ...(params.mergedRunIds ? { mergedRunIds: params.mergedRunIds } : {}),
        ...(params.repo ? { repo: params.repo } : {}),
        factory,
        ...(task.factorySource ? { factorySource: task.factorySource } : {}),
      },
      {
        deferWake: true,
        ...(params.finished ? { finished: params.finished } : {}),
        save: (record, message) => position.save({ run: { record, message } }),
      },
    );
    return run;
  }

  /** Runs a queued stage when it's its turn. */
  private async executeStage(
    { factory, task, holdLease }: LeasedTask,
    { onInLine }: Pick<Position, "onInLine">,
    run: RunRecord,
  ): Promise<StageRunResult> {
    const finished = this.runEngine.executeStage(run, `blueprint:${task.id}`, {
      factoryOverride: factory,
      beforeStart: holdLease,
    });
    onInLine?.();
    return toStageRunResult(await finished);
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
