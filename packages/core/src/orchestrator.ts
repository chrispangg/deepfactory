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
} from "@specfoundry/protocol";
import type {
  CompiledFactory,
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
import { planInterruptedRun, SERVER_STOPPED } from "./interrupted-run.ts";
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
      if (req.startStage) {
        const entry = factory.blueprint.stageIndex[req.startStage];
        if (!entry) {
          throw new Error(`Unknown startStage '${req.startStage}' in factory '${factory.name}'.`);
        }
        scopeStack.push({
          scopePath: entry.scopePath,
          currentStage: req.startStage,
          scopeWorker: factory.blueprint.worker,
        });
      } else {
        const entryStage = factory.blueprint.start[0]?.stage;
        if (!entryStage) {
          throw new Error(`Blueprint in factory '${factory.name}' has no start.to edge.`);
        }
        scopeStack.push({
          scopePath: [],
          currentStage: entryStage,
          scopeWorker: factory.blueprint.worker,
        });
      }
    } else {
      scopeStack.push({
        scopePath: [],
        currentStage: "__foreman__",
        scopeWorker: factory.foreman,
      });
    }
    scopeStack[0]!.previousRunId = null;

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

    const task: TaskRecord = {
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
    return task;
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
    const outcome = this.runLeasedTask(task.id, owner).catch((err) =>
      this.failRecoveredTask(task.id, err instanceof Error ? err.message : String(err)),
    );
    return { taskId: task.id, outcome };
  }

  /**
   * Stops moving tasks on and gives up their leases, so that the next server can carry on at once.
   * Runs that are still going are left as they are: ending them would look like the agent failed.
   */
  async stop(): Promise<void> {
    this.stopped = true;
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
      return await this.advanceTask(taskId, holdLease);
    } catch (err) {
      if (err instanceof TaskReleasedError) return this.getOutcome(taskId);
      throw err;
    } finally {
      clearInterval(heartbeat);
      this.leases.delete(lease);
    }
  }

  private async failRecoveredTask(taskId: string, reason: string): Promise<RunTaskOutcome> {
    const task = await this.stateStore.getTask(taskId);
    // Some errors mark the task as failed before they're thrown.
    if (task?.status === "running" || (task?.status === "failed" && !task.errorMessage)) {
      const message = `This task couldn't carry on after the server restarted: ${reason}`;
      const lastRun = (await this.stateStore.listRunsForTask(taskId)).at(-1);
      await this.emitEvent(
        taskId,
        { kind: "error", code: "TASK_NOT_RECOVERED", message, fatal: true },
        lastRun ? { runId: lastRun.id, stageName: lastRun.stageName } : {},
      );
      await this.stateStore.updateTask(taskId, { status: "failed", errorMessage: message });
    }
    return this.getOutcome(taskId);
  }

  /** Whether the task's latest run is for its current visit to the stage, not an earlier one. */
  private async belongsToCurrentStage(run: RunRecord, frame: ScopeFrame): Promise<boolean> {
    if (frame.previousRunId !== undefined) return run.id !== frame.previousRunId;
    return isStageRun(run, frame) && !(await this.findTransition(run.id));
  }

  /** The decision already made after a run, which must not be made again with another result. */
  private async findTransition(runId: string): Promise<TransitionDecision | undefined> {
    for (const { event } of await this.stateStore.listEvents({ runId })) {
      if (event.kind === "stage_transition") {
        return { nextStage: event.toStage, reason: event.reason ?? "" };
      }
    }
    return undefined;
  }

  /**
   * Gets the result of the task's latest run, which another call to `runUntilBlocked` started. If a
   * stopped server cut the run short, this ends it, or runs its stage again.
   */
  private async settleEarlierRun(
    factory: CompiledFactory,
    task: TaskRecord,
    taskRuns: RunRecord[],
  ): Promise<StageRunResult> {
    const run = taskRuns.at(-1)!;
    if (run.status === "paused_on_gate") return toStageRunResult(run);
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
    return this.executeWorkerStage({
      factory,
      task,
      worker: factory.workers[run.workerName]!,
      scopePath: run.scopePath,
      stageName: run.stageName,
      prompt: plan.prompt,
      resumeSessionId: run.harnessSessionId,
      restoreCheckpointKey: run.workspaceSnapshotKey,
      repo: run.repoSpec,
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

  private async advanceTask(taskId: string, holdLease: () => Promise<void>): Promise<RunTaskOutcome> {
    const task = (await this.stateStore.getTask(taskId))!;

    const snapshot = await this.stateStore.getSnapshot(task.snapshotId);
    if (!snapshot) throw new Error(`Snapshot '${task.snapshotId}' not found.`);
    const factory = snapshot.compiledIr;

    await this.stateStore.updateTask(taskId, { status: "running" });

    // Non-blueprint mode: run foreman directly
    if (!factory.blueprint) {
      const foreman = factory.workers[factory.foreman]!;
      const earlierRuns = await this.stateStore.listRunsForTask(taskId);
      const runResult =
        earlierRuns.length > 0
          ? await this.settleEarlierRun(factory, task, earlierRuns)
          : await this.executeWorkerStage({
              factory,
              task,
              worker: foreman,
              scopePath: [],
              stageName: undefined,
              prompt: task.prompt,
              repo: extractTaskRepoSpec(task),
            });
      await holdLease();

      const finalStatus = runResult.succeeded ? "completed" : "failed";
      await this.stateStore.updateTask(taskId, { status: finalStatus, scopeStack: [] });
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
        earlierResult = await this.settleEarlierRun(factory, task, allRuns);
        latestRunId = earlierResult.runId;
      } else if (isStageRun(lastRun, current)) {
        // The stage was sent back to itself, but its next run never started.
        const gate = allGates.filter((g) => g.runId === lastRun.id && g.status === "answered").at(-1);
        if (gate) pendingGateFeedback = describeGateFeedback(gate);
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
        await this.stateStore.updateTask(taskId, { status: "failed", scopeStack });
        throw new Error(
          `Blueprint stage '${top.currentStage}' not found at scope '${top.scopePath.join("/")}'.`,
        );
      }

      // Nested scope: push child frame and continue
      if (stage.kind === "scope") {
        const entry = stage.start[0]?.stage;
        if (!entry) {
          await this.stateStore.updateTask(taskId, { status: "failed", scopeStack });
          throw new Error(`Nested scope '${stage.name}' has no start.to edge.`);
        }
        scopeStack.push({
          scopePath: [...top.scopePath, stage.name],
          currentStage: entry,
          scopeWorker: stage.worker,
          previousRunId: latestRunId,
        });
        await this.stateStore.updateTask(taskId, { scopeStack });
        continue;
      }

      if (!earlierResult && ++steps > this.maxSteps) {
        await this.stateStore.updateTask(taskId, {
          status: "failed",
          scopeStack,
          errorMessage: `Stopped before '${stage.displayName ?? stage.name}' after ${this.maxSteps} stages without an approval. If the Blueprint isn't stuck in a loop, raise blueprint.maxSteps in runtime.yaml.`,
        });
        return { task: (await this.stateStore.getTask(taskId))!, scores: [] };
      }

      // Leaf stage execution
      const worker = factory.workers[stage.worker];
      if (!worker) {
        await this.stateStore.updateTask(taskId, { status: "failed", scopeStack });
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

      const isTerminalLeafStage =
        stage.gates.length === 0 && stage.to.every((e) => e.stage === "end");
      const stageRepo: RunRepoSpec | undefined = taskRepo
        ? {
            ...taskRepo,
            autoCreatePr: isTerminalLeafStage ? Boolean(taskRepo.autoCreatePr) : false,
          }
        : undefined;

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
        (await this.executeWorkerStage({
          factory,
          task,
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
      await holdLease();

      lastStageOutputs = runResult.summary;
      if (runResult.checkpointKey) {
        latestWorkspaceSnapshotKey = runResult.checkpointKey;
      }

      if (!runResult.succeeded) {
        await this.stateStore.updateTask(taskId, { status: "failed", scopeStack });
        const failedTask = (await this.stateStore.getTask(taskId))!;
        return { task: failedTask, scores: [] };
      }

      // Update frame with latest session & checkpoint so same-worker next stages can --resume
      top.activeSessionId = runResult.sessionId ?? top.activeSessionId;
      top.activeCheckpointKey = runResult.checkpointKey ?? top.activeCheckpointKey;

      // Evaluate human gates declared on this stage, unless this run already opened one
      let gate = isEarlierRun ? allGates.filter((g) => g.runId === runResult.runId).at(-1) : undefined;
      const openedGateSpec = gate
        ? null
        : await this.evaluator.evaluateGates({
            taskPrompt: task.prompt,
            stage,
            stageOutputsSummary: runResult.summary,
          });

      if (openedGateSpec) {
        gate = {
          id: `gate-${randomUUID().slice(0, 8)}`,
          taskId,
          runId: runResult.runId,
          stageName: stage.name,
          gateName: openedGateSpec.name,
          prompt: openedGateSpec.prompt,
          expectedOutputs: openedGateSpec.outputs,
          status: "open",
          ...(runResult.checkpointKey ? { checkpointKey: runResult.checkpointKey } : {}),
          createdAt: new Date().toISOString(),
        };

        await this.stateStore.updateRun(runResult.runId, { status: "paused_on_gate" });
        await this.stateStore.createGate(gate);
      }

      if (gate?.status === "open") {
        await this.stateStore.updateTask(taskId, {
          status: "waiting_on_gate",
          scopeStack,
          updatedAt: gate.createdAt,
        });

        await this.emitEvent(
          taskId,
          {
            kind: "gate_opened",
            gateId: gate.id,
            gateName: gate.gateName,
            prompt: gate.prompt,
            expectedOutputs: gate.expectedOutputs,
          },
          { runId: runResult.runId, stageName: stage.name },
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

      // No gate is open -> evaluate outgoing stage transitions
      const decided = isEarlierRun ? await this.findTransition(runResult.runId) : undefined;
      const transition =
        decided ??
        (await this.evaluator.evaluateTransition({
          taskPrompt: task.prompt,
          stage,
          edges: stage.to,
          stageOutputsSummary: runResult.summary,
          gateAnswers: gate
            ? { [gate.gateName]: { answer: gate.responseAnswer ?? "", note: gate.responseNote } }
            : {},
        }));
      await holdLease();

      if (gate) {
        await this.stateStore.updateRun(runResult.runId, {
          status: "succeeded",
          finishedAt: new Date().toISOString(),
        });
        if (transition.nextStage === stage.name) pendingGateFeedback = describeGateFeedback(gate);
      }

      if (!decided) {
        await this.emitEvent(
          taskId,
          {
            kind: "stage_transition",
            fromStage: stage.name,
            toStage: transition.nextStage,
            reason: transition.reason,
          },
          { runId: runResult.runId, stageName: stage.name },
        );
      }

      scopeStack = await this.advanceScopeStack(
        blueprint,
        scopeStack,
        transition.nextStage,
        worker.name,
      );
      const nextFrame = scopeStack.at(-1);
      if (nextFrame) nextFrame.previousRunId = latestRunId;
      await this.stateStore.updateTask(taskId, { scopeStack });
    }

    await this.stateStore.updateTask(taskId, { status: "completed", scopeStack: [] });
    const completedTask = (await this.stateStore.getTask(taskId))!;
    const scores = await this.scorerEngine.scoreCompletedTask(factory, taskId);
    return { task: completedTask, scores };
  }

  private async advanceScopeStack(
    blueprint: ResolvedBlueprint,
    stack: ScopeFrame[],
    nextStage: string,
    previousWorker: string,
  ): Promise<ScopeFrame[]> {
    const nextStack = structuredClone(stack);
    if (nextStage !== "end") {
      const top = nextStack[nextStack.length - 1]!;
      const resolvedNext = resolveStageAtScope(blueprint, top.scopePath, nextStage);
      // Clear session/checkpoint when handing off to a different worker
      if (resolvedNext && resolvedNext.worker !== previousWorker) {
        top.activeSessionId = undefined;
        top.activeCheckpointKey = undefined;
      }
      top.currentStage = nextStage;
      return nextStack;
    }

    // Pop completed scope and advance parent scope if present
    nextStack.pop();
    while (nextStack.length > 0) {
      const parentFrame = nextStack[nextStack.length - 1]!;
      const parentStage = resolveStageAtScope(
        blueprint,
        parentFrame.scopePath,
        parentFrame.currentStage,
      );
      if (!parentStage) {
        nextStack.pop();
        continue;
      }
      const parentTransition = await this.evaluator.evaluateTransition({
        taskPrompt: "",
        stage: parentStage,
        edges: parentStage.to,
        stageOutputsSummary: "",
        gateAnswers: {},
      });
      if (parentTransition.nextStage === "end") {
        nextStack.pop();
      } else {
        parentFrame.currentStage = parentTransition.nextStage;
        parentFrame.activeSessionId = undefined;
        parentFrame.activeCheckpointKey = undefined;
        break;
      }
    }

    return nextStack;
  }

  private async executeWorkerStage(params: {
    factory: CompiledFactory;
    task: TaskRecord;
    worker: ResolvedWorker;
    scopePath: string[];
    stageName?: string;
    prompt: string;
    resumeSessionId?: string;
    restoreCheckpointKey?: string;
    repo?: RunRepoSpec;
  }): Promise<StageRunResult> {
    const { factory, task, worker, scopePath, stageName, prompt } = params;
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
        claimImmediately: { leaseOwner: `blueprint:${task.id}` },
      },
    );

    const finalRun = await this.runEngine.executeRun(run.id, `blueprint:${task.id}`, {
      factoryOverride: factory,
    });

    return toStageRunResult(finalRun);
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
