import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import type { BlueprintRunRecord, FactoryRecord, RunRecord, TaskRecord } from "@deepagentsdk/factory-protocol";
import { compileFactory } from "@deepagentsdk/factory-spec";
import {
  BlueprintOrchestrator,
  CloudAgentRunEngine,
  ControlPlaneEventBus,
  createControlPlaneHandler,
  syncBlueprintRunFinishedToTasks,
  syncRunOutcomeToTasks,
} from "../src/index.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function createEnv() {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-task-runs-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const compiled = compileFactory(SAMPLE_FACTORY);
  if (!compiled.ok) throw new Error("Expected sample-factory to compile");
  const stateStore = new SqliteStateStore(join(dir, "state.db"));
  cleanups.push(() => stateStore.close());
  const artifactStore = new LocalFsArtifactStore(join(dir, "artifacts"));
  const sandboxProvider = new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") });
  const secretProvider = new EnvSecretProvider({ env: {} });
  const eventBus = new ControlPlaneEventBus();
  const harnesses = { mock: new MockHarnessAdapter() };
  const runEngine = new CloudAgentRunEngine({
    factory: compiled.factory,
    stateStore,
    artifactStore,
    sandboxProvider,
    secretProvider,
    harnesses,
    forceHarnessType: "mock",
    onRunEvent: (runId, event, meta) => {
      eventBus.publish({ type: "event", runId, seq: meta.seq, payload: event });
    },
    onRunUpdated: (run) => {
      eventBus.publish({ type: "run_updated", runId: run.id, payload: run });
    },
  });
  const orchestrator = new BlueprintOrchestrator({
    stateStore,
    artifactStore,
    sandboxProvider,
    secretProvider,
    harnesses,
    runEngine,
    forceHarnessType: "mock",
    onEvent: (blueprintRunId, event, meta) => {
      eventBus.publish({
        type: "event",
        blueprintRunId,
        ...(meta.runId ? { runId: meta.runId } : {}),
        payload: event,
      });
    },
  });
  const handler = createControlPlaneHandler({
    factory: compiled.factory,
    stateStore,
    artifactStore,
    orchestrator,
    runEngine,
    secretProvider,
    eventBus,
  });
  return { dir, factory: compiled.factory, stateStore, artifactStore, eventBus, runEngine, orchestrator, handler };
}

async function jsonCall<T = Record<string, unknown>>(
  handler: (req: Request) => Promise<Response>,
  path: string,
  init?: RequestInit,
): Promise<{ status: number; body: T; headers: Headers }> {
  const res = await handler(
    new Request(`http://127.0.0.1${path}`, {
      ...init,
      headers: {
        ...(init?.body ? { "content-type": "application/json" } : {}),
        ...(init?.headers ?? {}),
      },
    }),
  );
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as T, headers: res.headers };
}

async function createFactory(
  handler: (req: Request) => Promise<Response>,
  name = "Task Runs Factory",
): Promise<FactoryRecord> {
  const created = await jsonCall<{ factory: FactoryRecord }>(handler, "/api/v1/factories", {
    method: "POST",
    body: JSON.stringify({ name }),
  });
  expect(created.status).toBe(201);
  return created.body.factory;
}

async function waitUntil(predicate: () => Promise<boolean> | boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await Bun.sleep(20);
  }
  throw new Error("Timed out waiting for condition");
}

async function settleBlueprintRun(
  stateStore: SqliteStateStore,
  blueprintRunId: string,
): Promise<void> {
  await waitUntil(async () => {
    const run = await stateStore.getBlueprintRun(blueprintRunId);
    return Boolean(
      run &&
        (run.status === "waiting_on_gate" ||
          run.status === "completed" ||
          run.status === "failed" ||
          run.status === "cancelled"),
    );
  });
}

describe("Ticket 2: decoupled Tasks and unified Runs", () => {
  test("Task creation is non-triggering by default; optional start creates and links a top-level Run atomically", async () => {
    const { handler, stateStore, factory } = createEnv();
    const ws = await createFactory(handler);

    const plain = await jsonCall<{ task: TaskRecord }>(
      handler,
      `/api/v1/factories/${ws.id}/tasks`,
      { method: "POST", body: JSON.stringify({ title: "Plain board task" }) },
    );
    expect(plain.status).toBe(201);
    expect(plain.body.task.linkedRunIds).toEqual([]);
    expect(await stateStore.listRuns({ factoryId: ws.id })).toHaveLength(0);
    expect(await stateStore.listBlueprintRunsForFactory(ws.id)).toHaveLength(0);

    // Failed starts are rejected before creating a Task (no orphan rows).
    const badWorker = await jsonCall(
      handler,
      `/api/v1/factories/${ws.id}/tasks`,
      {
        method: "POST",
        body: JSON.stringify({
          title: "Bad worker",
          start: { kind: "agent", worker: "does-not-exist", prompt: "Nope" },
        }),
      },
    );
    expect(badWorker.status).toBe(400);
    expect(
      await stateStore.listTasks(ws.id, { limit: 200 }),
    ).toHaveLength(1);

    const badStage = await jsonCall(
      handler,
      `/api/v1/factories/${ws.id}/tasks`,
      {
        method: "POST",
        body: JSON.stringify({
          title: "Bad stage",
          start: { kind: "blueprint", startStage: "no_such_stage" },
        }),
      },
    );
    expect(badStage.status).toBe(400);
    expect(await stateStore.listTasks(ws.id, { limit: 200 })).toHaveLength(1);

    // Start a Blueprint Run atomically.
    const startedBp = await jsonCall<{ task: TaskRecord; run: BlueprintRunRecord & { kind: string } }>(
      handler,
      `/api/v1/factories/${ws.id}/tasks`,
      {
        method: "POST",
        body: JSON.stringify({
          title: "Blueprint task",
          description: "Build the feature",
          start: { kind: "blueprint", prompt: "Build it from the task" },
        }),
      },
    );
    expect(startedBp.status).toBe(201);
    expect(startedBp.body.run.kind).toBe("blueprint");
    expect(startedBp.body.run.id.startsWith("task-")).toBe(true);
    expect(startedBp.body.task.linkedRunIds).toEqual([startedBp.body.run.id]);
    expect(startedBp.body.task.status).toBe("in_progress");
    const storedBp = await stateStore.getBlueprintRun(startedBp.body.run.id);
    expect(storedBp?.prompt).toBe("Build it from the task");
    expect(storedBp?.triggerPayload?._taskId).toBe(startedBp.body.task.id);
    await settleBlueprintRun(stateStore, startedBp.body.run.id);

    // Start an Agent Run atomically.
    const startedAgent = await jsonCall<{ task: TaskRecord; run: RunRecord & { kind: string } }>(
      handler,
      `/api/v1/factories/${ws.id}/tasks`,
      {
        method: "POST",
        body: JSON.stringify({
          title: "Agent task",
          start: {
            kind: "agent",
            worker: "implementer",
            harness: "mock",
          },
        }),
      },
    );
    expect(startedAgent.status).toBe(201);
    expect(startedAgent.body.run.kind).toBe("agent");
    expect(startedAgent.body.run.id.startsWith("run-")).toBe(true);
    expect(startedAgent.body.task.linkedRunIds).toEqual([startedAgent.body.run.id]);
    expect(startedAgent.body.task.status).toBe("in_progress");
    const storedAgent = await stateStore.getRun(startedAgent.body.run.id);
    expect(storedAgent?.inputs?.taskId).toBe(startedAgent.body.task.id);
    expect(storedAgent?.inputs?.prompt).toContain("Agent task");

    // Unified detail resolves both kinds.
    const bpDetail = await jsonCall(handler, `/api/v1/runs/${startedBp.body.run.id}`);
    expect(bpDetail.status).toBe(200);
    expect(bpDetail.body.kind).toBe("blueprint");
    expect((bpDetail.body.run as Record<string, unknown>).kind).toBe("blueprint");
    expect(Array.isArray(bpDetail.body.stages)).toBe(true);
    expect(Array.isArray(bpDetail.body.gates)).toBe(true);

    const agentDetail = await jsonCall(handler, `/api/v1/runs/${startedAgent.body.run.id}`);
    expect(agentDetail.status).toBe(200);
    expect(agentDetail.body.kind).toBe("agent");
    expect((agentDetail.body.run as Record<string, unknown>).kind).toBe("agent");
    expect(Array.isArray(agentDetail.body.messages)).toBe(true);

    expect(factory.blueprint).toBeDefined();
  }, 30_000);

  test("nested Task runs endpoint lists runs in link order and refuses cancelled Tasks", async () => {
    const { handler, stateStore } = createEnv();
    const ws = await createFactory(handler, "Nested runs");
    const created = await jsonCall<{ task: TaskRecord }>(
      handler,
      `/api/v1/factories/${ws.id}/tasks`,
      { method: "POST", body: JSON.stringify({ title: "Multi-run task" }) },
    );
    const task = created.body.task;

    const first = await jsonCall<{ run: RunRecord & { kind: string } }>(
      handler,
      `/api/v1/factories/${ws.id}/tasks/${task.taskKey}/runs`,
      {
        method: "POST",
        body: JSON.stringify({ kind: "agent", worker: "implementer", harness: "mock", prompt: "First" }),
      },
    );
    expect(first.status).toBe(202);
    expect(first.body.run.kind).toBe("agent");

    const second = await jsonCall<{ run: BlueprintRunRecord & { kind: string } }>(
      handler,
      `/api/v1/factories/${ws.id}/tasks/${task.id}/runs`,
      {
        method: "POST",
        body: JSON.stringify({ kind: "blueprint", prompt: "Second" }),
      },
    );
    expect(second.status).toBe(202);
    expect(second.body.run.kind).toBe("blueprint");
    await settleBlueprintRun(stateStore, second.body.run.id);

    const listed = await jsonCall<{ runs: Array<{ id: string; kind: string; status: string }> }>(
      handler,
      `/api/v1/factories/${ws.id}/tasks/${task.taskKey}/runs`,
    );
    expect(listed.status).toBe(200);
    expect(listed.body.runs.map((run) => run.id)).toEqual([first.body.run.id, second.body.run.id]);
    expect(listed.body.runs.map((run) => run.kind)).toEqual(["agent", "blueprint"]);

    const activeTask = (await stateStore.getTask(ws.id, task.id))!;
    expect(activeTask.linkedRunIds).toEqual([first.body.run.id, second.body.run.id]);
    expect(activeTask.status).toBe("needs_you");

    // Failed lifecycle sync must not clobber a human done Task.
    const doneTask = await jsonCall<{ task: TaskRecord }>(
      handler,
      `/api/v1/factories/${ws.id}/tasks`,
      { method: "POST", body: JSON.stringify({ title: "Done task", status: "done" }) },
    );
    const startedOnDone = await jsonCall<{ run: { id: string } }>(
      handler,
      `/api/v1/factories/${ws.id}/tasks/${doneTask.body.task.id}/runs`,
      {
        method: "POST",
        body: JSON.stringify({ kind: "agent", worker: "implementer", harness: "mock", prompt: "Done" }),
      },
    );
    expect(startedOnDone.status).toBe(202);
    expect((await stateStore.getTask(ws.id, doneTask.body.task.id))?.status).toBe("done");

    // Cancelled Tasks refuse new runs (409).
    await jsonCall(handler, `/api/v1/factories/${ws.id}/tasks/${task.id}`, {
      method: "PATCH",
      body: JSON.stringify({ status: "cancelled" }),
    });
    const refused = await jsonCall<{ code: string }>(
      handler,
      `/api/v1/factories/${ws.id}/tasks/${task.id}/runs`,
      {
        method: "POST",
        body: JSON.stringify({ kind: "agent", worker: "implementer", harness: "mock", prompt: "Nope" }),
      },
    );
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe("TASK_CANCELLED");
  }, 30_000);

  test("canonical /api/v1/runs supports both kinds, filters, legacy aliases, and run subroutes", async () => {
    const { handler, stateStore, factory, orchestrator } = createEnv();
    const ws = await createFactory(handler, "Unified Runs");
    const taskCreated = await jsonCall<{ task: TaskRecord }>(
      handler,
      `/api/v1/factories/${ws.id}/tasks`,
      { method: "POST", body: JSON.stringify({ title: "Unified task" }) },
    );
    const task = taskCreated.body.task;

    // Blueprint Run via canonical route (async default).
    const bp = await jsonCall<{ run: BlueprintRunRecord & { kind: string }; kind: string }>(
      handler,
      "/api/v1/runs",
      {
        method: "POST",
        body: JSON.stringify({
          kind: "blueprint",
          prompt: "Blueprint via canonical",
          factoryId: ws.id,
          taskId: task.taskKey,
        }),
      },
    );
    expect(bp.status).toBe(202);
    expect(bp.body.kind).toBe("blueprint");
    expect(bp.body.run.kind).toBe("blueprint");
    expect(bp.body.run.id.startsWith("task-")).toBe(true);
    await settleBlueprintRun(stateStore, bp.body.run.id);
    expect((await stateStore.getTask(ws.id, task.id))?.linkedRunIds).toContain(bp.body.run.id);

    // Agent Run via canonical route with legacy projectTaskId alias.
    const agent = await jsonCall<{ run: RunRecord & { kind: string }; kind: string }>(
      handler,
      "/api/v1/runs",
      {
        method: "POST",
        body: JSON.stringify({
          prompt: "Agent via canonical",
          worker: "implementer",
          harness: "mock",
          factoryId: ws.id,
          projectTaskId: task.id,
        }),
      },
    );
    expect(agent.status).toBe(202);
    expect(agent.body.kind).toBe("agent");
    expect(agent.body.run.kind).toBe("agent");
    expect((await stateStore.getTask(ws.id, task.id))?.linkedRunIds).toContain(agent.body.run.id);

    // Listing defaults to Agent Runs, filters by kind/factory/task.
    const agentOnly = await jsonCall<{ runs: Array<{ id: string; kind: string }> }>(
      handler,
      `/api/v1/runs?factoryId=${ws.id}&standalone=true`,
    );
    expect(agentOnly.status).toBe(200);
    expect(agentOnly.body.runs.every((run) => run.kind === "agent")).toBe(true);
    expect(agentOnly.body.runs.some((run) => run.id === agent.body.run.id)).toBe(true);

    const blueprintOnly = await jsonCall<{ runs: Array<{ id: string; kind: string }> }>(
      handler,
      `/api/v1/runs?kind=blueprint&factoryId=${ws.id}`,
    );
    expect(blueprintOnly.status).toBe(200);
    expect(blueprintOnly.body.runs.map((run) => run.id)).toContain(bp.body.run.id);
    expect(blueprintOnly.body.runs.every((run) => run.kind === "blueprint")).toBe(true);

    const allKinds = await jsonCall<{ runs: Array<{ id: string; kind: string }> }>(
      handler,
      `/api/v1/runs?kind=all&factoryId=${ws.id}`,
    );
    expect(allKinds.status).toBe(200);
    expect(allKinds.body.runs.map((run) => run.kind)).toEqual(
      expect.arrayContaining(["agent", "blueprint"]),
    );
    const byTask = await jsonCall<{ runs: Array<{ id: string }> }>(
      handler,
      `/api/v1/runs?kind=all&factoryId=${ws.id}&taskId=${task.taskKey}`,
    );
    expect(byTask.body.runs.map((run) => run.id)).toEqual(
      expect.arrayContaining([bp.body.run.id, agent.body.run.id]),
    );

    // Events and stream resolve for Blueprint Runs.
    const bpEvents = await jsonCall<{ events: unknown[] }>(
      handler,
      `/api/v1/runs/${bp.body.run.id}/events`,
    );
    expect(bpEvents.status).toBe(200);
    expect(Array.isArray(bpEvents.body.events)).toBe(true);
    const bpStream = await handler(
      new Request(`http://127.0.0.1/api/v1/runs/${bp.body.run.id}/stream`),
    );
    expect(bpStream.status).toBe(200);
    const streamReader = bpStream.body!.getReader();
    const firstChunk = new TextDecoder().decode((await streamReader.read()).value);
    expect(firstChunk).toContain("event: connected");
    await streamReader.cancel();

    // Diff/files resolve the Blueprint Run's latest stage run.
    const bpDiff = await jsonCall<{ stats: unknown }>(
      handler,
      `/api/v1/runs/${bp.body.run.id}/diff`,
    );
    expect(bpDiff.status).toBe(200);
    expect(bpDiff.body.stats).toBeDefined();
    const bpFiles = await jsonCall<{ files: unknown[] }>(
      handler,
      `/api/v1/runs/${bp.body.run.id}/files`,
    );
    expect(bpFiles.status).toBe(200);
    expect(Array.isArray(bpFiles.body.files)).toBe(true);

    // Scores endpoints resolve for Blueprint Runs.
    const bpScores = await jsonCall<{ scores: unknown[]; missingScores: unknown[] }>(
      handler,
      `/api/v1/runs/${bp.body.run.id}/scores`,
    );
    expect(bpScores.status).toBe(200);
    expect(Array.isArray(bpScores.body.scores)).toBe(true);
    const bpScore = await jsonCall<{ scores: unknown[]; missingScores: unknown[] }>(
      handler,
      `/api/v1/runs/${bp.body.run.id}/score`,
      { method: "POST", body: JSON.stringify({}) },
    );
    expect(bpScore.status).toBe(201);
    expect(Array.isArray(bpScore.body.scores)).toBe(true);

    // Follow-ups on a Blueprint Run with no active stage run return clear guidance.
    const noActive = await jsonCall<{ code: string }>(
      handler,
      `/api/v1/runs/${bp.body.run.id}/followups`,
      { method: "POST", body: JSON.stringify({ content: "Continue" }) },
    );
    expect([400, 409]).toContain(noActive.status);
    expect(["NO_ACTIVE_STAGE_RUN", "AMBIGUOUS_STAGE_RUN"]).toContain(noActive.body.code);

    // Agent follow-up still works through the canonical route.
    const follow = await jsonCall<{ run: RunRecord }>(
      handler,
      `/api/v1/runs/${agent.body.run.id}/followups?sync=true`,
      { method: "POST", body: JSON.stringify({ content: "Follow up" }) },
    );
    expect(follow.status).toBe(200);
    expect(follow.body.run.status).toBe("succeeded");

    // Cancel/retry Blueprint Run routes.
    const directBp = await orchestrator.startTask(factory, {
      prompt: "Cancel and retry",
      factoryId: ws.id,
      triggerSource: "api",
    });
    const cancelled = await jsonCall<{ run: BlueprintRunRecord & { kind: string } }>(
      handler,
      `/api/v1/runs/${directBp.id}/cancel`,
      { method: "POST" },
    );
    expect(cancelled.status).toBe(202);
    expect(cancelled.body.run.kind).toBe("blueprint");
    expect(cancelled.body.run.status).toBe("cancelled");
    const retried = await jsonCall<{ run: BlueprintRunRecord & { kind: string } }>(
      handler,
      `/api/v1/runs/${directBp.id}/retry`,
      { method: "POST", body: JSON.stringify({ budget: { maxTaskTokens: 5000 } }) },
    );
    expect(retried.status).toBe(202);
    expect(retried.body.run.kind).toBe("blueprint");
    expect(retried.body.run.budget?.maxTaskTokens).toBe(5000);
    // Wait for the retried background run to stop at its gate before cleanup.
    await settleBlueprintRun(stateStore, directBp.id);

    // Agent /retry points to /followups.
    const agentRetry = await jsonCall<{ code: string }>(
      handler,
      `/api/v1/runs/${agent.body.run.id}/retry`,
      { method: "POST" },
    );
    expect(agentRetry.status).toBe(400);
    expect(agentRetry.body.code).toBe("RETRY_NOT_SUPPORTED");

    // Legacy /api/tasks routes keep shapes and deprecation headers.
    const legacyList = await jsonCall<{ tasks: Array<{ task: BlueprintRunRecord }> }>(
      handler,
      "/api/tasks",
    );
    expect(legacyList.status).toBe(200);
    expect(legacyList.headers.get("deprecation")).toBe("true");
    expect(legacyList.headers.get("link")).toContain("/api/v1/runs");
    expect(legacyList.body.tasks.some((item) => item.task.id === bp.body.run.id)).toBe(true);

    const legacyDetail = await jsonCall<{ task: BlueprintRunRecord; runs: unknown[] }>(
      handler,
      `/api/tasks/${bp.body.run.id}`,
    );
    expect(legacyDetail.status).toBe(200);
    expect(legacyDetail.headers.get("deprecation")).toBe("true");
    expect(legacyDetail.body.task.id).toBe(bp.body.run.id);
    expect(Array.isArray(legacyDetail.body.runs)).toBe(true);

    const legacyCreate = await jsonCall<{ task: BlueprintRunRecord }>(
      handler,
      "/api/tasks?sync=false",
      {
        method: "POST",
        body: JSON.stringify({ prompt: "Legacy create", taskId: task.id }),
      },
    );
    expect(legacyCreate.status).toBe(201);
    expect(legacyCreate.headers.get("deprecation")).toBe("true");
    expect(legacyCreate.body.task.id.startsWith("task-")).toBe(true);
    expect((await stateStore.getTask(ws.id, task.id))?.linkedRunIds).toContain(
      legacyCreate.body.task.id,
    );
    await settleBlueprintRun(stateStore, legacyCreate.body.task.id);

    // Legacy linkedTaskIds input is mapped into linkedRunIds; legacy responses expose linkedTaskIds.
    const canonicalWithLegacy = await jsonCall<{ task: TaskRecord }>(
      handler,
      `/api/v1/factories/${ws.id}/tasks`,
      {
        method: "POST",
        body: JSON.stringify({ title: "Legacy linked", linkedTaskIds: ["task-legacy-input"] }),
      },
    );
    expect(canonicalWithLegacy.body.task.linkedRunIds).toEqual(["task-legacy-input"]);
    expect((canonicalWithLegacy.body.task as unknown as Record<string, unknown>).linkedTaskIds).toBeUndefined();

    const legacyWorkspaceTask = await jsonCall<{
      task: TaskRecord & { linkedTaskIds?: string[]; workspaceId?: string };
    }>(handler, `/api/v1/workspaces/${ws.id}/tasks`, {
      method: "POST",
      body: JSON.stringify({
        title: "Legacy workspace linked",
        linkedTaskIds: ["task-old"],
        linkedRunIds: ["run-old"],
      }),
    });
    expect(legacyWorkspaceTask.status).toBe(201);
    expect(legacyWorkspaceTask.body.task.linkedRunIds).toEqual(["run-old", "task-old"]);
    expect(legacyWorkspaceTask.body.task.linkedTaskIds).toEqual(["task-old"]);
    expect(legacyWorkspaceTask.body.task.workspaceId).toBe(ws.id);

  }, 30_000);

  test("PR refs aggregate across agent runs, Blueprint final PR outcomes, and manual links", async () => {
    const { handler, stateStore, factory, orchestrator } = createEnv();
    const ws = await createFactory(handler, "PR aggregation");
    const created = await jsonCall<{ task: TaskRecord }>(
      handler,
      `/api/v1/factories/${ws.id}/tasks`,
      { method: "POST", body: JSON.stringify({ title: "Many PRs" }) },
    );
    const task = created.body.task;

    const agentRun = await jsonCall<{ run: RunRecord }>(
      handler,
      `/api/v1/factories/${ws.id}/tasks/${task.id}/runs`,
      {
        method: "POST",
        body: JSON.stringify({ kind: "agent", prompt: "Agent PR", worker: "implementer", harness: "mock" }),
      },
    );
    await stateStore.updateRun(agentRun.body.run.id, {
      status: "succeeded",
      gitOutcome: {
        branchName: "deepfactory/a",
        filesChanged: 1,
        insertions: 2,
        deletions: 0,
        prUrl: "https://github.com/acme/app/pull/101",
        prNumber: 101,
      },
    });
    const syncedAgent = await syncRunOutcomeToTasks(
      stateStore,
      (await stateStore.getRun(agentRun.body.run.id))!,
    );
    expect(syncedAgent[0]?.status).toBe("in_review");
    expect(syncedAgent[0]?.prRefs.map((pr) => pr.url)).toEqual([
      "https://github.com/acme/app/pull/101",
    ]);

    // Blueprint Run final PR is captured from a fresh stage-run lookup.
    const bp = await orchestrator.startTask(factory, {
      prompt: "Blueprint PR",
      factoryId: ws.id,
      taskId: task.id,
      triggerSource: "api",
    });
    await stateStore.createRun({
      id: "run-bp-stage",
      blueprintRunId: bp.id,
      factoryId: ws.id,
      scopePath: [],
      stageName: "implement",
      workerName: "implementer",
      harnessType: "mock",
      status: "succeeded",
      startedAt: new Date().toISOString(),
      repoSpec: { owner: "acme", name: "app", prDraft: false },
      gitOutcome: {
        filesChanged: 1,
        insertions: 3,
        deletions: 1,
        prUrl: "https://github.com/acme/app/pull/202",
        prNumber: 202,
      },
    });
    const syncedBp = await syncBlueprintRunFinishedToTasks(
      stateStore,
      bp,
      "completed",
      [],
    );
    const afterBp = await stateStore.getTask(ws.id, task.id);
    expect(afterBp?.prRefs.map((pr) => pr.url)).toEqual(
      expect.arrayContaining([
        "https://github.com/acme/app/pull/101",
        "https://github.com/acme/app/pull/202",
      ]),
    );
    expect(afterBp?.status).toBe("in_review");
    expect(syncedBp.length).toBeGreaterThan(0);

    // Manual PR link via PATCH is preserved and deduped by URL.
    const patched = await jsonCall<{ task: TaskRecord }>(
      handler,
      `/api/v1/factories/${ws.id}/tasks/${task.id}`,
      {
        method: "PATCH",
        body: JSON.stringify({
          prRefs: [
            { url: "https://github.com/acme/app/pull/101", state: "merged", title: "Manual title" },
            { url: "https://github.com/acme/app/pull/303", number: 303, state: "draft" },
          ],
        }),
      },
    );
    expect(patched.status).toBe(200);
    expect(patched.body.task.prRefs.map((pr) => pr.url)).toEqual([
      "https://github.com/acme/app/pull/101",
      "https://github.com/acme/app/pull/303",
    ]);

    // Blueprint detail and summary expose derived prUrl/prRefs.
    const bpDetail = await jsonCall<{ run: BlueprintRunRecord; prUrl?: string; prRefs?: unknown[] }>(
      handler,
      `/api/v1/runs/${bp.id}`,
    );
    expect(bpDetail.status).toBe(200);
    expect(bpDetail.body.prUrl).toBe("https://github.com/acme/app/pull/202");
    expect((bpDetail.body.run as BlueprintRunRecord).prUrl).toBe(
      "https://github.com/acme/app/pull/202",
    );
    const bpList = await jsonCall<{ runs: Array<{ id: string; prUrl?: string }> }>(
      handler,
      `/api/v1/runs?kind=blueprint&factoryId=${ws.id}`,
    );
    expect(bpList.body.runs.find((run) => run.id === bp.id)?.prUrl).toBe(
      "https://github.com/acme/app/pull/202",
    );
  }, 30_000);

  test("SSE schema 2 emits blueprint_run_created and task_updated; schema 1 keeps legacy names", async () => {
    const { handler, stateStore } = createEnv();
    const ws = await createFactory(handler, "SSE compatibility");

    const readFrame = async (
      reader: { read(): Promise<{ value?: Uint8Array; done: boolean }> },
      needle: string,
      limit = 6,
    ): Promise<string> => {
      let collected = "";
      for (let i = 0; i < limit; i++) {
        const { value, done } = await reader.read();
        if (done || !value) break;
        collected += new TextDecoder().decode(value);
        if (collected.includes(needle)) return collected;
      }
      return collected;
    };

    const sse2 = await handler(
      new Request(`http://127.0.0.1/api/events/stream?schema=2&factoryId=${ws.id}`),
    );
    const reader2 = sse2.body!.getReader();
    expect(await readFrame(reader2, "connected")).toContain("event: connected");
    const started = await jsonCall<{ task: TaskRecord }>(
      handler,
      `/api/v1/factories/${ws.id}/tasks`,
      {
        method: "POST",
        body: JSON.stringify({
          title: "SSE blueprint",
          start: { kind: "blueprint", prompt: "SSE run" },
        }),
      },
    );
    const frames2 = await readFrame(reader2, "event: task_updated");
    expect(frames2).toContain("event: blueprint_run_created");
    expect(frames2).toContain("event: task_updated");
    await reader2.cancel();
    await settleBlueprintRun(stateStore, started.body.task.linkedRunIds[0]!);

    const sse1 = await handler(
      new Request(`http://127.0.0.1/api/events/stream?schema=1&factoryId=${ws.id}`),
    );
    const reader1 = sse1.body!.getReader();
    expect(await readFrame(reader1, "connected")).toContain("event: connected");
    await jsonCall(handler, `/api/v1/factories/${ws.id}/tasks`, {
      method: "POST",
      body: JSON.stringify({ title: "Schema one board task" }),
    });
    const frame1 = await readFrame(reader1, "event: project_task_updated");
    expect(frame1).toContain("event: project_task_updated");
    await reader1.cancel();
  }, 30_000);
});
