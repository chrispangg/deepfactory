import { randomUUID } from "node:crypto";
import type {
  ArtifactStore,
  GateNotifier,
  GateRecord,
  HarnessAdapter,
  NormalizedEvent,
  RunRecord,
  SandboxProvider,
  ScopeFrame,
  ScoreRecord,
  SecretProvider,
  StateStore,
  TaskRecord,
  UsageMetrics,
} from "@specfoundry/protocol";
import {
  computeRunnerHash,
  type CompiledFactory,
  type ResolvedBlueprint,
  type ResolvedBlueprintStage,
  type ResolvedRunner,
  type ResolvedWorker,
} from "@specfoundry/spec";
import { restoreRunCheckpoint, saveRunCheckpoint } from "./checkpoint.ts";
import { DeterministicBlueprintEvaluator, type BlueprintEvaluator } from "./evaluator.ts";
import { ScorerEngine } from "./scorer-engine.ts";

export interface OrchestratorOptions {
  stateStore: StateStore;
  artifactStore: ArtifactStore;
  sandboxProvider: SandboxProvider;
  secretProvider: SecretProvider;
  harnesses: Record<string, HarnessAdapter>;
  /** Optional default harness override (e.g. "mock" for local dry-runs). */
  forceHarnessType?: string;
  evaluator?: BlueprintEvaluator;
  scorerEngine?: ScorerEngine;
  notifiers?: GateNotifier[];
  onEvent?: (taskId: string, event: NormalizedEvent, meta: { runId?: string; stageName?: string }) => void;
  /** Maximum stage steps per runUntilBlocked call to guard against infinite blueprint loops. */
  maxSteps?: number;
}

export interface StartTaskRequest {
  prompt: string;
  triggerSource?: string;
  triggerPayload?: Record<string, unknown>;
  startStage?: string;
  gitSha?: string;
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

function resolveRunnerForWorker(factory: CompiledFactory, worker: ResolvedWorker): ResolvedRunner {
  if (worker.runner && factory.runners[worker.runner]) {
    return factory.runners[worker.runner]!;
  }
  return {
    name: "default",
    os: "linux",
    linux: { dockerImage: "node:22-bookworm" },
    capabilities: { computerUse: false },
    setupCommands: [],
    runnerHash: computeRunnerHash({
      os: "linux",
      dockerImage: "node:22-bookworm",
      setupCommands: [],
    }),
  };
}

export class BlueprintOrchestrator {
  private readonly stateStore: StateStore;
  private readonly artifactStore: ArtifactStore;
  private readonly sandboxProvider: SandboxProvider;
  private readonly secretProvider: SecretProvider;
  private readonly harnesses: Record<string, HarnessAdapter>;
  private readonly forceHarnessType?: string;
  private readonly evaluator: BlueprintEvaluator;
  private readonly scorerEngine: ScorerEngine;
  private readonly notifiers: GateNotifier[];
  private readonly onEvent?: OrchestratorOptions["onEvent"];
  private readonly maxSteps: number;

  constructor(options: OrchestratorOptions) {
    this.stateStore = options.stateStore;
    this.artifactStore = options.artifactStore;
    this.sandboxProvider = options.sandboxProvider;
    this.secretProvider = options.secretProvider;
    this.harnesses = options.harnesses;
    this.forceHarnessType = options.forceHarnessType;
    this.evaluator = options.evaluator ?? new DeterministicBlueprintEvaluator();
    this.scorerEngine = options.scorerEngine ?? new ScorerEngine({ stateStore: options.stateStore });
    this.notifiers = options.notifiers ?? [];
    this.onEvent = options.onEvent;
    this.maxSteps = options.maxSteps ?? 32;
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

    const task: TaskRecord = {
      id: `task-${randomUUID().slice(0, 8)}`,
      snapshotId,
      triggerSource: req.triggerSource ?? "cli",
      ...(req.triggerPayload ? { triggerPayload: req.triggerPayload } : {}),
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
      if (++steps > this.maxSteps) {
        await this.stateStore.updateTask(taskId, { status: "failed", scopeStack });
        throw new Error(`Task '${taskId}' exceeded maxSteps (${this.maxSteps}).`);
      }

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

      // Leaf stage execution
      const worker = factory.workers[stage.worker];
      if (!worker) {
        await this.stateStore.updateTask(taskId, { status: "failed", scopeStack });
        throw new Error(`Stage '${stage.name}' references unknown worker '${stage.worker}'.`);
      }

      const sameWorkerAsFrame = top.scopeWorker === worker.name || top.activeSessionId !== undefined;
      const resumeSessionId = sameWorkerAsFrame ? top.activeSessionId : undefined;
      const restoreCheckpointKey = sameWorkerAsFrame ? top.activeCheckpointKey : undefined;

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
        preserveCheckpoint: stage.gates.length > 0 || stage.to.some((e) => e.stage !== "end"),
      });

      lastStageOutputs = runResult.summary;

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
    preserveCheckpoint?: boolean;
  }): Promise<{
    runId: string;
    succeeded: boolean;
    summary: string;
    sessionId?: string;
    checkpointKey?: string;
  }> {
    const { factory, task, worker, scopePath, stageName, prompt } = params;
    const harnessType =
      this.forceHarnessType ??
      (worker.execution.kind === "harness" ? worker.execution.harness.type : "claude-code");
    const harness = this.harnesses[harnessType];
    if (!harness) {
      throw new Error(
        `No HarnessAdapter registered for '${harnessType}'. Registered: ${Object.keys(this.harnesses).join(", ")}`,
      );
    }

    const runner = resolveRunnerForWorker(factory, worker);
    const target = await this.sandboxProvider.resolveRunner(runner);

    const secretNames = new Set<string>(worker.secrets);
    if (
      worker.execution.kind === "harness" &&
      worker.execution.harness.auth?.source === "secret" &&
      worker.execution.harness.auth.secretName
    ) {
      secretNames.add(worker.execution.harness.auth.secretName);
    }

    const resolvedSecrets =
      secretNames.size > 0 && harness.type !== "mock"
        ? await this.secretProvider.resolve([...secretNames], {
            factoryName: factory.name,
            workerName: worker.name,
            purpose: "worker",
          })
        : {};

    const runId = `run-${randomUUID().slice(0, 8)}`;
    const startedAt = new Date().toISOString();
    const runRecord: RunRecord = {
      id: runId,
      taskId: task.id,
      scopePath,
      ...(stageName ? { stageName } : {}),
      workerName: worker.name,
      harnessType: harness.type,
      ...(params.resumeSessionId ? { harnessSessionId: params.resumeSessionId } : {}),
      sandboxTarget: target.targetRef,
      status: "running",
      inputs: { prompt, resumed: Boolean(params.resumeSessionId) },
      startedAt,
    };
    await this.stateStore.createRun(runRecord);

    const handle = await this.sandboxProvider.allocate({
      taskId: task.id,
      runId,
      target,
      env: resolvedSecrets,
      networkPolicy: worker.networkPolicy,
    });

    let sessionId = params.resumeSessionId;
    let summary = "";
    let usage: UsageMetrics | undefined;
    let exitCode = 0;
    let checkpointKey: string | undefined;

    try {
      const stagedFiles = harness.buildStagedFiles({
        systemPrompt: worker.prompt,
        skills: worker.skills,
        mcpServers: worker.mcpServers,
      });
      await this.sandboxProvider.putFiles(handle, stagedFiles);

      if (params.restoreCheckpointKey) {
        await restoreRunCheckpoint(
          this.artifactStore,
          this.sandboxProvider,
          handle,
          params.restoreCheckpointKey,
        );
      }

      const model =
        worker.execution.kind === "model" ? worker.execution.model : worker.execution.harness.model;
      const reasoningLevel =
        worker.execution.kind === "harness" ? worker.execution.harness.reasoningLevel : undefined;

      const cmdSpec = harness.buildCommand({
        prompt,
        model,
        reasoningLevel,
        resumeSessionId: params.resumeSessionId,
        authEnv: resolvedSecrets,
      });

      let lineBuf = "";
      for await (const chunk of this.sandboxProvider.execStream(handle, {
        cmd: cmdSpec.cmd,
        env: cmdSpec.env,
      })) {
        if (chunk.stream === "stdout") {
          lineBuf += chunk.data;
          const lines = lineBuf.split("\n");
          lineBuf = lines.pop() ?? "";
          for (const line of lines) {
            const event = harness.parseOutputLine(line);
            if (!event) continue;
            await this.emitEvent(task.id, event, { runId, stageName });
            if (event.kind === "session_init") sessionId = event.sessionId;
            if (event.kind === "assistant_text") summary = event.text;
            if (event.kind === "run_completed" && event.summary) summary = event.summary;
            if (event.kind === "usage") usage = event.usage;
          }
        } else if (chunk.stream === "exit") {
          exitCode = chunk.code;
        }
      }

      if (lineBuf.trim()) {
        const event = harness.parseOutputLine(lineBuf);
        if (event) {
          await this.emitEvent(task.id, event, { runId, stageName });
          if (event.kind === "session_init") sessionId = event.sessionId;
          if (event.kind === "assistant_text") summary = event.text;
          if (event.kind === "run_completed" && event.summary) summary = event.summary;
          if (event.kind === "usage") usage = event.usage;
        }
      }

      if (exitCode === 0 && params.preserveCheckpoint) {
        checkpointKey = await saveRunCheckpoint(
          this.artifactStore,
          this.sandboxProvider,
          handle,
          harness.sessionStatePaths,
          {
            taskId: task.id,
            runId,
            workerName: worker.name,
            stageName,
            sessionId,
          },
        );
      }
    } finally {
      await this.sandboxProvider.release(handle);
    }

    const succeeded = exitCode === 0;
    await this.stateStore.updateRun(runId, {
      ...(sessionId ? { harnessSessionId: sessionId } : {}),
      status: succeeded ? "succeeded" : "failed",
      outputs: { summary },
      ...(usage ? { usage } : {}),
      finishedAt: new Date().toISOString(),
    });

    return { runId, succeeded, summary, sessionId, checkpointKey };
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
