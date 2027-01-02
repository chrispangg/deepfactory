import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type {
  ArtifactStore,
  CodeForgeAdapter,
  FactoryResolution,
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
  BlueprintRunRecord,
  BlueprintRunRetry,
  BlueprintRunSessionRecord,
  BlueprintRunStep,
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
import type { InlineSubagentsConfig } from "./in-sandbox-subagents.ts";
import { DEFAULT_COORDINATOR_DEBOUNCE_MS } from "./coordinator-loop.ts";
import {
  DeterministicBlueprintEvaluator,
  type BlueprintEvaluator,
  type TransitionDecision,
} from "./evaluator.ts";
import { saveFactoryVersion } from "./factory-version.ts";
import { pinFactoryResolution } from "./org-factory.ts";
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
  syncBlueprintRunGateAnsweredToTasks,
  syncBlueprintRunGateOpenedToTasks,
  syncBlueprintRunFinishedToTasks,
  type TaskUpdatedCallback,
} from "./task-run-sync.ts";
import type { RepoFactories } from "./repo-factories.ts";
import { assertRepoStart } from "./repo-spec.ts";
import { ScorerEngine } from "./scorer-engine.ts";
import { describeReachedLimit, TASK_LIMIT_REACHED, type TaskUsage } from "./task-limit.ts";
import {
  buildForemanDecisionPrompt,
  buildForemanIntakePrompt,
  gatesForDecision,
  listBlueprintStages,
  parseForemanAction,
  questionsForDecision,
  readForemanActionFromRun,
  stageAllowsEnd,
  type ForemanAction,
  type ForemanConsultant,
  type ForemanDecisionContext,
} from "./foreman.ts";
import {
  findRootSession,
  isSessionBusy,
  makeTaskSession,
  reconcileTaskSessions,
} from "./task-sessions.ts";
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
  /** Inline subagent limits used when this orchestrator constructs its own run engine. */
  inlineSubagents?: InlineSubagentsConfig;
  /** Optional default harness override (e.g. "mock" for local dry-runs). */
  forceHarnessType?: string;
  evaluator?: BlueprintEvaluator;
  /**
   * How a Blueprint's transitions and gates are decided. `agent` (default) runs the factory's
   * foreman worker as the coordinator; `rules` uses the evaluator as before. Mock agents and
   * `forceHarnessType: "mock"` automatically use `rules`.
   */
  blueprintForeman?: "agent" | "rules";
  /** Injected foreman for tests; its presence uses `agent` mode. */
  foreman?: ForemanConsultant;
  /** Most foreman turns one task may take before decisions fall back to the evaluator. */
  maxForemanTurns?: number;
  scorerEngine?: ScorerEngine;
  notifiers?: GateNotifier[];
  onEvent?: (blueprintRunId: string, event: NormalizedEvent, meta: { runId?: string; stageName?: string }) => void;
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
  onTaskUpdated?: TaskUpdatedCallback;
  /** @deprecated Use `onTaskUpdated`. */
  onProjectTaskUpdated?: TaskUpdatedCallback;
}

export interface StartTaskRequest {
  prompt: string;
  /** Optional Factory ID owning this Blueprint Run. */
  factoryId?: string;
  /** Optional board Task ID linked to this Blueprint Run for automatic status/PR syncing. */
  taskId?: string;
  /** @deprecated Legacy alias for `taskId`. */
  projectTaskId?: string;
  /** Validated Factory Library images from the board Task. */
  attachments?: BlueprintRunRecord["attachments"];
  /** Link and announce a new board Task before this Blueprint can execute. */
  publishTaskCreation?: (run: BlueprintRunRecord) => Promise<void>;
  /** Optional explicit normalized Factory Library paths stage runs are permitted to write. */
  allowedWritePaths?: string[];
  triggerSource?: string;
  triggerPayload?: Record<string, unknown>;
  startStage?: string;
  gitSha?: string;
  /** The repo the factory came from, unless it's the server's own. Its commit takes the place of `gitSha`. */
  definitionSource?: FactorySource;
  /** Source files captured for `factory` when starting from a repo factory. */
  factoryFiles?: FactorySourceFile[];
  /** Which Factory definition was chosen and why; pinned with the snapshot. */
  factoryResolution?: FactoryResolution;
  /** Optional repository context hydrated across every Blueprint stage run. */
  repo?: RunRepoSpec;
  /** What this task may use, where that differs from the server's limits. */
  budget?: TaskBudget;
}

export interface RunTaskOutcome {
  task: BlueprintRunRecord;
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

/** What the foreman decided at a leave-stage point. */
type ForemanLeaveResult =
  | { gate: GateRecord; isNew: boolean }
  | { transition: TransitionDecision; feedback?: string }
  | { fallback: true };

/**
 * A point the task is at. There's one, and one more for each stage while several run at the same
 * time.
 */
interface Position {
  scopeStack: ScopeFrame[];
  /** The parallel stage this position is in. */
  branch?: ParallelBranch & { startRunId: string | null; startSnapshotKey?: string; parentSessionId?: string };
  /** Saves a step along with this position, or throws `TaskReleasedError`. */
  save: (step?: PositionStep) => Promise<void>;
  /** Called once the position's stage is in line for its place on this server. */
  onInLine?: () => void;
}

interface PositionStep {
  task?: Omit<BlueprintRunStep["task"], "scopeStack">;
  run?: BlueprintRunStep["run"];
  gate?: BlueprintRunStep["gate"];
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
  task: BlueprintRunRecord;
  /** Renews the lease. Throws `TaskReleasedError` if this server may not work on the task any more. */
  holdLease: () => Promise<void>;
  /** Like `holdLease`, but fine while this server stops, for what has to be finished first. */
  holdLeaseToFinish: () => Promise<void>;
  /**
   * Saves the next step in one transaction, or throws `TaskReleasedError`. `prepare` is called when
   * it's this step's turn, because parallel stages save theirs in the same task.
   */
  commit: (prepare: () => Pick<BlueprintRunStep, "task" | "run" | "gate">) => Promise<void>;
  /** Stages since the last approval. */
  steps: number;
  /** Foreman turns taken while working on this task. */
  foremanTurns?: number;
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
  reopen?: BlueprintRunRetry["reopen"];
  waits?: boolean;
  push?: BlueprintRunRetry["push"];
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
function adviseOnLimit(task: BlueprintRunRecord, action: string): string {
  return task.definitionSource ? "" : ` To go on, ${action} with a higher limit.`;
}

function toTaskStep(
  scopeStack: ScopeFrame[],
  { task, ...rest }: PositionStep = {},
): Pick<BlueprintRunStep, "task" | "run" | "gate"> {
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

/** A run that runs a Blueprint stage (or merges stages that ran at the same time). */
function isStageOrMergeRun(run: RunRecord): boolean {
  return run.stageName !== undefined || readMergedRunIds(run).length > 0;
}

/** The long-lived foreman conversation run of a Blueprint task; it is not a stage run. */
function isForemanRun(run: RunRecord): boolean {
  return !isStageOrMergeRun(run);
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
  task: BlueprintRunRecord,
  stage: ResolvedBlueprintStage,
  spec: BlueprintGate,
  { runId, checkpointKey }: StageRunResult,
  kind?: GateRecord["kind"],
): GateRecord {
  return {
    id: `gate-${randomUUID().slice(0, 8)}`,
    blueprintRunId: task.id,
    runId,
    stageName: stage.name,
    gateName: spec.name,
    ...(kind ? { kind } : {}),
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

function extractTaskRepoSpec(task: BlueprintRunRecord): RunRepoSpec | undefined {
  const raw = task.triggerPayload?._repo;
  if (!raw || typeof raw !== "object") return undefined;
  return raw as RunRepoSpec;
}

/** The task opens a pull request itself, once every stage has finished. */
function withoutPullRequest(repo: RunRepoSpec | undefined): RunRepoSpec | undefined {
  return repo && { ...repo, autoCreatePr: false };
}

interface StageParams {
  worker: ResolvedWorker;
  scopePath: string[];
  stageName?: string;
  prompt: string;
  /** The task session this run joins. */
  sessionId?: string;
  resumeSessionId?: string;
  restoreCheckpointKey?: string;
  /**
   * The session's own snapshot, whose session files are restored on top of `restoreCheckpointKey`
   * when that one comes from another worker's stage (so the conversation can be resumed).
   */
  sessionSnapshotKey?: string;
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
  private readonly foremanConsultant?: ForemanConsultant;
  private readonly blueprintForeman?: "agent" | "rules";
  private readonly maxForemanTurns: number;
  private readonly forceHarnessType?: string;
  private readonly leases = new Set<{ blueprintRunId: string; owner: string }>();
  private readonly pushes = new Set<Promise<void>>();
  private coordinatorWakeCallback?: (factoryId: string, delayMs: number) => void;
  private onTaskUpdated?: TaskUpdatedCallback;
  private stopped = false;

  constructor(options: OrchestratorOptions) {
    this.stateStore = options.stateStore;
    this.evaluator = options.evaluator ?? new DeterministicBlueprintEvaluator();
    this.scorerEngine = options.scorerEngine ?? new ScorerEngine({ stateStore: options.stateStore });
    this.notifiers = options.notifiers ?? [];
    this.onEvent = options.onEvent;
    this.onTaskUpdated = options.onTaskUpdated ?? options.onProjectTaskUpdated;
    this.maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
    this.leaseTtlMs = options.leaseTtlMs ?? 60_000;
    this.coordinatorDebounceMs = Math.max(0, options.coordinatorDebounceMs ?? DEFAULT_COORDINATOR_DEBOUNCE_MS);
    this.maxStageRestarts = options.maxStageRestarts ?? 1;
    this.foremanConsultant = options.foreman;
    this.blueprintForeman = options.blueprintForeman;
    this.maxForemanTurns = options.maxForemanTurns ?? 50;
    this.forceHarnessType = options.forceHarnessType;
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
        ...(options.inlineSubagents ? { inlineSubagents: options.inlineSubagents } : {}),
        onRunEvent: (runId, event, meta) => {
          if (meta.blueprintRunId) {
            this.onEvent?.(meta.blueprintRunId, event, {
              runId,
              ...(meta.stageName ? { stageName: meta.stageName } : {}),
            });
          }
        },
      });
  }

  async startTask(factory: CompiledFactory, req: StartTaskRequest): Promise<BlueprintRunRecord> {
    assertRepoStart(req.repo);
    const now = new Date().toISOString();
    const snapshotId = await saveFactoryVersion(
      this.stateStore,
      factory,
      req.definitionSource?.commit ?? req.gitSha,
      req.factoryFiles,
    );
    const factoryResolution = pinFactoryResolution(req.factoryResolution, snapshotId);

    const blueprintRunId = `task-${randomUUID().slice(0, 8)}`;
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
        const entryStage = await this.chooseStart({ ...req, id: blueprintRunId }, "start", blueprint.start, "");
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

    const taskId = req.taskId ?? req.projectTaskId;
    const triggerPayload =
      req.repo || req.triggerPayload || taskId || allowedWritePaths
        ? {
            ...(req.triggerPayload ?? {}),
            ...(taskId ? { _taskId: taskId, _projectTaskId: taskId } : {}),
            ...(allowedWritePaths && allowedWritePaths.length > 0
              ? { _allowedWritePaths: allowedWritePaths }
              : {}),
            ...(req.repo
              ? {
                  _repo: {
                    ...req.repo,
                    workingBranch: req.repo.workingBranch ?? `deepfactory/${blueprintRunId}`,
                  },
                }
              : {}),
          }
        : undefined;

    const task: Omit<BlueprintRunRecord, "version"> = {
      id: blueprintRunId,
      snapshotId,
      ...(req.factoryId ? { factoryId: req.factoryId } : {}),
      ...(req.definitionSource ? { definitionSource: req.definitionSource } : {}),
      ...(factoryResolution ? { factoryResolution } : {}),
      triggerSource: req.triggerSource ?? "cli",
      ...(triggerPayload ? { triggerPayload } : {}),
      prompt: req.prompt,
      ...(req.attachments?.length ? { attachments: req.attachments } : {}),
      status: "queued",
      scopeStack,
      ...(req.budget ? { budget: req.budget } : {}),
      createdAt: now,
      updatedAt: now,
    };

    const publish = req.publishTaskCreation;
    if (!publish) {
      await this.stateStore.createBlueprintRun(task);
      await this.prepareBlueprintIntake(factory, task);
      return { ...task, version: 0 };
    }

    // Recovery runs on other servers, including during a slow Task link. Reserve the Run in
    // the same write that makes it visible and renew it only while this request is alive.
    const owner = `before-link:${randomUUID()}`;
    await this.stateStore.createBlueprintRun(task, {
      owner,
      expiresAt: new Date(Date.now() + this.leaseTtlMs).toISOString(),
    });
    const heartbeat = setInterval(() => {
      void this.stateStore.renewBlueprintRunLease(blueprintRunId, owner, this.leaseTtlMs).catch(() => {});
    }, this.leaseTtlMs / 3);
    try {
      await this.prepareBlueprintIntake(factory, task, owner).catch((err) => {
        // A stop can win the foreman insert. Still announce the linked, cancelled Run.
        if (!(err instanceof TaskReleasedError)) throw err;
      });
      const { awaitingTaskCreation: _, ...created } = (await this.stateStore.getBlueprintRun(blueprintRunId))!;
      await publish(created);
      if (await this.stateStore.releaseBlueprintRunStart(blueprintRunId, owner)) return created;
      return (await this.stateStore.getBlueprintRun(blueprintRunId))!;
    } catch (err) {
      // If the store is offline, recovery will cancel the abandoned start after expiry.
      await this.cancelUnpublishedStart(blueprintRunId, owner).catch(() => {});
      throw err;
    } finally {
      clearInterval(heartbeat);
    }
  }

  private async prepareBlueprintIntake(
    factory: CompiledFactory,
    task: Omit<BlueprintRunRecord, "version">,
    startOwner?: string,
  ): Promise<void> {
    const foreman = factory.foreman || factory.blueprint?.worker;
    const root = await this.ensureRootSession(task.id, foreman || "foreman");
    if (!factory.blueprint) return;
    task.scopeStack = task.scopeStack.map((frame, index) =>
      index === 0 ? { ...frame, sessionId: root.id } : frame,
    );
    await this.stateStore.updateBlueprintRun(task.id, { scopeStack: task.scopeStack });

    // The agent foreman keeps one conversation from intake through the final stage.
    const worker = foreman ? factory.workers?.[foreman] : undefined;
    if (!worker || this.foremanModeFor(factory) !== "agent" || this.foremanConsultant) return;
    const { run } = await this.runEngine.enqueueRun(
      {
        prompt: buildForemanIntakePrompt(factory.name, task.id, task.prompt),
        title: `[Factory Foreman] ${task.prompt.slice(0, 56)}`,
        worker: worker.name,
        blueprintRunId: task.id,
        sessionId: root.id,
        triggerSource: task.triggerSource || "blueprint",
        factory,
        ...(task.definitionSource ? { definitionSource: task.definitionSource } : {}),
        ...(task.factoryResolution ? { factoryResolution: task.factoryResolution } : {}),
      },
      {
        deferWake: true,
        // A late foreman on a cancelled Blueprint would be eligible for a standalone worker.
        // Check the start lease and save the Run and its message in one transaction.
        save: startOwner
          ? async (record, message) => {
              const saved = await this.stateStore.commitBlueprintRunStep({
                blueprintRunId: task.id,
                leaseOwner: startOwner,
                version: 0,
                task: {},
                run: { record, message },
              });
              if (!saved) throw new TaskReleasedError();
            }
          : undefined,
      },
    );
    await this.stateStore.updateSession(root.id, { primaryRunId: run.id, latestRunId: run.id });
  }

  /** No stage can have started. Avoid synchronizing or waking the board before publication. */
  private async cancelUnpublishedStart(id: string, owner: string): Promise<void> {
    const runs = await this.stateStore.stopBlueprintRun(id, new Date().toISOString(), owner);
    for (const run of runs ?? []) this.runEngine.announceRun(run);
  }

  async respondToGate(
    gateId: string,
    response: { answer: string; note?: string; answeredBy?: string },
  ): Promise<GateRecord> {
    const gate = await this.stateStore.getGate(gateId);
    if (!gate) throw new Error(`Gate '${gateId}' not found.`);
    if (gate.status !== "open") throw describeClosedGate(gate);

    const task = await this.stateStore.getBlueprintRun(gate.blueprintRunId);
    if (!task) throw new Error(`Task '${gate.blueprintRunId}' for gate '${gateId}' not found.`);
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
      gate.blueprintRunId,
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
    if (task.factoryId) {
      try {
        await syncBlueprintRunGateAnsweredToTasks(this.stateStore, task, this.onTaskUpdated);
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
   * Records an action a foreman agent called through its control tools. The action is validated
   * against the task's current stage; the orchestrator reads it when the foreman turn ends.
   */
  async recordForemanAction(
    runId: string,
    input: unknown,
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    const run = await this.stateStore.getRun(runId);
    if (!run?.blueprintRunId) return { ok: false, error: "This run isn't a task Factory Foreman run." };
    const root = findRootSession(await this.stateStore.listSessionsForBlueprintRun(run.blueprintRunId));
    if (!root || root.primaryRunId !== run.id) {
      return { ok: false, error: "Only the task's Factory Foreman run can decide or ask." };
    }
    const task = await this.stateStore.getBlueprintRun(run.blueprintRunId);
    if (!task) return { ok: false, error: "Task not found." };
    if (!["queued", "running", "waiting_on_gate"].includes(task.status)) {
      return { ok: false, error: `Task '${task.id}' has ended (${task.status}).` };
    }
    const action = parseForemanAction(input);
    if (!action) {
      return { ok: false, error: "Unrecognised Factory Foreman action. Use decide, open_gate, ask_user, message_worker or finish." };
    }
    const snapshot = await this.stateStore.getSnapshot(task.snapshotId);
    const blueprint = snapshot?.compiledIr.blueprint;
    const frame = task.scopeStack.at(-1);
    if (blueprint && frame) {
      const stage = resolveStageAtScope(blueprint, frame.scopePath, frame.currentStage);
      if (stage) {
        const allowed = stage.to.map((edge) => edge.stage);
        if (action.kind === "decide") {
          const canEnd = stage.to.length === 0 || allowed.includes("end");
          const valid = action.nextStage === "end" ? canEnd : allowed.includes(action.nextStage);
          if (!valid) {
            return {
              ok: false,
              error: `Stage '${stage.name}' has no outgoing edge to '${action.nextStage}'. Choose one of: ${
                (stage.to.length === 0 ? ["end"] : allowed).join(", ")
              }.`,
            };
          }
        }
        if (action.kind === "gate" && !stage.gates.some((gate) => gate.name === action.gateName)) {
          return {
            ok: false,
            error: `Stage '${stage.name}' has no gate '${action.gateName}'. Gates: ${
              stage.gates.map((gate) => gate.name).join(", ") || "(none)"
            }.`,
          };
        }
        if (action.kind === "finish") {
          const canEnd = stage.to.length === 0 || allowed.includes("end");
          if (!canEnd) {
            return {
              ok: false,
              error: `Stage '${stage.name}' can't end the scope. Choose one of: ${allowed.join(", ")}.`,
            };
          }
        }
        if (action.kind === "decide" || action.kind === "finish") {
          const runs = await this.stateStore.listRunsForBlueprintRun(task.id);
          const stageRun = runs
            .filter(
              (candidate) =>
                candidate.stageName === frame.currentStage &&
                candidate.scopePath.join("/") === frame.scopePath.join("/"),
            )
            .at(-1);
          if (stageRun) {
            const gates = await this.stateStore.listGatesForBlueprintRun(task.id);
            const pendingGate = await this.findPendingGate(
              task,
              stage,
              gates.filter((gate) => gate.runId === stageRun.id),
              await this.describeWork(stageRun),
            );
            if (pendingGate) {
              return {
                ok: false,
                error: `Gate '${pendingGate.name}' on stage '${stage.name}' must be answered first. Open it with open_gate.`,
              };
            }
          }
        }
      }
    }
    await this.stateStore.updateRun(run.id, {
      outputs: { ...(run.outputs ?? {}), foremanAction: action },
    });
    return { ok: true };
  }

  /**
   * Stops a task, with all its runs and their child runs. Throws `TaskConflictError` if it has
   * finished or its pull request is being opened.
   */
  async stopBlueprintRun(blueprintRunId: string): Promise<BlueprintRunRecord> {
    const runs = await this.stateStore.stopBlueprintRun(blueprintRunId, new Date().toISOString());
    const task = await this.stateStore.getBlueprintRun(blueprintRunId);
    if (!task) throw new Error(`Task '${blueprintRunId}' not found.`);
    if (!runs) {
      if (task.status === "cancelled") return task;
      throw new TaskConflictError(
        task.status === "completed" || task.status === "failed"
          ? `Task '${blueprintRunId}' has already ended with status '${task.status}'.`
          : `The pull request of task '${blueprintRunId}' is being opened, so it can't be stopped any more.`,
      );
    }
    for (const run of runs) await this.runEngine.haltRun(run);
    // An agent may have started a child run while the stop was being saved.
    for (const run of await this.stateStore.listRunTree(blueprintRunId)) {
      if (run.status === "queued" || run.status === "running") await this.runEngine.cancelRun(run.id);
    }
    // Synchronizing before publication would add the link and send an update before creation.
    if (!task.awaitingTaskCreation) await this.notifyWorkspaceTaskFinished(blueprintRunId, "cancelled");
    return task;
  }

  setCoordinatorWakeCallback(fn: ((factoryId: string, delayMs: number) => void) | undefined): void {
    this.coordinatorWakeCallback = fn;
  }

  setTaskUpdatedCallback(fn: TaskUpdatedCallback | undefined): void {
    this.onTaskUpdated = fn;
  }

  /** @deprecated Use `setTaskUpdatedCallback`. */
  setProjectTaskUpdatedCallback(fn: TaskUpdatedCallback | undefined): void {
    this.setTaskUpdatedCallback(fn);
  }

  /**
   * Puts a failed or stopped task back to work where it ended. Stages that finished don't run again.
   * Call `runUntilBlocked` next. Throws `TaskConflictError` if it can't be retried.
   */
  async retryBlueprintRun(blueprintRunId: string, options: { budget?: TaskBudget } = {}): Promise<BlueprintRunRecord> {
    const task = await this.stateStore.getBlueprintRun(blueprintRunId);
    if (!task) throw new Error(`Task '${blueprintRunId}' not found.`);
    if (task.awaitingTaskCreation) {
      throw new TaskConflictError(
        `Blueprint Run '${blueprintRunId}' cannot be retried before its Task is announced.`,
      );
    }
    const refusal = () =>
      new TaskConflictError(
        `Task '${blueprintRunId}' has status '${task.status}'. Only a failed or stopped task can be retried.`,
      );
    if (!["failed", "cancelled", "waiting_on_gate"].includes(task.status)) throw refusal();
    const snapshot = await this.stateStore.getSnapshot(task.snapshotId);
    if (!snapshot) throw new Error(`Snapshot '${task.snapshotId}' not found.`);
    const runs = await this.stateStore.listRunsForBlueprintRun(blueprintRunId);
    if (runs.some((run) => ["queued", "running", "cancelling"].includes(run.status))) {
      throw new TaskConflictError(
        `A run of task '${blueprintRunId}' is still working or stopping. Try again once it has ended.`,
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
    const retry = { blueprintRunId, version: task.version, budget, retriedAt: new Date().toISOString(), ...plan };
    if (!(await this.stateStore.retryBlueprintRun(retry))) {
      throw new TaskConflictError(`Task '${blueprintRunId}' changed in the meantime. Look at it again first.`);
    }
    const parallelRunIds = task.scopeStack.at(-1)?.parallel?.branches.map((branch) => branch.lastRunId);
    const lastStageRun = runs.filter((run) => !isForemanRun(run)).at(-1);
    for (const { id } of runs.filter((run) => run === lastStageRun || parallelRunIds?.includes(run.id))) {
      // Nobody would collect their work any more.
      await this.runEngine.stopChildRuns(id);
      this.runEngine.announceRun((await this.stateStore.getRun(id))!);
    }
    return (await this.stateStore.getBlueprintRun(blueprintRunId))!;
  }

  /** What a task has used so far, with all its child runs, and the limit that applies to it. */
  async getTaskUsage(
    task: BlueprintRunRecord,
  ): Promise<{ usage: TaskUsage; limit: TaskBudget; reachedLimit?: string }> {
    const { usage, limit } = await this.runEngine.usageLimits.getTaskUsage(task);
    const reachedLimit =
      describeReachedLimit(usage, limit) ?? (await this.runEngine.usageLimits.findReachedDayLimit(task.definitionSource));
    return { usage, limit, ...(reachedLimit ? { reachedLimit } : {}) };
  }

  private async findReachedLimit(task: BlueprintRunRecord): Promise<string | undefined> {
    return (await this.getTaskUsage(task)).reachedLimit;
  }

  /** Works out where a task goes on after it failed or was stopped. */
  private async planRetry(
    factory: CompiledFactory,
    task: BlueprintRunRecord,
    runs: RunRecord[],
  ): Promise<RetryPlan> {
    const stageRuns = factory.blueprint ? runs.filter((run) => !isForemanRun(run)) : runs;
    const lastRun = stageRuns.at(-1);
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
      frame.previousRunId = (await this.findRunBefore(stageRuns, frame))?.id ?? null;
    }
    const gates = await this.stateStore.listGatesForBlueprintRun(task.id);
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
  async runUntilBlocked(blueprintRunId: string): Promise<RunTaskOutcome> {
    const owner = `orchestrator-${randomUUID().slice(0, 8)}`;
    if (!(await this.stateStore.getBlueprintRun(blueprintRunId))) throw new Error(`Task '${blueprintRunId}' not found.`);
    if (this.stopped || !(await this.stateStore.leaseBlueprintRun(blueprintRunId, owner, this.leaseTtlMs))) {
      return this.getOutcome(blueprintRunId);
    }
    return this.runLeasedTask(blueprintRunId, owner);
  }

  /** Takes over one task that a stopped server left behind. Returns null if there is none. */
  async recoverNextTask(): Promise<{ blueprintRunId: string; outcome: Promise<RunTaskOutcome> } | null> {
    if (this.stopped) return null;
    const owner = `orchestrator-${randomUUID().slice(0, 8)}`;
    const task = await this.stateStore.claimNextRunnableBlueprintRun(owner, this.leaseTtlMs);
    if (!task) return null;
    if (task.awaitingTaskCreation) {
      await this.cancelUnpublishedStart(task.id, owner);
      return { blueprintRunId: task.id, outcome: this.getOutcome(task.id) };
    }
    return { blueprintRunId: task.id, outcome: this.runLeasedTask(task.id, owner) };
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
      const task = run.blueprintRunId ? await this.stateStore.getBlueprintRun(run.blueprintRunId) : undefined;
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
      ...[...this.leases].map(({ blueprintRunId, owner }) => this.stateStore.renewBlueprintRunLease(blueprintRunId, owner, 0)),
      this.runEngine.releaseRuns(),
    ]);
  }

  private async getOutcome(blueprintRunId: string): Promise<RunTaskOutcome> {
    const task = (await this.stateStore.getBlueprintRun(blueprintRunId))!;
    const gates = await this.stateStore.listGatesForBlueprintRun(blueprintRunId);
    const openGates = gates.filter((gate) => gate.status === "open");
    const scores = await this.stateStore.listScoresForBlueprintRun(blueprintRunId);
    const missingScores = await this.stateStore.listMissingScores({ blueprintRunId });
    return { task, ...(openGates[0] ? { openGate: openGates[0] } : {}), openGates, scores, missingScores };
  }

  private async runLeasedTask(blueprintRunId: string, owner: string): Promise<RunTaskOutcome> {
    const lease = { blueprintRunId, owner };
    const holdLeaseToFinish = async () => {
      if (!(await this.stateStore.renewBlueprintRunLease(blueprintRunId, owner, this.leaseTtlMs))) {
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
      await this.advanceTask(blueprintRunId, owner, { holdLease, holdLeaseToFinish });
      return this.getOutcome(blueprintRunId);
    } catch (err) {
      if (err instanceof TaskReleasedError) return this.getOutcome(blueprintRunId);
      const reason = err instanceof Error ? err.message : String(err);
      if (!(await this.failTask(blueprintRunId, owner, `This task couldn't carry on: ${reason}`))) throw err;
      return this.getOutcome(blueprintRunId);
    } finally {
      clearInterval(heartbeat);
      this.leases.delete(lease);
    }
  }

  /** Fails a task for a reason that none of its runs has. Returns false if it wasn't running. */
  private async failTask(blueprintRunId: string, leaseOwner: string, reason: string): Promise<boolean> {
    const task = await this.stateStore.getBlueprintRun(blueprintRunId);
    if (task?.status !== "running") return false;
    const message = new SecretRedactor().redactString(reason);
    const runs = await this.stateStore.listRunsForBlueprintRun(blueprintRunId);
    const lastRun = runs.filter((run) => !isForemanRun(run)).at(-1) ?? runs.at(-1);
    // Once the task has ended, a queued run of it would count as a reply and start after all.
    for (const run of runs) if (run.status === "queued") await this.runEngine.cancelRun(run.id);
    const { version } = task;
    const patch = { status: "failed", errorMessage: message } as const;
    // Someone else has it by now, or stopped it.
    if (!(await this.stateStore.commitBlueprintRunStep({ blueprintRunId, leaseOwner, version, task: patch }))) return true;
    await this.emitEvent(
      blueprintRunId,
      { kind: "error", code: "TASK_FAILED", message, fatal: true },
      lastRun ? { runId: lastRun.id, stageName: lastRun.stageName } : {},
    );
    await this.notifyWorkspaceTaskFinished(blueprintRunId, "failed", message);
    return true;
  }

  /** Whether the task's latest run is for its current visit to the stage, not an earlier one. */
  private async belongsToCurrentStage(run: RunRecord, frame: ScopeFrame): Promise<boolean> {
    if (isForemanRun(run)) return false;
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
    const session = run.sessionId ? await this.stateStore.getSession(run.sessionId) : null;
    return this.startStage(leased, position, {
      worker: factory.workers[run.workerName]!,
      scopePath: run.scopePath,
      stageName: run.stageName,
      prompt: plan.prompt,
      ...(run.sessionId ? { sessionId: run.sessionId } : {}),
      resumeSessionId: run.harnessSessionId ?? session?.harnessSessionId,
      restoreCheckpointKey: run.workspaceSnapshotKey ?? session?.latestSnapshotKey,
      ...(startSnapshotKeys ? { startSnapshotKeys } : {}),
      ...(mergedRunIds.length > 0 ? { mergedRunIds } : {}),
      // Earlier versions let the last stage of a group open the pull request itself.
      repo:
        factory.blueprint && run.repoSpec ? { ...run.repoSpec, autoCreatePr: false } : run.repoSpec,
    });
  }

  /** Works on a task until it ends or waits for an approval. */
  private async advanceTask(
    blueprintRunId: string,
    leaseOwner: string,
    { holdLease, holdLeaseToFinish }: Pick<LeasedTask, "holdLease" | "holdLeaseToFinish">,
  ): Promise<void> {
    const task = (await this.stateStore.getBlueprintRun(blueprintRunId))!;

    const snapshot = await this.stateStore.getSnapshot(task.snapshotId);
    if (!snapshot) throw new Error(`Snapshot '${task.snapshotId}' not found.`);
    const factory = snapshot.compiledIr;

    let { version } = task;
    const commitNow: LeasedTask["commit"] = async (prepare) => {
      await holdLease();
      if (!(await this.stateStore.commitBlueprintRunStep({ blueprintRunId, leaseOwner, version, ...prepare() }))) {
        throw new TaskReleasedError();
      }
      version += 1;
    };
    const commitInOrder = createQueue();
    const commit: LeasedTask["commit"] = (prepare) => commitInOrder(() => commitNow(prepare));
    const leased: LeasedTask = { factory, task, holdLease, holdLeaseToFinish, commit, steps: 0 };
    leased.foremanTurns = await this.countForemanTurns(blueprintRunId);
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
    } while (stop.reason === "approval" && (await this.stateStore.getBlueprintRun(blueprintRunId))?.status === "running");
    if (stop.reason === "approval") return;

    const fail = async (errorMessage?: string) => {
      await position.save({ task: { status: "failed", ...(errorMessage ? { errorMessage } : {}) } });
      await this.notifyWorkspaceTaskFinished(blueprintRunId, "failed", errorMessage);
    };
    if (stop.reason === "failed") return fail(stop.problem);
    if (factory.blueprint && stop.runId) {
      if (task.scopeStack.length > 0) await position.save();
      const problem = await this.openPullRequest(leased, stop.runId);
      if (problem) return fail(problem);
    }
    position.scopeStack = [];
    await position.save({ task: { status: "completed" } });
    await this.scorerEngine.scoreCompletedTask(factory, blueprintRunId);
    await this.notifyWorkspaceTaskFinished(blueprintRunId, "completed");
  }

  private async runPosition(leased: LeasedTask, position: Position): Promise<Stop> {
    return leased.factory.blueprint
      ? this.runStages(leased, leased.factory.blueprint, position)
      : this.runForeman(leased, position);
  }

  /** Runs a task of a factory without a Blueprint. */
  private async runForeman(leased: LeasedTask, position: Position): Promise<Stop> {
    const { factory, task } = leased;
    const retriedRunId = position.scopeStack.at(-1)?.retriedRunId;
    const root = await this.ensureRootSession(task.id, factory.foreman || factory.blueprint?.worker || "foreman");
    const runs = await this.stateStore.listRunsForBlueprintRun(task.id);
    const latestRun = runs.at(-1);
    let sessionId: string | undefined;
    let resumeSessionId: string | undefined;
    let restoreCheckpointKey: string | undefined;
    if (!(latestRun && latestRun.id !== retriedRunId)) {
      sessionId = latestRun?.sessionId ? latestRun.sessionId : root.id;
      const session = await this.stateStore.getSession(sessionId);
      resumeSessionId = session?.harnessSessionId;
      restoreCheckpointKey = session?.latestSnapshotKey;
    }
    const { runId, succeeded } =
      latestRun && latestRun.id !== retriedRunId
        ? await this.settleEarlierRun(leased, position, latestRun, runs)
        : await this.startStage(leased, position, {
            worker: factory.workers[factory.foreman]!,
            scopePath: [],
            stageName: undefined,
            prompt: await this.addRetryNote(task.prompt, retriedRunId),
            sessionId,
            resumeSessionId,
            restoreCheckpointKey,
            repo: extractTaskRepoSpec(task),
          });
    if (latestRun && latestRun.id !== retriedRunId) await this.touchSessionForRun(latestRun);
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
      this.stateStore.listGatesForBlueprintRun(task.id),
      this.stateStore.listRunsForBlueprintRun(task.id),
    ]);
    const findRun = (id: string | null | undefined) => allRuns.find((run) => run.id === id);
    const stageRuns = allRuns.filter((run) => !isForemanRun(run));
    if (!branch) leased.steps = this.countSteps(task, position, allRuns, allGates);

    // The latest run may be waiting for its gate or transition, or have been cut short by a restart
    const current = position.scopeStack.at(-1);
    const latestRun = branch
      ? findRun(branch.lastRunId ?? branch.startRunId)
      : current?.parallel
        ? findRun(current.parallel.startRunId)
        : stageRuns.at(-1);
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
        const groupWorker = factory.workers[stage.worker]!;
        const scopeSession = await this.sessionForStage(leased, top, groupWorker);
        scopeStack.push({
          scopePath: [...top.scopePath, stage.name],
          currentStage: entry,
          scopeWorker: stage.worker,
          sessionId: scopeSession.id,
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

        const sameWorkerAsFrame = top.scopeWorker === worker.name;
        const session = await this.sessionForStage(
          leased,
          top,
          worker,
          position.branch
            ? {
                isBranch: true,
                ...(position.branch.parentSessionId
                  ? { branchParentSessionId: position.branch.parentSessionId }
                  : {}),
              }
            : {},
        );
        if (sameWorkerAsFrame || position.branch) top.sessionId = session.id;
        const resumeSessionId = session.harnessSessionId;
        const taskRepo = extractTaskRepoSpec(task);
        // Carry git workspace snapshots across all stages of a repo-backed task;
        // otherwise resume the session's own snapshot bundle
        const restoreCheckpointKey = taskRepo
          ? (latestWorkspaceSnapshotKey ?? session.latestSnapshotKey)
          : session.latestSnapshotKey;
        // A stage another worker ran holds only that worker's session files, so a worker that
        // continues its own conversation gets them from the session's own snapshot.
        const sessionSnapshotKey =
          taskRepo &&
          latestWorkspaceSnapshotKey &&
          session.latestSnapshotKey &&
          session.latestSnapshotKey !== restoreCheckpointKey
            ? session.latestSnapshotKey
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
          sessionId: session.id,
          resumeSessionId,
          restoreCheckpointKey,
          ...(sessionSnapshotKey ? { sessionSnapshotKey } : {}),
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

      await this.touchSessionForRun(run);

      const left = await this.leaveStage({
        leased,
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
  private countSteps(task: BlueprintRunRecord, position: Position, runs: RunRecord[], gates: GateRecord[]): number {
    const branches = position.scopeStack.at(-1)?.parallel?.branches;
    const latestRunIds = branches?.map(({ lastRunId }) => lastRunId) ?? [runs.at(-1)?.id];
    const answeredRunIds = new Set(gates.filter((g) => g.status === "answered").map((g) => g.runId));
    let steps = 0;
    for (const run of runs) {
      if (isForemanRun(run)) continue;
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
        branch: {
          ...branch,
          startRunId: parallel.startRunId,
          startSnapshotKey: parallel.startSnapshotKey,
          ...(parallel.sessionId ? { parentSessionId: parallel.sessionId } : {}),
        },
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
      const gates = await this.stateStore.listGatesForBlueprintRun(task.id);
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

    const runs = await this.stateStore.listRunsForBlueprintRun(task.id);
    const earlierRun = runs.find((run) => run.id === parallel.mergeRunId);
    if (earlierRun && earlierRun.id !== top.retriedRunId) {
      return this.settleEarlierRun(leased, { save }, earlierRun, runs);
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
          .mergeStages({ factory, repo, blueprintRunId: task.id, startSnapshotKey, branches })
          .catch((err) => {
            const names = joinNames(stages.map((stage) => `'${stage}'`));
            throw new StageNotStartedError(
              `${names} have finished and their work is saved, but it couldn't be merged: ${toError(err)} To try again, retry the task.`,
            );
          })
      : undefined;
    const { conflicts = [], leftOut = [] } = merged ?? {};
    const session = top.sessionId ? await this.stateStore.getSession(top.sessionId) : null;
    const params = {
      worker: factory.workers[top.scopeWorker]!,
      scopePath: top.scopePath,
      ...(top.sessionId ? { sessionId: top.sessionId } : {}),
      ...(session?.harnessSessionId ? { resumeSessionId: session.harnessSessionId } : {}),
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
    return this.startStage(leased, { save }, {
      ...params,
      prompt: await this.addRetryNote(prompt, top.retriedRunId),
    });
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
        blueprintRunId: task.id,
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
    task: Pick<BlueprintRunRecord, "id" | "prompt" | "definitionSource" | "budget">,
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
    leased: LeasedTask;
    blueprint: ResolvedBlueprint;
    task: BlueprintRunRecord;
    runResult: StageRunResult;
    summary: string;
    position: Position;
    gates: GateRecord[];
    transitions: StageTransition[];
    holdLease: () => Promise<void>;
  }): Promise<LeaveResult> {
    const { leased, blueprint, task, runResult, summary, position, gates, holdLease } = params;
    const { runId } = runResult;
    let scopeStack = structuredClone(position.scopeStack);
    let nextStage: string | undefined;
    let foremanFeedback: string | undefined;
    const transitions = [...params.transitions];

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
        const declaredAsked = asked.filter((g) => g.kind !== "question");
        const open = asked.find((g) => g.status === "open");
        if (open) return { gate: open, isNew: false };

        const last = declaredAsked.at(-1);
        const isSentBack = last !== undefined && isSendBack(last.responseAnswer ?? "", stage.to);
        let chosen: TransitionDecision | undefined;

        if (this.foremanModeFor(leased.factory) === "agent" && !isSentBack) {
          const handled = await this.foremanLeaveStage(leased, {
            blueprint,
            task,
            stage,
            runResult,
            summary,
            asked,
            position,
            holdLease,
          });
          if ("gate" in handled) return handled;
          if ("transition" in handled) {
            chosen = handled.transition;
            foremanFeedback = handled.feedback;
          }
        }

        if (!chosen && !isSentBack) {
          const next = await this.findNextGate(task, stage, last, summary);
          await holdLease();
          if (next) return { gate: createGate(task, stage, next, runResult), isNew: true };
        }

        if (!chosen) {
          chosen = await this.decideTransition(task, stage, declaredAsked, isSentBack, summary);
          await holdLease();
        }
        transition = { ...chosen, fromStage: stage.name };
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
    return {
      scopeStack,
      nextStage,
      feedback: foremanFeedback ?? this.findFeedback(blueprint, gates, transitions),
    };
  }

  /** Whether Blueprint decisions for this factory are made by the foreman agent or the evaluator. */
  private foremanModeFor(factory: CompiledFactory): "agent" | "rules" {
    if (this.foremanConsultant) return "agent";
    if (this.blueprintForeman) return this.blueprintForeman;
    if (this.forceHarnessType === "mock") return "rules";
    const foremanName = factory.foreman || factory.blueprint?.worker;
    const worker = foremanName ? factory.workers?.[foremanName] : undefined;
    if (!worker) return "rules";
    if (worker.execution.kind === "harness" && worker.execution.harness.type === "mock") return "rules";
    return "agent";
  }

  /**
   * Asks the foreman what happens after this stage. The foreman can pick an outgoing edge, open a
   * gate, ask the user a question, message a worker and hear back, or finish. Invalid replies go
   * back to it; after too many the evaluator decides instead.
   */
  private async foremanLeaveStage(
    leased: LeasedTask,
    params: {
      blueprint: ResolvedBlueprint;
      task: BlueprintRunRecord;
      stage: ResolvedBlueprintStage;
      runResult: StageRunResult;
      summary: string;
      asked: GateRecord[];
      position: Position;
      holdLease: () => Promise<void>;
    },
  ): Promise<ForemanLeaveResult> {
    const { task, stage } = params;
    const history: string[] = [];
    const invalidBudget = 3;

    while (history.filter((line) => line.startsWith("Invalid")).length < invalidBudget) {
      if ((leased.foremanTurns ?? 0) >= this.maxForemanTurns) return { fallback: true };
      leased.foremanTurns = (leased.foremanTurns ?? 0) + 1;
      const ctx = await this.buildForemanContext(leased, params, history);
      await params.holdLease();
      const action = this.foremanConsultant
        ? await this.foremanConsultant.consult(ctx, {})
        : await this.consultForemanAgent(leased, ctx);
      if (!action) {
        history.push(
          "Invalid reply: no foreman action was given. Use exactly one control tool call " +
            "(decide, open_gate, ask_user, message_worker, finish).",
        );
        continue;
      }
      if (action.kind === "decide") {
        const allowed = new Set(stage.to.map((edge) => edge.stage));
        const canEnd = stage.to.length === 0 || allowed.has("end");
        const ok = action.nextStage === "end" ? canEnd : allowed.has(action.nextStage);
        if (!ok) {
          const choices = [...allowed];
          if (stage.to.length === 0) choices.push("end");
          history.push(
            `Invalid reply: stage '${action.nextStage}' is not an outgoing edge of '${stage.name}'. ` +
              `Choose one of: ${choices.map((name) => `'${name}'`).join(", ")}.`,
          );
          continue;
        }
        const pendingGate = await this.findPendingGate(task, stage, params.asked, params.summary);
        if (pendingGate) {
          history.push(
            `Invalid reply: gate '${pendingGate.name}' on stage '${stage.name}' must be answered first. ` +
              "Open it with open_gate before deciding.",
          );
          continue;
        }
        return {
          transition: { nextStage: action.nextStage, reason: action.reason },
          ...(action.note ? { feedback: action.note } : {}),
        };
      }
      if (action.kind === "gate") {
        const declared = stage.gates.find((gate) => gate.name === action.gateName);
        if (!declared) {
          history.push(
            `Invalid reply: stage '${stage.name}' has no gate '${action.gateName}'. ` +
              `Gates here: ${stage.gates.map((gate) => `'${gate.name}'`).join(", ") || "(none)"}.`,
          );
          continue;
        }
        const alreadyAnswered = [...params.asked]
          .reverse()
          .some((gate) => gate.gateName === declared.name && gate.status !== "open" && gate.kind !== "question");
        if (alreadyAnswered) {
          history.push(`Invalid reply: gate '${declared.name}' was already answered for this visit.`);
          continue;
        }
        return { gate: createGate(task, stage, declared, params.runResult, "gate"), isNew: true };
      }
      if (action.kind === "question") {
        const questionGate = createGate(
          task,
          stage,
          { name: "question", prompt: action.question, outputs: "A clear answer to the foreman's question." },
          params.runResult,
          "question",
        );
        return { gate: questionGate, isNew: true };
      }
      if (action.kind === "message") {
        const reply = await this.messageWorkerSession(leased, action);
        history.push(
          reply ??
            "Invalid reply: no worker session matched that message; name an existing worker or session.",
        );
        continue;
      }
      // finish
      const canEnd = stage.to.length === 0 || stage.to.some((edge) => edge.stage === "end");
      if (!canEnd) {
        history.push(
          `Invalid reply: stage '${stage.name}' can't end the scope. Choose one of: ` +
            stage.to.map((edge) => `'${edge.stage}'`).join(", ") +
            ".",
        );
        continue;
      }
      const pendingGate = await this.findPendingGate(task, stage, params.asked, params.summary);
      if (pendingGate) {
        history.push(
          `Invalid reply: gate '${pendingGate.name}' on stage '${stage.name}' must be answered first. ` +
            "Open it with open_gate before finishing.",
        );
        continue;
      }
      return { transition: { nextStage: "end", reason: action.summary } };
    }
    return { fallback: true };
  }

  private async buildForemanContext(
    leased: LeasedTask,
    params: {
      blueprint: ResolvedBlueprint;
      task: BlueprintRunRecord;
      stage: ResolvedBlueprintStage;
      summary: string;
      asked: GateRecord[];
    },
    history: string[],
  ): Promise<ForemanDecisionContext> {
    const { blueprint, task, stage, summary, asked } = params;
    const sessions = await this.stateStore.listSessionsForBlueprintRun(task.id);
    const root = findRootSession(sessions);
    let workerMessages: string[] = [];
    if (root?.primaryRunId) {
      const mailbox = await this.stateStore.listMailboxMessages(root.primaryRunId);
      const unread = mailbox.filter((message) => message.toRunId === root.primaryRunId && !message.readAt);
      workerMessages = unread.map((message) => `[${message.kind}] ${message.body}`);
      const now = new Date().toISOString();
      for (const message of unread) await this.stateStore.markMailboxRead(message.id, now);
    }
    return {
      blueprintRunId: task.id,
      taskPrompt: task.prompt,
      factoryName: leased.factory.name,
      stageName: stage.name,
      ...(stage.description ? { stageDescription: stage.description } : {}),
      stageOutputsSummary: summary,
      edges: stage.to,
      gates: gatesForDecision(stage, asked),
      questions: questionsForDecision(asked),
      blueprintStages: listBlueprintStages(blueprint),
      workerMessages,
      history: [...history],
    };
  }

  /** Sends the foreman's message to a worker's existing conversation and returns what it said. */
  private async messageWorkerSession(
    leased: LeasedTask,
    action: Extract<ForemanAction, { kind: "message" }>,
  ): Promise<string | null> {
    const { task, factory } = leased;
    const sessions = await this.stateStore.listSessionsForBlueprintRun(task.id);
    const session = action.sessionId
      ? sessions.find((candidate) => candidate.id === action.sessionId)
      : sessions.find((candidate) => candidate.workerName === action.worker && !candidate.isRoot);
    if (!session || session.isRoot) return null;
    const target = session.latestRunId ? await this.stateStore.getRun(session.latestRunId) : null;
    if (!target) return null;
    await this.runEngine.submitFollowUp(target.id, { content: action.text, author: "foreman" }, { deferWake: true });
    const requeued = (await this.stateStore.getRun(target.id)) ?? target;
    if (requeued.status === "queued") {
      await this.runEngine.executeStage(requeued, `blueprint:${task.id}`, {
        factoryOverride: factory,
        beforeStart: leased.holdLease,
      });
    }
    const fresh = (await this.stateStore.getRun(target.id)) ?? requeued;
    await this.touchSessionForRun(fresh);
    const reply = typeof fresh.outputs?.summary === "string" ? fresh.outputs.summary : "";
    return `Sent to ${session.workerName} (${session.id}): "${action.text}". Reply: ${reply || "(no summary)"}`;
  }

  /** One foreman agent turn: create the foreman run if needed, wake it with the decision prompt, read its action. */
  private async consultForemanAgent(
    leased: LeasedTask,
    ctx: ForemanDecisionContext,
  ): Promise<ForemanAction | null> {
    const { task, factory } = leased;
    const worker = factory.workers[factory.foreman];
    if (!worker) return null;
    const rootSession = await this.ensureRootSession(task.id, factory.foreman || factory.blueprint?.worker || "foreman");
    let run = rootSession.primaryRunId ? await this.stateStore.getRun(rootSession.primaryRunId) : null;
    const prompt = buildForemanDecisionPrompt(ctx);
    if (!run) {
      const created = await this.runEngine.enqueueRun(
        {
          prompt,
          title: `[Factory Foreman] ${task.prompt.slice(0, 56)}`,
          worker: worker.name,
          blueprintRunId: task.id,
          sessionId: rootSession.id,
          triggerSource: task.triggerSource || "blueprint",
          factory,
          ...(task.definitionSource ? { definitionSource: task.definitionSource } : {}),
          ...(task.factoryResolution ? { factoryResolution: task.factoryResolution } : {}),
        },
        { deferWake: true },
      );
      run = created.run;
      await this.stateStore.updateSession(rootSession.id, { primaryRunId: run.id, latestRunId: run.id });
      // Stage runs started before the foreman run become its children too.
      for (const taskRun of await this.stateStore.listRunsForBlueprintRun(task.id)) {
        if (taskRun.id !== run.id && !taskRun.parentRunId) {
          await this.stateStore.updateRun(taskRun.id, { parentRunId: run.id });
        }
      }
    } else {
      if (run.status === "paused_on_gate") return null;
      await this.runEngine.submitFollowUp(run.id, { content: prompt, author: "orchestrator" }, { deferWake: true });
      run = (await this.stateStore.getRun(run.id)) ?? run;
    }
    const finished = await this.runEngine.executeStage(run, `blueprint:${task.id}`, {
      factoryOverride: factory,
      beforeStart: leased.holdLease,
    });
    const fresh = (await this.stateStore.getRun(finished.id)) ?? finished;
    await this.touchSessionForRun(fresh);
    const action = readForemanActionFromRun(fresh);
    if (fresh.outputs && "foremanAction" in fresh.outputs) {
      const { foremanAction: _drop, ...rest } = fresh.outputs;
      await this.stateStore.updateRun(fresh.id, { outputs: rest });
    }
    return action;
  }

  /** What a person asked for after a run, for a stage that starts from what the run left. */
  private async findFeedbackAfter(blueprint: ResolvedBlueprint, run: RunRecord): Promise<string | undefined> {
    const gates = await this.stateStore.listGatesForBlueprintRun(run.blueprintRunId!);
    // The last of the parallel stages can have been sent on to a stage after them.
    for (const runId of [run.id, ...readMergedRunIds(run).slice(-1)]) {
      const asked = gates.filter((gate) => gate.runId === runId);
      const feedback = this.findFeedback(blueprint, asked, await this.listTransitions(runId));
      if (feedback) return feedback;
    }
    return undefined;
  }

  /** The next declared approval that the Blueprint says must open before this stage can be left. */
  private async findPendingGate(
    task: BlueprintRunRecord,
    stage: ResolvedBlueprintStage,
    asked: GateRecord[],
    stageOutputsSummary: string,
  ): Promise<BlueprintGate | null> {
    const declared = asked.filter((gate) => gate.kind !== "question");
    return this.findNextGate(task, stage, declared.at(-1), stageOutputsSummary);
  }

  /** The stage's next approval to ask for after `last`, leaving out those whose condition isn't met. */
  private async findNextGate(
    task: BlueprintRunRecord,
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
    task: BlueprintRunRecord,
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
    const gate = gates.filter((g) => g.status === "answered" && g.kind !== "question").at(-1);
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
    { factory, task: { id: blueprintRunId } }: LeasedTask,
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
      blueprintRunId,
      {
        kind: "gate_opened",
        gateId: gate.id,
        gateName: gate.gateName,
        prompt: gate.prompt,
        expectedOutputs: gate.expectedOutputs,
      },
      { runId: gate.runId, stageName: gate.stageName },
    );

    const pausedTask = (await this.stateStore.getBlueprintRun(blueprintRunId))!;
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

  private async notifyWorkspaceGateOpened(task: BlueprintRunRecord, gate: GateRecord): Promise<void> {
    if (!task.factoryId) return;
    try {
      await syncBlueprintRunGateOpenedToTasks(this.stateStore, task, gate, this.onTaskUpdated);
    } catch {
      // Never block Blueprint gate creation if project task sync fails.
    }
    const nowMs = Date.now();
    const availableAt = new Date(nowMs + this.coordinatorDebounceMs).toISOString();
    const redactor = new SecretRedactor();
    try {
      const event = await this.stateStore.enqueueCoordinatorEvent({
        factoryId: task.factoryId,
        kind: "blueprint_gate_opened",
        dedupeKey: `gate:${gate.id}:opened`,
        payload: {
          blueprintRunId: task.id,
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
        this.coordinatorWakeCallback?.(task.factoryId, this.coordinatorDebounceMs);
      }
    } catch {
      // Never block Blueprint gate creation if workspace event enqueue fails.
    }
  }

  private async notifyWorkspaceTaskFinished(
    blueprintRunId: string,
    status: "completed" | "failed" | "cancelled",
    errorMessage?: string,
  ): Promise<void> {
    try {
      const task = await this.stateStore.getBlueprintRun(blueprintRunId);
      if (!task?.factoryId) return;
      const runs = await this.stateStore.listRunsForBlueprintRun(task.id);
      try {
        await syncBlueprintRunFinishedToTasks(
          this.stateStore,
          task,
          status,
          runs,
          this.onTaskUpdated,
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
        factoryId: task.factoryId,
        kind: "blueprint_task_finished",
        dedupeKey: `task:${task.id}:${status}:${task.updatedAt}`,
        payload: {
          blueprintRunId: task.id,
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
        this.coordinatorWakeCallback?.(task.factoryId, this.coordinatorDebounceMs);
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

  /** How many turns the task's foreman conversation has taken so far, persisted in its run messages. */
  private async countForemanTurns(blueprintRunId: string): Promise<number> {
    const root = findRootSession(await this.stateStore.listSessionsForBlueprintRun(blueprintRunId));
    if (!root?.primaryRunId) return 0;
    return (await this.stateStore.listRunMessages(root.primaryRunId)).length;
  }

  /**
   * Adopts sessions rebuilt from runs saved before sessions existed: stores the missing sessions
   * and writes each old run's session id, so later stages resume the same conversations.
   */
  private async adoptLegacySessions(blueprintRunId: string, rootWorker: string): Promise<BlueprintRunSessionRecord[]> {
    const [stored, runs] = await Promise.all([
      this.stateStore.listSessionsForBlueprintRun(blueprintRunId),
      this.stateStore.listRunsForBlueprintRun(blueprintRunId),
    ]);
    if (runs.length === 0) return stored;
    if (stored.length > 0 && runs.every((run) => run.sessionId)) return stored;
    const reconciled = reconcileTaskSessions(stored, runs, { blueprintRunId, rootWorker });
    for (const session of reconciled.added) await this.stateStore.createSession(session);
    for (const update of reconciled.updates) await this.stateStore.updateSession(update.id, update.patch);
    for (const [runId, sessionId] of Object.entries(reconciled.sessionByRunId)) {
      const run = runs.find((candidate) => candidate.id === runId);
      if (run && !run.sessionId) await this.stateStore.updateRun(runId, { sessionId });
    }
    return reconciled.sessions;
  }

  /** The task's root session: the foreman's conversation and the work-item thread. */
  private async ensureRootSession(blueprintRunId: string, rootWorker: string): Promise<BlueprintRunSessionRecord> {
    const stored = await this.stateStore.listSessionsForBlueprintRun(blueprintRunId);
    const existing = findRootSession(stored);
    if (existing) {
      // Older runs may still need their session ids when a root session was saved before them.
      const runs = await this.stateStore.listRunsForBlueprintRun(blueprintRunId);
      if (runs.some((run) => !run.sessionId)) {
        return findRootSession(await this.adoptLegacySessions(blueprintRunId, rootWorker)) ?? existing;
      }
      return existing;
    }
    const runs = await this.stateStore.listRunsForBlueprintRun(blueprintRunId);
    if (runs.length > 0) {
      const adopted = await this.adoptLegacySessions(blueprintRunId, rootWorker);
      const adoptedRoot = findRootSession(adopted);
      if (adoptedRoot) return adoptedRoot;
    }
    const session = makeTaskSession({ blueprintRunId, workerName: rootWorker, isRoot: true, scopePath: [] });
    await this.stateStore.createSession(session);
    return session;
  }

  private async createChildSession(
    blueprintRunId: string,
    workerName: string,
    scopePath: string[],
    parentSessionId?: string,
  ): Promise<BlueprintRunSessionRecord> {
    const session = makeTaskSession({
      blueprintRunId,
      workerName,
      scopePath,
      ...(parentSessionId ? { parentSessionId } : {}),
    });
    await this.stateStore.createSession(session);
    return session;
  }

  /**
   * The session a stage run joins. A stage whose worker is the scope's worker runs in the scope's
   * conversation; a different worker reuses its own idle conversation for this task or starts a
   * child one. Parallel branches always start their own child session.
   */
  private async sessionForStage(
    leased: LeasedTask,
    frame: ScopeFrame,
    worker: ResolvedWorker,
    opts: { isBranch?: boolean; branchParentSessionId?: string } = {},
  ): Promise<BlueprintRunSessionRecord> {
    const { task, factory } = leased;
    let sessions = await this.stateStore.listSessionsForBlueprintRun(task.id);
    let root = findRootSession(sessions);
    if (!root) {
      root = await this.ensureRootSession(task.id, factory.foreman || factory.blueprint?.worker || "foreman");
      sessions = await this.stateStore.listSessionsForBlueprintRun(task.id);
    } else {
      const runs = await this.stateStore.listRunsForBlueprintRun(task.id);
      if (runs.some((run) => !run.sessionId)) {
        sessions = await this.adoptLegacySessions(task.id, factory.foreman || factory.blueprint?.worker || "foreman");
        root = findRootSession(sessions) ?? root;
      }
    }

    if (opts.isBranch && !frame.sessionId) {
      return this.createChildSession(
        task.id,
        worker.name,
        frame.scopePath,
        opts.branchParentSessionId ?? root.id,
      );
    }

    if (frame.sessionId) {
      const owned = sessions.find((session) => session.id === frame.sessionId) ??
        (await this.stateStore.getSession(frame.sessionId));
      if (owned && owned.workerName === worker.name) return owned;
    }

    if (worker.name === frame.scopeWorker) {
      if (frame.scopePath.length === 0) return root;
      const existing = sessions.find((session) => !session.isRoot && session.workerName === worker.name);
      if (existing) {
        const runs = await this.stateStore.listRunsForBlueprintRun(task.id);
        if (!isSessionBusy(existing.id, runs)) return existing;
      }
      return this.createChildSession(task.id, worker.name, frame.scopePath, root.id);
    }

    const existing = sessions.find((session) => !session.isRoot && session.workerName === worker.name);
    const runs = await this.stateStore.listRunsForBlueprintRun(task.id);
    if (existing && !isSessionBusy(existing.id, runs)) return existing;
    return this.createChildSession(task.id, worker.name, frame.scopePath, frame.sessionId ?? root.id);
  }

  /** The run that owns the task's root session (the foreman run), once it exists. */
  private async foremanRunIdForTask(blueprintRunId: string): Promise<string | undefined> {
    return findRootSession(await this.stateStore.listSessionsForBlueprintRun(blueprintRunId))?.primaryRunId;
  }

  /** Records what a finished run left on its session, so later runs of the worker resume it. */
  private async touchSessionForRun(run: RunRecord): Promise<void> {
    if (!run.sessionId) return;
    await this.stateStore.updateSession(run.sessionId, {
      ...(run.harnessSessionId ? { harnessSessionId: run.harnessSessionId } : {}),
      ...(run.workspaceSnapshotKey ? { latestSnapshotKey: run.workspaceSnapshotKey } : {}),
      latestRunId: run.id,
    });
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
    const rawTaskId = task.triggerPayload?._taskId ?? task.triggerPayload?._projectTaskId;
    const taskId = typeof rawTaskId === "string" ? rawTaskId : undefined;
    const allowedWritePaths = Array.isArray(task.triggerPayload?._allowedWritePaths)
      ? task.triggerPayload._allowedWritePaths.filter((p): p is string => typeof p === "string")
      : undefined;
    const foremanRunId = await this.foremanRunIdForTask(task.id);
    const { run } = await this.runEngine.enqueueRun(
      {
        prompt,
        title: stageName ? `[${stageName}] ${task.prompt.slice(0, 56)}` : task.prompt.slice(0, 72),
        worker: worker.name,
        blueprintRunId: task.id,
        ...(params.sessionId ? { sessionId: params.sessionId } : {}),
        ...(foremanRunId ? { parentRunId: foremanRunId } : {}),
        ...(taskId ? { taskId, projectTaskId: taskId } : {}),
        ...(allowedWritePaths && allowedWritePaths.length > 0 ? { allowedWritePaths } : {}),
        ...(stageName ? { stageName } : {}),
        scopePath,
        triggerSource: task.triggerSource || "blueprint",
        ...(params.resumeSessionId ? { resumeSessionId: params.resumeSessionId } : {}),
        ...(params.restoreCheckpointKey ? { restoreSnapshotKey: params.restoreCheckpointKey } : {}),
        ...(params.sessionSnapshotKey ? { sessionSnapshotKey: params.sessionSnapshotKey } : {}),
        ...(params.startSnapshotKeys ? { startSnapshotKeys: params.startSnapshotKeys } : {}),
        ...(params.mergedRunIds ? { mergedRunIds: params.mergedRunIds } : {}),
        ...(params.repo ? { repo: params.repo } : {}),
        factory,
        ...(task.definitionSource ? { definitionSource: task.definitionSource } : {}),
        ...(task.factoryResolution ? { factoryResolution: task.factoryResolution } : {}),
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
    blueprintRunId: string,
    event: NormalizedEvent,
    meta: { runId?: string; stageName?: string },
  ): Promise<void> {
    await this.stateStore.appendEvent({
      blueprintRunId,
      ...(meta.runId ? { runId: meta.runId } : {}),
      ...(meta.stageName ? { stageName: meta.stageName } : {}),
      event,
      ts: new Date().toISOString(),
    });
    this.onEvent?.(blueprintRunId, event, meta);
  }
}
