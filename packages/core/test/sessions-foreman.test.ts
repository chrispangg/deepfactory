import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import { compileFactory } from "@deepagentsdk/factory-spec";
import { BlueprintOrchestrator, type ForemanConsultant, type ForemanAction } from "../src/index.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-sessions-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function writeMinimalFactory(
  dir: string,
  yaml: string,
  workers: Record<string, string> = { foreman: "foreman", builder: "implement", reviewer: "review" },
): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "factory.yaml"), yaml, "utf8");
  for (const [name, role] of Object.entries(workers)) {
    mkdirSync(join(dir, "workers", name), { recursive: true });
    writeFileSync(
      join(dir, "workers", name, "worker.md"),
      `---\ndescription: ${name}\nworkerRole: ${role}\n---\nYou are ${name}.\n`,
      "utf8",
    );
  }
}

const BUILD_REVIEW_FACTORY = `schemaVersion: "0.2.0"
name: build-review-test
repositories: []
workerDefaults:
  harness:
    type: claude-code
    model: claude-sonnet-4-6
blueprint:
  worker: foreman
  start:
    to: build
  stages:
    build:
      worker: builder
      prompt: Build the change.
      to: review
    review:
      worker: reviewer
      prompt: Review the change.
      gates:
        signoff:
          prompt: Is the change good?
          outputs: "'approved' or 'revise'."
      to:
        - stage: build
          when: "The answer is 'revise'."
        - stage: end
          when: "The answer is 'approved'."
`;

function makeOrchestrator(dir: string, extra: Partial<ConstructorParameters<typeof BlueprintOrchestrator>[0]> = {}) {
  const store = new SqliteStateStore(join(dir, "state.db"));
  const orchestrator = new BlueprintOrchestrator({
    stateStore: store,
    artifactStore: new LocalFsArtifactStore(join(dir, "artifacts")),
    sandboxProvider: new LocalSandboxProvider(),
    secretProvider: new EnvSecretProvider({}),
    harnesses: { mock: new MockHarnessAdapter() },
    forceHarnessType: "mock",
    ...extra,
  });
  return { store, orchestrator };
}

describe("task sessions (rules mode)", () => {
  test("workers get one conversation each; inline foreman stages join the root session", async () => {
    const dir = makeTempDir();
    const compiled = compileFactory(SAMPLE_FACTORY);
    if (!compiled.ok) throw new Error("sample factory must compile");
    const { store, orchestrator } = makeOrchestrator(dir);

    const task = await orchestrator.startTask(compiled.factory, {
      prompt: "Add a database schema migration for user preferences",
      triggerSource: "cli",
    });
    const sessions0 = await store.listSessionsForTask(task.id);
    expect(sessions0).toHaveLength(1);
    expect(sessions0[0]!.isRoot).toBe(true);
    expect(sessions0[0]!.workerName).toBe("foreman");

    const first = await orchestrator.runUntilBlocked(task.id);
    expect(first.openGate?.gateName).toBe("schema_signoff");

    const runs1 = await store.listRunsForTask(task.id);
    expect(runs1.map((r) => r.stageName)).toEqual(["triage", "spec"]);
    const sessions = await store.listSessionsForTask(task.id);
    const root = sessions.find((s) => s.isRoot)!;
    const taskWorker = sessions.find((s) => s.workerName === "task-worker")!;
    expect(taskWorker).toBeDefined();
    expect(taskWorker.parentSessionId).toBe(root.id);
    expect(runs1[0]!.sessionId).toBe(taskWorker.id);
    expect(runs1[1]!.sessionId).toBe(taskWorker.id);
    expect(runs1[1]!.inputs?.resumed).toBe(true);
    expect(runs1[1]!.harnessSessionId).toBe(runs1[0]!.harnessSessionId);

    await orchestrator.respondToGate(first.openGate!.id, { answer: "approved", note: "ok" });
    const done = await orchestrator.runUntilBlocked(task.id);
    expect(done.task.status).toBe("completed");

    const runs2 = await store.listRunsForTask(task.id);
    expect(runs2.map((r) => `${r.stageName}:${r.workerName}`)).toEqual([
      "triage:task-worker",
      "spec:task-worker",
      "implement:implementer",
      "handoff:foreman",
    ]);
    const implementer = (await store.listSessionsForTask(task.id)).find((s) => s.workerName === "implementer")!;
    expect(implementer).toBeDefined();
    expect(implementer.parentSessionId).toBe(root.id);
    expect(runs2[2]!.sessionId).toBe(implementer.id);
    expect(runs2[2]!.sessionId).not.toBe(taskWorker.id);
    // handoff is assigned to the foreman worker: it runs in the root session
    expect(runs2[3]!.sessionId).toBe(root.id);
    expect(runs2[3]!.inputs?.resumed).toBeUndefined();
  });

  test("a revision sent back to an earlier worker resumes that worker's session", async () => {
    const dir = makeTempDir();
    const factoryDir = join(dir, "factory");
    writeMinimalFactory(factoryDir, BUILD_REVIEW_FACTORY);
    const compiled = compileFactory(factoryDir);
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics));
    const { store, orchestrator } = makeOrchestrator(dir);

    const task = await orchestrator.startTask(compiled.factory, { prompt: "Make it", triggerSource: "cli" });
    const first = await orchestrator.runUntilBlocked(task.id);
    // build -> review -> gate (rules evaluator opens the gate because it matches 'approved'/'revise')
    expect(first.openGate?.gateName).toBe("signoff");

    const runs1 = await store.listRunsForTask(task.id);
    expect(runs1.map((r) => r.stageName)).toEqual(["build", "review"]);
    const builder = (await store.listSessionsForTask(task.id)).find((s) => s.workerName === "builder")!;
    expect(runs1[0]!.sessionId).toBe(builder.id);

    await orchestrator.respondToGate(first.openGate!.id, { answer: "revise", note: "fix tests" });
    const second = await orchestrator.runUntilBlocked(task.id);
    expect(second.openGate?.gateName).toBe("signoff");

    const runs2 = await store.listRunsForTask(task.id);
    expect(runs2.map((r) => r.stageName)).toEqual(["build", "review", "build", "review"]);
    // The new build run joins the builder's existing session and resumes its harness session.
    expect(runs2[2]!.sessionId).toBe(builder.id);
    expect(runs2[2]!.harnessSessionId).toBe(runs1[0]!.harnessSessionId);
    expect(runs2[2]!.inputs?.resumed).toBe(true);
  });
});

describe("agent foreman", () => {
  test("foreman decides transitions, opens gates, asks questions, and finishes", async () => {
    const dir = makeTempDir();
    const factoryDir = join(dir, "factory");
    writeMinimalFactory(factoryDir, BUILD_REVIEW_FACTORY);
    const compiled = compileFactory(factoryDir);
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics));

    const script: ForemanAction[] = [
      { kind: "decide", nextStage: "review", reason: "Build is done, review it." },
      { kind: "gate", gateName: "signoff" },
      // The revise answer is sent back to `build` by the deterministic send-back rules; this
      // consultation happens after the rebuild finishes.
      { kind: "question", question: "Which test command should the reviewer run?" },
      { kind: "decide", nextStage: "review", reason: "Second build done." },
      { kind: "gate", gateName: "signoff" },
      { kind: "finish", summary: "Approved and done." },
    ];
    const seen: Array<{ stage: string; history: string[]; answers: string[] }> = [];
    const consultant: ForemanConsultant = {
      async consult(ctx) {
        seen.push({
          stage: ctx.stageName,
          history: [...ctx.history],
          answers: ctx.gates.flatMap((g) => (g.answer ? [`${g.name}=${g.answer}`] : [])),
        });
        return script.shift() ?? { kind: "finish", summary: "fallback finish" };
      },
    };
    const { store, orchestrator } = makeOrchestrator(dir, { foreman: consultant });

    const task = await orchestrator.startTask(compiled.factory, { prompt: "Build and review", triggerSource: "cli" });
    const first = await orchestrator.runUntilBlocked(task.id);
    expect(first.openGate?.gateName).toBe("signoff");
    expect(first.task.status).toBe("waiting_on_gate");

    await orchestrator.respondToGate(first.openGate!.id, { answer: "revise", note: "please fix tests" });
    const second = await orchestrator.runUntilBlocked(task.id);
    // The send-back ran the rebuild, then the foreman asked an ad-hoc question.
    expect(second.openGate?.kind).toBe("question");
    expect(second.openGate?.prompt).toBe("Which test command should the reviewer run?");
    expect(seen.map((s) => s.stage)).toEqual(["build", "review", "build"]);

    await orchestrator.respondToGate(second.openGate!.id, { answer: "the repo's test suite", note: "" });
    const third = await orchestrator.runUntilBlocked(task.id);
    expect(third.task.status).toBe("waiting_on_gate");
    expect(third.openGate?.gateName).toBe("signoff");

    await orchestrator.respondToGate(third.openGate!.id, { answer: "approved", note: "LGTM" });
    const done = await orchestrator.runUntilBlocked(task.id);
    expect(done.task.status).toBe("completed");

    const runs = await store.listRunsForTask(task.id);
    expect(runs.map((r) => r.stageName)).toEqual(["build", "review", "build", "review"]);
    const events = await store.listEvents({ taskId: task.id });
    const transitions = events.filter((e) => e.event.kind === "stage_transition");
    expect(
      transitions.map((e) =>
        e.event.kind === "stage_transition" ? `${e.event.fromStage}->${e.event.toStage}` : "",
      ),
    ).toEqual(["build->review", "review->build", "build->review", "review->end"]);
  });

  test("agent-mode foreman runs as the root session's primary run; invalid replies fall back to rules", async () => {
    const dir = makeTempDir();
    const compiled = compileFactory(SAMPLE_FACTORY);
    if (!compiled.ok) throw new Error("sample factory must compile");
    const { store, orchestrator } = makeOrchestrator(dir, { blueprintForeman: "agent", maxForemanTurns: 6 });

    const task = await orchestrator.startTask(compiled.factory, {
      prompt: "Add a database schema migration for user preferences",
      triggerSource: "cli",
    });
    const first = await orchestrator.runUntilBlocked(task.id);
    // The mock foreman never returns an action, so after 3 invalid replies the evaluator decides.
    expect(first.openGate?.gateName).toBe("schema_signoff");
    const runs = await store.listRunsForTask(task.id);
    const foremanRun = runs.find((r) => r.workerName === "foreman");
    expect(foremanRun).toBeDefined();
    const sessions = await store.listSessionsForTask(task.id);
    const root = sessions.find((s) => s.isRoot)!;
    expect(foremanRun!.sessionId).toBe(root.id);
    expect(root.primaryRunId).toBe(foremanRun!.id);
    // Stage runs are children of the foreman run.
    const triage = runs.find((r) => r.stageName === "triage")!;
    expect(triage.parentRunId).toBe(foremanRun!.id);
    expect(triage.sessionId).not.toBe(root.id);

    // The foreman's control-tool recorder validates actions against the current stage.
    const bad = await orchestrator.recordForemanAction(foremanRun!.id, {
      kind: "decide",
      nextStage: "not-a-stage",
    });
    expect(bad.ok).toBe(false);
    const good = await orchestrator.recordForemanAction(foremanRun!.id, {
      kind: "decide",
      nextStage: "implement",
      reason: "Ship it.",
    });
    expect(good.ok).toBe(true);
    const recorded = await store.getRun(foremanRun!.id);
    expect((recorded?.outputs as { foremanAction?: { nextStage?: string } })?.foremanAction?.nextStage).toBe(
      "implement",
    );
  });

  test("foreman can message a worker session and hears the reply before deciding", async () => {
    const dir = makeTempDir();
    const factoryDir = join(dir, "factory");
    const yaml = `schemaVersion: "0.2.0"
name: message-worker-test
repositories: []
workerDefaults:
  harness:
    type: claude-code
    model: claude-sonnet-4-6
blueprint:
  worker: foreman
  start:
    to: build
  stages:
    build:
      worker: builder
      prompt: Build the change.
      to: end
`;
    writeMinimalFactory(factoryDir, yaml);
    const compiled = compileFactory(factoryDir);
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics));

    const actions: ForemanAction[] = [
      { kind: "message", worker: "builder", text: "Add a test for the edge case." },
      { kind: "finish", summary: "Done." },
    ];
    const histories: string[][] = [];
    const consultant: ForemanConsultant = {
      async consult(ctx) {
        histories.push([...ctx.history]);
        return actions.shift() ?? { kind: "finish", summary: "Done." };
      },
    };
    const { store, orchestrator } = makeOrchestrator(dir, { foreman: consultant });

    const task = await orchestrator.startTask(compiled.factory, { prompt: "Build it", triggerSource: "cli" });
    const done = await orchestrator.runUntilBlocked(task.id);
    expect(done.task.status).toBe("completed");
    // The second consultation saw the worker's reply in its history.
    expect(histories[1]!.some((line) => line.startsWith("Sent to builder"))).toBe(true);
    const runs = await store.listRunsForTask(task.id);
    const buildRun = runs.find((r) => r.stageName === "build")!;
    const messages = await store.listRunMessages(buildRun.id);
    expect(messages.some((m) => m.content.includes("Add a test for the edge case."))).toBe(true);
  });
});
