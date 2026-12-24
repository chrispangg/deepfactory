import { randomUUID } from "node:crypto";
import type {
  ArtifactStore,
  CodeForgeAdapter,
  GateNotifier,
  GateRecord,
  HarnessAdapter,
  NormalizedEvent,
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
import { DeterministicBlueprintEvaluator, type BlueprintEvaluator } from "./evaluator.ts";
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

  constructor(options: OrchestratorOptions) {
    this.stateStore = options.stateStore;
    this.evaluator = options.evaluator ?? new DeterministicBlueprintEvaluator();
    this.scorerEngine = options.scorerEngine ?? new ScorerEngine({ stateStore: options.stateStore });
    this.notifiers = options.notifiers ?? [];
    this.onEvent = options.onEvent;
    this.maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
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

  async runUntilBlocked(taskId: string): Promise<RunTaskOutcome> {
    const task = await this.stateStore.getTask(taskId);
    if (!task) throw new Error(`Task '${taskId}' not found.`);

    const snapshot = await this.stateStore.getSnapshot(task.snapshotId);
    if (!snapshot) throw new Error(`Snapshot '${task.snapshotId}' not found.`);
    const factory = snapshot.compiledIr;

    if (task.status === "completed" || task.status === "failed" || task.status === "cancelled") {
      return { task, scores: await this.stateStore.listScoresForTask(taskId) };
    }
    if (task.status === "waiting_on_gate") {
      const openGate = (await this.stateStore.listGatesForTask(taskId)).find(
        (g) => g.status === "open",
      );
      return { task, openGate, scores: [] };
    }

    await this.stateStore.updateTask(taskId, { status: "running" });

    // Non-blueprint mode: run foreman directly
    if (!factory.blueprint) {
      const foreman = factory.workers[factory.foreman]!;
      const runResult = await this.executeWorkerStage({
        factory,
        task,
        worker: foreman,
        scopePath: [],
        stageName: undefined,
        prompt: task.prompt,
        repo: extractTaskRepoSpec(task),
      });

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

    // Check if we are resuming immediately after a gate answer on the top frame
    const allGates = await this.stateStore.listGatesForTask(taskId);
    const allRuns = await this.stateStore.listRunsForTask(taskId);
    const lastRun = allRuns[allRuns.length - 1];
    let latestWorkspaceSnapshotKey = lastRun?.workspaceSnapshotKey;
    if (lastRun?.outputs && typeof lastRun.outputs.summary === "string") {
      lastStageOutputs = lastRun.outputs.summary;
    }

    if (scopeStack.length > 0 && lastRun && lastRun.status === "paused_on_gate") {
      const top = scopeStack[scopeStack.length - 1]!;
      const stage = resolveStageAtScope(blueprint, top.scopePath, top.currentStage);
      const answeredGate = allGates
        .filter((g) => g.runId === lastRun.id && g.status === "answered")
        .at(-1);

      if (stage && answeredGate) {
        const gateAnswers = {
          [answeredGate.gateName]: {
            answer: answeredGate.responseAnswer ?? "",
            note: answeredGate.responseNote,
          },
        };

        const transition = await this.evaluator.evaluateTransition({
          taskPrompt: task.prompt,
          stage,
          edges: stage.to,
          stageOutputsSummary: lastStageOutputs,
          gateAnswers,
        });

        await this.stateStore.updateRun(lastRun.id, {
          status: "succeeded",
          finishedAt: new Date().toISOString(),
        });

        await this.emitEvent(
          taskId,
          {
            kind: "stage_transition",
            fromStage: stage.name,
            toStage: transition.nextStage,
            reason: transition.reason,
          },
          { runId: lastRun.id, stageName: stage.name },
        );

        if (transition.nextStage === stage.name) {
          pendingGateFeedback = `Human gate '${answeredGate.gateName}' returned '${answeredGate.responseAnswer}'${
            answeredGate.responseNote ? `: ${answeredGate.responseNote}` : ""
          }. Revise accordingly.`;
        } else {
          pendingGateFeedback = undefined;
        }

        scopeStack = await this.advanceScopeStack(
          blueprint,
          scopeStack,
          transition.nextStage,
          stage.worker,
        );
        await this.stateStore.updateTask(taskId, { scopeStack });
      }
    }

    let steps = 0;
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
        });
        await this.stateStore.updateTask(taskId, { scopeStack });
        continue;
      }

      if (++steps > this.maxSteps) {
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

      const runResult = await this.executeWorkerStage({
        factory,
        task,
        worker,
        scopePath: top.scopePath,
        stageName: stage.name,
        prompt: stagePrompt,
        resumeSessionId,
        restoreCheckpointKey,
        repo: stageRepo,
      });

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

      // Evaluate human gates declared on this stage
      const openedGateSpec = await this.evaluator.evaluateGates({
        taskPrompt: task.prompt,
        stage,
        stageOutputsSummary: runResult.summary,
      });

      if (openedGateSpec) {
        const now = new Date().toISOString();
        const gate: GateRecord = {
          id: `gate-${randomUUID().slice(0, 8)}`,
          taskId,
          runId: runResult.runId,
          stageName: stage.name,
          gateName: openedGateSpec.name,
          prompt: openedGateSpec.prompt,
          expectedOutputs: openedGateSpec.outputs,
          status: "open",
          ...(runResult.checkpointKey ? { checkpointKey: runResult.checkpointKey } : {}),
          createdAt: now,
        };

        await this.stateStore.updateRun(runResult.runId, { status: "paused_on_gate" });
        await this.stateStore.createGate(gate);
        await this.stateStore.updateTask(taskId, {
          status: "waiting_on_gate",
          scopeStack,
          updatedAt: now,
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

      // No gate opened -> evaluate outgoing stage transitions
      const transition = await this.evaluator.evaluateTransition({
        taskPrompt: task.prompt,
        stage,
        edges: stage.to,
        stageOutputsSummary: runResult.summary,
        gateAnswers: {},
      });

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

      scopeStack = await this.advanceScopeStack(
        blueprint,
        scopeStack,
        transition.nextStage,
        worker.name,
      );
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
  }): Promise<{
    runId: string;
    succeeded: boolean;
    summary: string;
    sessionId?: string;
    checkpointKey?: string;
  }> {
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

    return {
      runId: finalRun.id,
      succeeded: finalRun.status === "succeeded",
      summary: typeof finalRun.outputs?.summary === "string" ? finalRun.outputs.summary : "",
      sessionId: finalRun.harnessSessionId,
      checkpointKey: finalRun.workspaceSnapshotKey,
    };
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
