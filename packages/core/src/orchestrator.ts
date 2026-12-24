import { randomUUID } from "node:crypto";
import type {
  ArtifactStore,
  CodeForgeAdapter,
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
  TaskRecord,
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
import { planInterruptedRun, SERVER_STOPPED } from "./interrupted-run.ts";
import { SecretRedactor } from "./auth-guardrails.ts";
import { ScorerEngine } from "./scorer-engine.ts";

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
  /** Optional repository context hydrated across every Blueprint stage run. */
  repo?: RunRepoSpec;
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
  /** Saves the next step in one transaction, or throws `TaskReleasedError`. */
  commit: (step: Pick<TaskStep, "task" | "run" | "gate">) => Promise<void>;
}

/** Thrown to leave a task alone once this server has stopped or another one has taken it over. */
class TaskReleasedError extends Error {}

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
      scopeStack.push({
        scopePath: [],
        currentStage: "__foreman__",
        scopeWorker: factory.foreman,
        previousRunId: null,
      });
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
      triggerSource: req.triggerSource ?? "cli",
      ...(triggerPayload ? { triggerPayload } : {}),
      prompt: req.prompt,
      status: "queued",
      scopeStack,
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
    if (gate.status !== "open") {
      throw new Error(`Gate '${gateId}' is already '${gate.status}'.`);
    }

    const task = await this.stateStore.getTask(gate.taskId);
    if (!task) throw new Error(`Task '${gate.taskId}' for gate '${gateId}' not found.`);
    const snapshot = await this.stateStore.getSnapshot(task.snapshotId);

    const answeredAt = new Date().toISOString();
    await this.stateStore.answerGate(gateId, {
      responseAnswer: response.answer,
      responseNote: response.note,
      answeredBy: response.answeredBy,
      answeredAt,
    });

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

    await this.stateStore.updateTask(task.id, {
      status: "running",
      updatedAt: answeredAt,
    });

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
   * Removes push sandboxes of tasks that have failed already. Usually they're gone by then, but
   * Docker may not have answered when their task failed.
   */
  async removeLeftoverPushSandboxes(): Promise<void> {
    const status: RunRecord["status"][] = ["succeeded", "failed", "cancelled"];
    for (const run of await this.stateStore.listRuns({ status, limit: 500 })) {
      if (!run.taskId || !run.gitOutcome?.pushStarted || run.gitOutcome.pushed) continue;
      // Another server may be pushing right now, if the task is still going.
      const task = await this.stateStore.getTask(run.taskId);
      if (task?.status === "failed") await this.runEngine.releaseLeftoverSandbox(run.id);
    }
  }

  /**
   * Stops moving tasks on and gives up their leases, so that the next server can carry on at once.
   * Runs that are still going are left as they are: ending them would look like the agent failed.
   * A pull request that is being opened is finished first, because the next server can't tell
   * whether it was.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    await Promise.all(this.pushes);
    await Promise.allSettled(
      [...this.leases].map(({ taskId, owner }) => this.stateStore.leaseTask(taskId, owner, 0)),
    );
  }

  private async getOutcome(taskId: string): Promise<RunTaskOutcome> {
    const task = (await this.stateStore.getTask(taskId))!;
    const openGate = (await this.stateStore.listGatesForTask(taskId)).find((g) => g.status === "open");
    const scores = await this.stateStore.listScoresForTask(taskId);
    return { task, ...(openGate ? { openGate } : {}), scores };
  }

  private async runLeasedTask(taskId: string, owner: string): Promise<RunTaskOutcome> {
    const lease = { taskId, owner };
    const holdLease = async () => {
      if (this.stopped || !(await this.stateStore.leaseTask(taskId, owner, this.leaseTtlMs))) {
        throw new TaskReleasedError();
      }
    };
    this.leases.add(lease);
    // A failed renewal needs nothing here, because the lease is checked before each step.
    const heartbeat = setInterval(() => void holdLease().catch(() => {}), this.leaseTtlMs / 3);
    try {
      return await this.advanceTask(taskId, owner, holdLease);
    } catch (err) {
      if (err instanceof TaskReleasedError) return this.getOutcome(taskId);
      const reason = err instanceof Error ? err.message : String(err);
      if (!(await this.failTask(taskId, `This task couldn't carry on: ${reason}`))) throw err;
      return this.getOutcome(taskId);
    } finally {
      clearInterval(heartbeat);
      this.leases.delete(lease);
    }
  }

  /** Fails a task for a reason that none of its runs has. Returns false if it wasn't running. */
  private async failTask(taskId: string, reason: string): Promise<boolean> {
    const task = await this.stateStore.getTask(taskId);
    if (task?.status !== "running") return false;
    const message = new SecretRedactor().redactString(reason);
    const lastRun = (await this.stateStore.listRunsForTask(taskId)).at(-1);
    // Once the task has ended, a queued run of it would count as a reply and start after all.
    if (lastRun?.status === "queued") await this.runEngine.cancelRun(lastRun.id);
    await this.emitEvent(
      taskId,
      { kind: "error", code: "TASK_FAILED", message, fatal: true },
      lastRun ? { runId: lastRun.id, stageName: lastRun.stageName } : {},
    );
    await this.stateStore.updateTask(taskId, { status: "failed", errorMessage: message });
    return true;
  }

  /** Whether the task's latest run is for its current visit to the stage, not an earlier one. */
  private async belongsToCurrentStage(run: RunRecord, frame: ScopeFrame): Promise<boolean> {
    if (frame.previousRunId !== undefined) return run.id !== frame.previousRunId;
    return isStageRun(run, frame) && (await this.listTransitions(run.id)).length === 0;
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
        await this.saveTurnResult(run.id, snapshotKey);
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

  /** The engine saves a turn on its message first, so the server can stop before the run has it. */
  private async saveTurnResult(runId: string, workspaceSnapshotKey: string): Promise<void> {
    let summary = "";
    let harnessSessionId: string | undefined;
    for (const { event } of await this.stateStore.listEvents({ runId })) {
      if (event.kind === "session_init") harnessSessionId = event.sessionId;
      if (event.kind === "assistant_text") summary = event.text;
      if (event.kind === "run_completed" && event.summary) summary = event.summary;
    }
    await this.stateStore.updateRun(runId, {
      workspaceSnapshotKey,
      outputs: { summary },
      ...(harnessSessionId ? { harnessSessionId } : {}),
    });
  }

  private async advanceTask(
    taskId: string,
    leaseOwner: string,
    holdLease: () => Promise<void>,
  ): Promise<RunTaskOutcome> {
    const task = (await this.stateStore.getTask(taskId))!;

    const snapshot = await this.stateStore.getSnapshot(task.snapshotId);
    if (!snapshot) throw new Error(`Snapshot '${task.snapshotId}' not found.`);
    const factory = snapshot.compiledIr;

    await this.stateStore.updateTask(taskId, { status: "running" });

    let { version } = task;
    const commit: LeasedTask["commit"] = async (step) => {
      await holdLease();
      if (!(await this.stateStore.commitTaskStep({ taskId, leaseOwner, version, ...step }))) {
        throw new TaskReleasedError();
      }
      version += 1;
    };
    const leased: LeasedTask = { factory, task, holdLease, commit };

    // Non-blueprint mode: run foreman directly
    if (!factory.blueprint) {
      const foreman = factory.workers[factory.foreman]!;
      const earlierRuns = await this.stateStore.listRunsForTask(taskId);
      const runResult =
        earlierRuns.length > 0
          ? await this.settleEarlierRun(leased, earlierRuns)
          : await this.startStage(leased, {
              worker: foreman,
              scopePath: [],
              stageName: undefined,
              prompt: task.prompt,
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
    const lastRun = allRuns[allRuns.length - 1];
    let latestWorkspaceSnapshotKey = lastRun?.workspaceSnapshotKey;
    if (lastRun?.outputs && typeof lastRun.outputs.summary === "string") {
      lastStageOutputs = lastRun.outputs.summary;
    }

    let latestRunId = lastRun?.id ?? null;
    let earlierResult: StageRunResult | undefined;
    const current = scopeStack.at(-1);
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

    // Stages from before a restart still count towards the limit. Second attempts don't.
    const answeredRunIds = new Set(allGates.filter((g) => g.status === "answered").map((g) => g.runId));
    let steps = 0;
    for (const run of allRuns) {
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
          prompt: stagePrompt,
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
      const problem = await this.openPullRequest(factory, task, latestRunId, holdLease);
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
    factory: CompiledFactory,
    task: TaskRecord,
    runId: string,
    holdLease: () => Promise<void>,
  ): Promise<string | undefined> {
    const repo = extractTaskRepoSpec(task);
    const run = (await this.stateStore.getRun(runId))!;
    if (!repo?.autoCreatePr || run.gitOutcome?.pushed) return undefined;

    const fail = async (problem: string) => {
      await holdLease();
      // A reply to the run then pushes its work and opens the pull request.
      await this.stateStore.updateRun(runId, { repoSpec: repo });
      const message = `${problem} To try again, run \`specfoundry agent followup ${runId} "Open the pull request" --server <url> --token <key>\`. With sign-in on, the key has to be one of the server's API keys. Without it, leave out --token.`;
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
