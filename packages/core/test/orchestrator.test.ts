import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import type { GateNotifier, GateRecord, BlueprintRunSummary } from "@deepagentsdk/factory-protocol";
import { compileFactory, type CompiledFactory, type ResolvedBlueprintStage } from "@deepagentsdk/factory-spec";
import { BlueprintOrchestrator, DeterministicBlueprintEvaluator } from "../src/index.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-core-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("BlueprintOrchestrator", () => {
  test("executes sample-factory blueprint, survives restart across human gate revise + approved loop, and runs scorer", async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "state.db");
    const artifactsDir = join(dir, "artifacts");

    const compiled = compileFactory(SAMPLE_FACTORY);
    if (!compiled.ok) throw new Error("Expected sample-factory to compile");
    const factory = compiled.factory;

    const openedNotifications: Array<{ gate: GateRecord; task: BlueprintRunSummary }> = [];
    const resolvedNotifications: Array<{ gate: GateRecord; task: BlueprintRunSummary }> = [];
    const notifier: GateNotifier = {
      id: "test-notifier",
      async notifyGateOpened(gate, task) {
        openedNotifications.push({ gate, task });
      },
      async notifyGateResolved(gate, task) {
        resolvedNotifications.push({ gate, task });
      },
    };

    // === Process 1: Start task -> triage -> spec -> pauses at schema_signoff gate ===
    const store1 = new SqliteStateStore(dbPath);
    const artifacts1 = new LocalFsArtifactStore(artifactsDir);
    const orch1 = new BlueprintOrchestrator({
      stateStore: store1,
      artifactStore: artifacts1,
      sandboxProvider: new LocalSandboxProvider(),
      secretProvider: new EnvSecretProvider({}),
      harnesses: { mock: new MockHarnessAdapter() },
      forceHarnessType: "mock",
      notifiers: [notifier],
    });

    const task = await orch1.startTask(factory, {
      prompt: "Add a database schema migration for user preferences table",
      triggerSource: "cli",
    });

    const firstStop = await orch1.runUntilBlocked(task.id);
    expect(firstStop.task.status).toBe("waiting_on_gate");
    expect(firstStop.openGate?.gateName).toBe("schema_signoff");
    expect(firstStop.openGate?.status).toBe("open");
    expect(firstStop.openGate?.checkpointKey).toBeTruthy();
    expect(openedNotifications).toHaveLength(1);

    // Verify triage + spec runs executed so far
    const runsBeforeRestart = await store1.listRunsForBlueprintRun(task.id);
    expect(runsBeforeRestart.map((r) => r.stageName)).toEqual(["triage", "spec"]);
    expect(runsBeforeRestart[1]!.status).toBe("paused_on_gate");

    // Simulate process shutdown!
    store1.close();

    // === Process 2: Reopen DB, answer gate with 'revise', confirm loop back to spec with --resume ===
    const store2 = new SqliteStateStore(dbPath);
    const artifacts2 = new LocalFsArtifactStore(artifactsDir);
    const orch2 = new BlueprintOrchestrator({
      stateStore: store2,
      artifactStore: artifacts2,
      sandboxProvider: new LocalSandboxProvider(),
      secretProvider: new EnvSecretProvider({}),
      harnesses: { mock: new MockHarnessAdapter() },
      forceHarnessType: "mock",
      notifiers: [notifier],
    });

    const revisedGate = await orch2.respondToGate(firstStop.openGate!.id, {
      answer: "revise",
      note: "Add rollback migration SQL",
      answeredBy: "alice@example.com",
    });
    expect(revisedGate.status).toBe("answered");
    expect(resolvedNotifications).toHaveLength(1);

    const secondStop = await orch2.runUntilBlocked(task.id);
    expect(secondStop.task.status).toBe("waiting_on_gate");
    expect(secondStop.openGate?.gateName).toBe("schema_signoff");
    expect(secondStop.openGate?.id).not.toBe(firstStop.openGate!.id);

    const runsAfterRevise = await store2.listRunsForBlueprintRun(task.id);
    expect(runsAfterRevise.map((r) => r.stageName)).toEqual(["triage", "spec", "spec"]);
    // Confirm 2nd spec run resumed the same session from checkpoint!
    expect(runsAfterRevise[2]!.inputs?.resumed).toBe(true);
    expect(runsAfterRevise[2]!.harnessSessionId).toBe(runsAfterRevise[1]!.harnessSessionId);

    // === Process 3: Answer gate with 'approved' -> implement -> handoff -> end + scorer ===
    await orch2.respondToGate(secondStop.openGate!.id, {
      answer: "approved",
      note: "Looks great",
      answeredBy: "alice@example.com",
    });

    const finalOutcome = await orch2.runUntilBlocked(task.id);
    expect(finalOutcome.task.status).toBe("completed");
    expect(finalOutcome.openGate).toBeUndefined();

    const allRuns = await store2.listRunsForBlueprintRun(task.id);
    expect(allRuns.map((r) => `${r.stageName}:${r.workerName}`)).toEqual([
      "triage:task-worker",
      "spec:task-worker",
      "spec:task-worker",
      "implement:implementer",
      "handoff:foreman",
    ]);

    // Scorer 'Implementation Code Quality' targets stages: [implement] -> 1 score!
    expect(finalOutcome.scores).toHaveLength(1);
    expect(finalOutcome.scores[0]!.scorerName).toBe("Implementation Code Quality");
    expect(finalOutcome.scores[0]!.stageName).toBe("implement");
    expect(finalOutcome.scores[0]!.passed).toBe(true);

    const persistedScores = await store2.listScoresForBlueprintRun(task.id);
    expect(persistedScores).toHaveLength(1);

    // Confirm events recorded across stages & gates
    const events = await store2.listEvents({ blueprintRunId: task.id });
    expect(events.some((e) => e.event.kind === "gate_opened")).toBe(true);
    expect(events.some((e) => e.event.kind === "gate_answered")).toBe(true);
    expect(events.some((e) => e.event.kind === "stage_transition")).toBe(true);

    store2.close();
  });

  test("executes nested blueprint scopes by pushing and popping scopeStack", async () => {
    const dir = makeTempDir();
    const store = new SqliteStateStore(join(dir, "nested.db"));
    const artifacts = new LocalFsArtifactStore(join(dir, "artifacts"));

    const compiled = compileFactory(SAMPLE_FACTORY);
    if (!compiled.ok) throw new Error("Expected sample-factory to compile");
    const base = compiled.factory;

    // Construct a factory variant with a nested scope: entry -> review_scope (draft -> polish) -> end
    const nestedFactory: CompiledFactory = {
      ...base,
      blueprint: {
        worker: "task-worker",
        start: [{ stage: "entry" }],
        stages: {
          entry: {
            kind: "leaf",
            name: "entry",
            worker: "task-worker",
            prompt: "Entry stage",
            gates: [],
            to: [{ stage: "review_scope" }],
          },
          review_scope: {
            kind: "scope",
            name: "review_scope",
            worker: "implementer",
            start: [{ stage: "draft" }],
            stages: {
              draft: {
                kind: "leaf",
                name: "draft",
                worker: "implementer",
                prompt: "Draft inside scope",
                gates: [],
                to: [{ stage: "polish" }],
              },
              polish: {
                kind: "leaf",
                name: "polish",
                worker: "implementer",
                prompt: "Polish inside scope",
                gates: [],
                to: [{ stage: "end" }],
              },
            },
            gates: [],
            to: [{ stage: "end" }],
          },
        },
        stageIndex: {
          entry: { scopePath: [], worker: "task-worker", kind: "leaf" },
          review_scope: { scopePath: [], worker: "implementer", kind: "scope" },
          draft: { scopePath: ["review_scope"], worker: "implementer", kind: "leaf" },
          polish: { scopePath: ["review_scope"], worker: "implementer", kind: "leaf" },
        },
      },
    };

    const orch = new BlueprintOrchestrator({
      stateStore: store,
      artifactStore: artifacts,
      sandboxProvider: new LocalSandboxProvider(),
      secretProvider: new EnvSecretProvider({}),
      harnesses: { mock: new MockHarnessAdapter() },
      forceHarnessType: "mock",
      evaluator: new DeterministicBlueprintEvaluator(),
    });

    const task = await orch.startTask(nestedFactory, { prompt: "Run nested scope" });
    const outcome = await orch.runUntilBlocked(task.id);
    expect(outcome.task.status).toBe("completed");

    const runs = await store.listRunsForBlueprintRun(task.id);
    expect(runs.map((r) => `${r.scopePath.join("/")}:${r.stageName}`)).toEqual([
      ":entry",
      "review_scope:draft",
      "review_scope:polish",
    ]);

    store.close();
  });

  test("a task that reaches the stage limit fails, says why, and doesn't count groups", async () => {
    const dir = makeTempDir();
    const store = new SqliteStateStore(join(dir, "limit.db"));
    const compiled = compileFactory(SAMPLE_FACTORY);
    if (!compiled.ok) throw new Error("Expected sample-factory to compile");
    const leaf = (name: string, next: string): ResolvedBlueprintStage => ({
      kind: "leaf",
      name,
      worker: "implementer",
      prompt: name,
      gates: [],
      to: [{ stage: next }],
    });
    const factory = (lastStage: string): CompiledFactory => ({
      ...compiled.factory,
      scorers: {},
      blueprint: {
        worker: "task-worker",
        start: [{ stage: "build" }],
        stages: {
          build: {
            kind: "scope",
            name: "build",
            worker: "implementer",
            start: [{ stage: "code" }],
            stages: { code: leaf("code", "check"), check: leaf("check", "end") },
            gates: [],
            to: [{ stage: "release" }],
          },
          release: leaf("release", lastStage),
        },
        stageIndex: {
          build: { scopePath: [], worker: "implementer", kind: "scope" },
          code: { scopePath: ["build"], worker: "implementer", kind: "leaf" },
          check: { scopePath: ["build"], worker: "implementer", kind: "leaf" },
          release: { scopePath: [], worker: "implementer", kind: "leaf" },
        },
      },
    });
    const orch = new BlueprintOrchestrator({
      stateStore: store,
      artifactStore: new LocalFsArtifactStore(join(dir, "artifacts")),
      sandboxProvider: new LocalSandboxProvider(),
      secretProvider: new EnvSecretProvider({}),
      harnesses: { mock: new MockHarnessAdapter() },
      forceHarnessType: "mock",
      evaluator: new DeterministicBlueprintEvaluator(),
      maxSteps: 3,
    });
    const execute = async (lastStage: string) => {
      const task = await orch.startTask(factory(lastStage), { prompt: "Ship it" });
      return (await orch.runUntilBlocked(task.id)).task;
    };

    expect((await execute("end")).status).toBe("completed");

    const looping = await execute("build");
    expect(looping.status).toBe("failed");
    expect(looping.errorMessage).toStartWith("Stopped before 'code' after 3 stages");
    expect(await store.listRunsForBlueprintRun(looping.id)).toHaveLength(3);
    store.close();
  });

  test("executes non-blueprint factory directly via foreman and scores worker", async () => {
    const dir = makeTempDir();
    const store = new SqliteStateStore(join(dir, "nobp.db"));
    const artifacts = new LocalFsArtifactStore(join(dir, "artifacts"));

    const compiled = compileFactory(SAMPLE_FACTORY);
    if (!compiled.ok) throw new Error("Expected sample-factory to compile");
    const base = compiled.factory;
    const noBpFactory: CompiledFactory = {
      ...base,
      blueprint: undefined,
      scorers: {
        "Foreman Quality": {
          ...Object.values(base.scorers)[0]!,
          name: "Foreman Quality",
          target: { kind: "task" },
        },
      },
    };

    const orch = new BlueprintOrchestrator({
      stateStore: store,
      artifactStore: artifacts,
      sandboxProvider: new LocalSandboxProvider(),
      secretProvider: new EnvSecretProvider({}),
      harnesses: { mock: new MockHarnessAdapter() },
      forceHarnessType: "mock",
    });

    const task = await orch.startTask(noBpFactory, { prompt: "Quick foreman task" });
    const outcome = await orch.runUntilBlocked(task.id);
    expect(outcome.task.status).toBe("completed");
    expect(outcome.scores).toHaveLength(1);
    expect(outcome.scores[0]!.scorerName).toBe("Foreman Quality");
    expect(outcome.scores[0]!.passed).toBe(true);

    store.close();
  });
});
