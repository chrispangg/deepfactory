import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import type { BlueprintRunRecord, GateRecord, RunRecord, TaskRecord } from "@deepagentsdk/factory-protocol";
import { compileFactory } from "@deepagentsdk/factory-spec";
import {
  linkBlueprintRunToTask,
  linkRunToTask,
  syncBlueprintRunFinishedToTasks,
  syncBlueprintRunGateAnsweredToTasks,
  syncBlueprintRunGateOpenedToTasks,
  syncRunOutcomeToTasks,
  type TaskUpdateAction,
} from "../src/index.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");
const NOW = "2027-01-01T00:00:00.000Z";
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

async function setup(): Promise<SqliteStateStore> {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-task-sync-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = new SqliteStateStore(join(dir, "state.db"));
  cleanups.push(() => store.close());
  const compiled = compileFactory(SAMPLE_FACTORY);
  if (!compiled.ok) throw new Error("Expected sample-factory to compile");
  await store.saveSnapshot({
    id: "snap-1",
    factoryName: compiled.factory.name,
    compiledIr: compiled.factory,
    createdAt: NOW,
  });
  await store.createFactory({
    id: "ws-1",
    name: "Sync Factory",
    definitionMode: "auto",
    repos: [],
    status: "active",
    createdAt: NOW,
    updatedAt: NOW,
  });
  return store;
}

async function createTask(
  store: SqliteStateStore,
  id: string,
  overrides: Partial<Parameters<SqliteStateStore["createTask"]>[0]> = {},
): Promise<TaskRecord> {
  return store.createTask({
    id,
    factoryId: "ws-1",
    title: id,
    status: "queued",
    priority: "medium",
    tags: [],
    linkedRunIds: [],
    prRefs: [],
    createdAt: NOW,
    ...overrides,
  });
}

async function createRun(
  store: SqliteStateStore,
  id: string,
  overrides: Partial<RunRecord> = {},
): Promise<RunRecord> {
  const run: RunRecord = {
    id,
    factoryId: "ws-1",
    scopePath: [],
    workerName: "implementer",
    harnessType: "mock",
    status: "succeeded",
    startedAt: NOW,
    ...overrides,
  };
  await store.createRun(run);
  return run;
}

async function createBlueprintRun(
  store: SqliteStateStore,
  id: string,
  overrides: Partial<Omit<BlueprintRunRecord, "version">> = {},
): Promise<BlueprintRunRecord> {
  const task: BlueprintRunRecord = {
    id,
    snapshotId: "snap-1",
    factoryId: "ws-1",
    triggerSource: "api",
    prompt: "Blueprint run",
    status: "running",
    scopeStack: [],
    version: 0,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
  await store.createBlueprintRun(task);
  return task;
}

function gate(blueprintRunId: string, runId: string, id: string, status: GateRecord["status"] = "open"): GateRecord {
  return {
    id,
    blueprintRunId,
    runId,
    stageName: "review",
    gateName: "approval",
    prompt: "Approve?",
    expectedOutputs: "approved",
    status,
    createdAt: NOW,
  };
}

describe("task-run-sync", () => {
  test("links runs once, moves queued tasks to in_progress, and never overwrites human terminal states", async () => {
    const store = await setup();
    const task = await createTask(store, "task-a");
    const events: Array<{ status: TaskRecord["status"]; action: TaskUpdateAction }> = [];

    const linked = await linkRunToTask(store, "ws-1", "task-a", "run-1", (updated, action) =>
      events.push({ status: updated.status, action }),
    );
    expect(linked?.status).toBe("in_progress");
    expect(linked?.linkedRunIds).toEqual(["run-1"]);
    expect(events).toEqual([{ status: "in_progress", action: "updated" }]);

    // Re-linking the same run is a no-op: no update, no callback, same record.
    const unchanged = await linkRunToTask(store, "ws-1", "task-a", "run-1", (updated, action) =>
      events.push({ status: updated.status, action }),
    );
    expect(unchanged?.version).toBe(linked?.version);
    expect(events).toHaveLength(1);

    // Blueprint runs use the same unified list.
    const linkedBp = await linkBlueprintRunToTask(store, "ws-1", "task-a", "task-bp");
    expect(linkedBp?.linkedRunIds).toEqual(["run-1", "task-bp"]);

    // A human-closed task keeps its status but still gets the link.
    const done = await createTask(store, "task-done", { status: "done" });
    const linkedDone = await linkRunToTask(store, "ws-1", "task-done", "run-done");
    expect(done.status).toBe("done");
    expect(linkedDone?.status).toBe("done");
    expect(linkedDone?.linkedRunIds).toEqual(["run-done"]);

    expect(await linkRunToTask(store, "ws-1", "missing", "run-x")).toBeNull();
  });

  test("run outcome sync applies one PR/status policy across linked tasks", async () => {
    const store = await setup();

    // Succeeded with a PR -> in_review with prRefs populated.
    await createTask(store, "task-pr", { status: "in_progress", linkedRunIds: ["run-pr"] });
    const prRun = await createRun(store, "run-pr", {
      status: "succeeded",
      title: "Add feature",
      repoSpec: { codeForge: "github", owner: "acme", name: "app", prDraft: true },
      gitOutcome: {
        branchName: "deepfactory/run-pr",
        filesChanged: 1,
        insertions: 1,
        deletions: 0,
        prUrl: "https://github.com/acme/app/pull/101",
        prNumber: 101,
      },
    });
    const syncedPr = await syncRunOutcomeToTasks(store, prRun);
    expect(syncedPr).toHaveLength(1);
    expect(syncedPr[0]?.status).toBe("in_review");
    expect(syncedPr[0]?.prRefs).toEqual([
      {
        url: "https://github.com/acme/app/pull/101",
        number: 101,
        repo: "acme/app",
        title: "Add feature",
        state: "draft",
      },
    ]);

    // Succeeded without a PR -> done only when no other linked work is active.
    await createTask(store, "task-done", { status: "in_progress", linkedRunIds: ["run-done"] });
    const doneRun = await createRun(store, "run-done", { status: "succeeded" });
    expect((await syncRunOutcomeToTasks(store, doneRun))[0]?.status).toBe("done");

    await createTask(store, "task-busy", { status: "in_progress", linkedRunIds: ["run-done-2", "task-other"] });
    const doneRun2 = await createRun(store, "run-done-2", { status: "succeeded" });
    await createBlueprintRun(store, "task-other", { status: "running" });
    expect(await syncRunOutcomeToTasks(store, doneRun2)).toEqual([]);
    expect((await store.getTask("ws-1", "task-busy"))?.status).toBe("in_progress");

    // Failed -> needs_you, unless another linked run is still active.
    await createTask(store, "task-failed", { status: "in_progress", linkedRunIds: ["run-failed"] });
    const failedRun = await createRun(store, "run-failed", { status: "failed" });
    expect((await syncRunOutcomeToTasks(store, failedRun))[0]?.status).toBe("needs_you");

    await createTask(store, "task-busy-failed", { status: "in_progress", linkedRunIds: ["run-failed-2", "task-other"] });
    const failedRun2 = await createRun(store, "run-failed-2", { status: "failed" });
    expect(await syncRunOutcomeToTasks(store, failedRun2)).toEqual([]);
    expect((await store.getTask("ws-1", "task-busy-failed"))?.status).toBe("in_progress");

    // Human terminal states are never clobbered.
    await createTask(store, "task-cancelled", { status: "cancelled", linkedRunIds: ["run-fail-3"] });
    const failRun3 = await createRun(store, "run-fail-3", { status: "failed" });
    expect(await syncRunOutcomeToTasks(store, failRun3)).toEqual([]);
    expect((await store.getTask("ws-1", "task-cancelled"))?.status).toBe("cancelled");

    // Legacy explicit taskId link is followed and recorded in linkedRunIds.
    await createTask(store, "task-legacy", { status: "in_progress" });
    const legacyRun = await createRun(store, "run-legacy", {
      status: "succeeded",
      inputs: { taskId: "task-legacy" },
    });
    const syncedLegacy = await syncRunOutcomeToTasks(store, legacyRun);
    expect(syncedLegacy[0]?.linkedRunIds).toEqual(["run-legacy"]);
    expect(syncedLegacy[0]?.status).toBe("done");

    // Blueprint stage runs are not synced on their own.
    const stageRun = await createRun(store, "run-stage", { blueprintRunId: "task-other", status: "succeeded" });
    expect(await syncRunOutcomeToTasks(store, stageRun)).toEqual([]);
  });

  test("blueprint gate sync moves needs_you tasks only while a gate is open", async () => {
    const store = await setup();
    const blueprint = await createBlueprintRun(store, "task-gate");
    await createTask(store, "task-gated", { status: "in_progress", linkedRunIds: ["task-gate"] });
    await createTask(store, "task-gated-done", { status: "done", linkedRunIds: ["task-gate"] });
    await createRun(store, "run-stage", { blueprintRunId: "task-gate", status: "paused_on_gate" });
    const openGate = gate("task-gate", "run-stage", "gate-open");
    await store.createGate(openGate);

    const opened = await syncBlueprintRunGateOpenedToTasks(store, blueprint, openGate);
    expect(opened.map((item) => item.id)).toEqual(["task-gated"]);
    expect((await store.getTask("ws-1", "task-gated"))?.status).toBe("needs_you");
    expect((await store.getTask("ws-1", "task-gated-done"))?.status).toBe("done");

    // An open gate keeps the task in needs_you.
    expect(await syncBlueprintRunGateAnsweredToTasks(store, blueprint)).toEqual([]);
    expect((await store.getTask("ws-1", "task-gated"))?.status).toBe("needs_you");

    // Answering the last gate moves a needs_you task back to in_progress.
    await store.answerGate("gate-open", {
      responseAnswer: "approved",
      answeredBy: "human",
      answeredAt: NOW,
    });
    const answered = await syncBlueprintRunGateAnsweredToTasks(store, blueprint);
    expect(answered.map((item) => item.id)).toEqual(["task-gated"]);
    expect((await store.getTask("ws-1", "task-gated"))?.status).toBe("in_progress");
    expect((await store.getTask("ws-1", "task-gated-done"))?.status).toBe("done");
    expect((await store.getTask("ws-1", "task-gated"))?.linkedRunIds).toEqual(["task-gate"]);
  });

  test("blueprint finish aggregates fresh stage PRs and respects other active work", async () => {
    const store = await setup();
    const blueprint = await createBlueprintRun(store, "task-finish");
    await createRun(store, "run-stage-pr", {
      blueprintRunId: "task-finish",
      status: "succeeded",
      repoSpec: { codeForge: "github", owner: "acme", name: "app" },
      gitOutcome: {
        branchName: "deepfactory/finish",
        filesChanged: 2,
        insertions: 5,
        deletions: 1,
        prUrl: "https://github.com/acme/app/pull/202",
        prNumber: 202,
      },
    });
    await createTask(store, "task-finish-linked", {
      status: "in_progress",
      linkedRunIds: ["task-finish"],
      prRefs: [{ url: "https://github.com/acme/app/pull/202", state: "open" }],
    });

    // Fresh store lookup finds the stage PR even when the caller passes no runs.
    const finished = await syncBlueprintRunFinishedToTasks(store, blueprint, "completed", []);
    expect(finished).toHaveLength(1);
    expect(finished[0]?.status).toBe("in_review");
    expect(finished[0]?.prRefs.map((pr) => pr.url)).toEqual(["https://github.com/acme/app/pull/202"]);

    // Completed without a PR waits while another linked run is active, then finishes.
    await createTask(store, "task-wait", { status: "in_progress", linkedRunIds: ["task-no-pr", "run-active"] });
    await createRun(store, "run-active", { status: "running" });
    const noPrBlueprint = await createBlueprintRun(store, "task-no-pr");
    expect(await syncBlueprintRunFinishedToTasks(store, noPrBlueprint, "completed", [])).toEqual([]);
    const activeRun = (await store.getRun("run-active"))!;
    activeRun.status = "cancelled";
    await store.updateRun(activeRun.id, { status: "cancelled" });
    const afterActive = await syncBlueprintRunFinishedToTasks(store, noPrBlueprint, "completed", []);
    expect(afterActive[0]?.status).toBe("done");

    // Failed moves to needs_you unless another linked run is active.
    await createTask(store, "task-failed-bp", { status: "in_progress", linkedRunIds: ["task-failed"] });
    const failedBlueprint = await createBlueprintRun(store, "task-failed");
    expect((await syncBlueprintRunFinishedToTasks(store, failedBlueprint, "failed", []))[0]?.status).toBe("needs_you");

    await createTask(store, "task-failed-bp-busy", { status: "in_progress", linkedRunIds: ["task-failed-busy", "run-still-active"] });
    await createRun(store, "run-still-active", { status: "queued" });
    const failedBusyBlueprint = await createBlueprintRun(store, "task-failed-busy");
    expect(await syncBlueprintRunFinishedToTasks(store, failedBusyBlueprint, "failed", [])).toEqual([]);

    // Cancelled and human-terminal tasks keep their status.
    await createTask(store, "task-cancelled-bp", { status: "in_progress", linkedRunIds: ["task-cancelled"] });
    const cancelledBlueprint = await createBlueprintRun(store, "task-cancelled");
    expect(await syncBlueprintRunFinishedToTasks(store, cancelledBlueprint, "cancelled", [])).toEqual([]);
    expect((await store.getTask("ws-1", "task-cancelled-bp"))?.status).toBe("in_progress");

    await createTask(store, "task-human-done", { status: "done", linkedRunIds: ["task-done-bp"] });
    const doneBlueprint = await createBlueprintRun(store, "task-done-bp");
    expect(await syncBlueprintRunFinishedToTasks(store, doneBlueprint, "failed", [])).toEqual([]);
    expect((await store.getTask("ws-1", "task-human-done"))?.status).toBe("done");
  });
});
