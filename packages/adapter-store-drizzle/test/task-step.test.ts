import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GateRecord, RunMessageRecord, RunRecord, StateStore } from "@specfoundry/protocol";
import type { CompiledFactory } from "@specfoundry/spec";
import { SQL } from "bun";
import { connectPgStateStore, SqliteStateStore } from "../src/index.ts";

const POSTGRES_URL = process.env.SPECFOUNDRY_TEST_POSTGRES_URL;
const DATABASES = POSTGRES_URL ? (["sqlite", "postgres"] as const) : (["sqlite"] as const);
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function createSqliteFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "specfoundry-step-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "state.db");
}

async function openStore(database: (typeof DATABASES)[number]): Promise<StateStore> {
  if (database === "sqlite") {
    const store = new SqliteStateStore(createSqliteFile());
    cleanups.push(() => store.close());
    return store;
  }
  const name = `step_${randomUUID().replaceAll("-", "")}`;
  const admin = new SQL(POSTGRES_URL!);
  await admin.unsafe(`CREATE DATABASE ${name}`);
  const url = new URL(POSTGRES_URL!);
  url.pathname = `/${name}`;
  const store = await connectPgStateStore(url.toString());
  cleanups.push(async () => {
    await store.close();
    await admin.unsafe(`DROP DATABASE ${name} WITH (FORCE)`);
    await admin.close();
  });
  return store;
}

const now = new Date().toISOString();

function createRun(id: string, extra: Partial<RunRecord> = {}): RunRecord {
  return {
    id,
    scopePath: [],
    workerName: "foreman",
    harnessType: "scripted",
    status: "queued",
    startedAt: now,
    ...extra,
  };
}

const createMessage = (runId: string): RunMessageRecord => ({
  id: `msg-${runId}`,
  runId,
  seq: 1,
  role: "user",
  content: "Go",
  status: "queued",
  createdAt: now,
});

const frame = (currentStage: string) => ({ scopePath: [], currentStage, scopeWorker: "foreman" });

/** A task that "me" works on. */
async function createTask(store: StateStore): Promise<void> {
  await store.saveSnapshot({
    id: "snap",
    factoryName: "f",
    compiledIr: { name: "f" } as CompiledFactory,
    createdAt: now,
  });
  await store.createTask({
    id: "task",
    snapshotId: "snap",
    triggerSource: "cli",
    prompt: "Go",
    status: "queued",
    scopeStack: [frame("one")],
    createdAt: now,
    updatedAt: now,
  });
  expect(await store.leaseTask("task", "me", 60_000)).toBe(true);
  expect((await store.getTask("task"))?.version).toBe(0);
}

describe.each(DATABASES)("state store (%s)", (database) => {
  test("saves a task's position, run and message together, once", async () => {
    const store = await openStore(database);
    await createTask(store);
    const step = {
      taskId: "task",
      leaseOwner: "me",
      version: 0,
      task: { scopeStack: [frame("two")] },
      run: { record: createRun("run-1", { taskId: "task" }), message: createMessage("run-1") },
    };
    expect(await store.commitTaskStep({ ...step, leaseOwner: "someone" })).toBe(false);
    expect(await store.commitTaskStep({ ...step, version: 1 })).toBe(false);
    expect(await store.listRunsForTask("task")).toEqual([]);

    expect(await store.commitTaskStep(step)).toBe(true);
    expect(await store.commitTaskStep(step)).toBe(false);
    expect(await store.getTask("task")).toMatchObject({ version: 1, scopeStack: [frame("two")] });
    expect(await store.listRunsForTask("task")).toHaveLength(1);
    expect(await store.listRunMessages("run-1")).toMatchObject([{ seq: 1, content: "Go" }]);
  });

  test("saves nothing of a step that fails halfway", async () => {
    const store = await openStore(database);
    await createTask(store);
    await store.createRun(createRun("run-1", { taskId: "task", status: "succeeded" }));
    const gate: GateRecord = {
      id: "gate",
      taskId: "task",
      runId: "run-1",
      stageName: "one",
      gateName: "ok",
      prompt: "Ok?",
      expectedOutputs: "",
      status: "open",
      createdAt: now,
    };
    const step = { taskId: "task", leaseOwner: "me", version: 0, gate } as const;
    await store.createGate({ ...gate, id: "taken" });
    const taken = { ...step, task: { status: "waiting_on_gate" }, gate: { ...gate, id: "taken" } } as const;
    await expect(store.commitTaskStep(taken)).rejects.toThrow();
    expect(await store.getTask("task")).toMatchObject({ version: 0, status: "queued" });
    expect((await store.getRun("run-1"))?.status).toBe("succeeded");

    expect(await store.commitTaskStep({ ...taken, gate })).toBe(true);
    expect((await store.getRun("run-1"))?.status).toBe("paused_on_gate");
  });

  test("hands out a queued run once, and never a stage that waits for its turn", async () => {
    const store = await openStore(database);
    await createTask(store);
    await store.createRun(createRun("stage", { taskId: "task" }));
    await store.createRun(createRun("child", { parentRunId: "parent" }));
    await store.createRun(createRun("other"));
    const claim = async (filter?: { parentRunIds: string[] }) =>
      (await store.claimNextRunnableRun("pool", 60_000, filter))?.id;

    expect(await claim({ parentRunIds: ["nobody"] })).toBeUndefined();
    expect(await claim({ parentRunIds: ["nobody", "parent"] })).toBe("child");
    expect(await claim()).toBe("other");
    expect(await claim()).toBeUndefined();

    expect(await store.claimRun("stage", "me", 60_000)).toBe(true);
    expect(await store.claimRun("stage", "someone", 60_000)).toBe(false);
    expect((await store.getRun("stage"))?.leaseOwner).toBe("me");
  });

  test("a stopped run can be queued again", async () => {
    const store = await openStore(database);
    await store.createRun(createRun("run"));
    await store.requestRunCancel("run", now);
    expect(await store.claimRun("run", "me", 60_000)).toBe(false);
    await store.updateRun("run", { errorCode: "OLD", errorMessage: "Old" });

    await store.requeueRun("run");
    const run = (await store.getRun("run"))!;
    expect(run.status).toBe("queued");
    expect([run.cancelRequestedAt, run.errorCode, run.errorMessage]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    expect(await store.claimRun("run", "me", 60_000)).toBe(true);
  });
});

test("SqliteStateStore opens a database from before tasks had a version", async () => {
  const path = createSqliteFile();
  const store = new SqliteStateStore(path);
  await createTask(store);
  store.close();
  const db = new Database(path);
  db.exec("ALTER TABLE tasks DROP COLUMN version");
  db.close();

  const upgraded = new SqliteStateStore(path);
  cleanups.push(() => upgraded.close());
  expect((await upgraded.getTask("task"))?.version).toBe(0);
  const step = { taskId: "task", leaseOwner: "me", version: 0, task: { scopeStack: [] } };
  expect(await upgraded.commitTaskStep(step)).toBe(true);
});
