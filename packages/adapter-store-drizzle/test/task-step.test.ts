import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  FactorySource,
  GateRecord,
  RunMessageRecord,
  RunRecord,
  StateStore,
  BlueprintRunSessionRecord,
} from "@deepagentsdk/factory-protocol";
import { getRepoKey } from "@deepagentsdk/factory-protocol";
import type { CompiledFactory } from "@deepagentsdk/factory-spec";
import { SQL } from "bun";
import { connectPgStateStore, SqliteStateStore } from "../src/index.ts";

const POSTGRES_URL = process.env.DEEPFACTORY_TEST_POSTGRES_URL;
const DATABASES = POSTGRES_URL ? (["sqlite", "postgres"] as const) : (["sqlite"] as const);
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function createSqliteFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-step-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "state.db");
}

async function openStore(database: (typeof DATABASES)[number]): Promise<StateStore> {
  return (await createDatabase(database)).open();
}

/** A database that a test can change with SQL and open again. */
async function createDatabase(database: (typeof DATABASES)[number]) {
  if (database === "sqlite") {
    const path = createSqliteFile();
    return {
      open: async (): Promise<StateStore> => {
        const store = new SqliteStateStore(path);
        cleanups.push(() => store.close());
        return store;
      },
      exec: async (sql: string) => {
        const db = new Database(path);
        db.exec(sql);
        db.close();
      },
    };
  }
  const name = `step_${randomUUID().replaceAll("-", "")}`;
  const admin = new SQL(POSTGRES_URL!);
  await admin.unsafe(`CREATE DATABASE ${name}`);
  const url = new URL(POSTGRES_URL!);
  url.pathname = `/${name}`;
  cleanups.push(async () => {
    await admin.unsafe(`DROP DATABASE ${name} WITH (FORCE)`);
    await admin.close();
  });
  return {
    open: async (): Promise<StateStore> => {
      const store = await connectPgStateStore(url.toString());
      cleanups.push(() => store.close());
      return store;
    },
    exec: async (sql: string) => {
      const db = new SQL(url.toString());
      await db.unsafe(sql);
      await db.close();
    },
  };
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
async function createBlueprintRun(store: StateStore): Promise<void> {
  await store.saveSnapshot({
    id: "snap",
    factoryName: "f",
    compiledIr: { name: "f" } as CompiledFactory,
    createdAt: now,
  });
  await store.createBlueprintRun({
    id: "task",
    snapshotId: "snap",
    triggerSource: "cli",
    prompt: "Go",
    status: "queued",
    scopeStack: [frame("one")],
    createdAt: now,
    updatedAt: now,
  });
  expect(await store.leaseBlueprintRun("task", "me", 60_000)).toBe(true);
  expect((await store.getBlueprintRun("task"))?.version).toBe(0);
}

describe.each(DATABASES)("state store (%s)", (database) => {
  test("keeps the model an agent said it used apart from the one asked for", async () => {
    const store = await openStore(database);
    await store.createRun(createRun("known", { model: "asked", reportedModel: "used" }));
    await store.createRun(createRun("silent"));
    expect(await store.getRun("known")).toMatchObject({ model: "asked", reportedModel: "used" });
    expect((await store.getRun("silent"))!.reportedModel).toBeUndefined();
    await store.updateRun("silent", { reportedModel: "used" });
    await store.updateRun("silent", { status: "succeeded" });
    expect((await store.getRun("silent"))!.reportedModel).toBe("used");
  });

  test("saves a task's position, run and message together, once", async () => {
    const store = await openStore(database);
    await createBlueprintRun(store);
    const step = {
      blueprintRunId: "task",
      leaseOwner: "me",
      version: 0,
      task: { scopeStack: [frame("two")] },
      run: { record: createRun("run-1", { blueprintRunId: "task" }), message: createMessage("run-1") },
    };
    expect(await store.commitBlueprintRunStep({ ...step, leaseOwner: "someone" })).toBe(false);
    expect(await store.commitBlueprintRunStep({ ...step, version: 1 })).toBe(false);
    expect(await store.listRunsForBlueprintRun("task")).toEqual([]);

    expect(await store.commitBlueprintRunStep(step)).toBe(true);
    expect(await store.commitBlueprintRunStep(step)).toBe(false);
    expect(await store.getBlueprintRun("task")).toMatchObject({ version: 1, scopeStack: [frame("two")] });
    expect(await store.listRunsForBlueprintRun("task")).toHaveLength(1);
    expect(await store.listRunMessages("run-1")).toMatchObject([{ seq: 1, content: "Go" }]);
  });

  test("keeps the factory version of a run, and the first snapshot saved with an id", async () => {
    const store = await openStore(database);
    await createBlueprintRun(store);
    const changed = { name: "changed" } as CompiledFactory;
    await store.saveSnapshot({ id: "snap", factoryName: "changed", compiledIr: changed, createdAt: now });
    expect((await store.getSnapshot("snap"))?.factoryName).toBe("f");

    await store.createRun(createRun("run", { factorySnapshotId: "snap" }));
    expect((await store.getRun("run"))?.factorySnapshotId).toBe("snap");
    await store.updateRun("run", { status: "succeeded" });
    expect((await store.getRun("run"))?.factorySnapshotId).toBe("snap");
  });

  test("opens a database from before runs had a factory version", async () => {
    const { open, exec } = await createDatabase(database);
    await (await open()).createRun(createRun("run"));
    await exec("ALTER TABLE runs DROP COLUMN factory_snapshot_id");

    const upgraded = await open();
    expect(await upgraded.getRun("run")).not.toHaveProperty("factorySnapshotId");
    await upgraded.updateRun("run", { factorySnapshotId: "snap" });
    expect((await (await open()).getRun("run"))?.factorySnapshotId).toBe("snap");
  });

  test("keeps the repo that a task's and a run's factory came from", async () => {
    const store = await openStore(database);
    const definitionSource: FactorySource = {
      codeForge: "github",
      owner: "acme",
      name: "shop",
      branch: "main",
      commit: "abc123",
    };
    await createBlueprintRun(store);
    const task = (await store.getBlueprintRun("task"))!;
    expect(task).not.toHaveProperty("definitionSource");
    await store.createBlueprintRun({ ...task, id: "repo-task", definitionSource });
    expect((await store.getBlueprintRun("repo-task"))?.definitionSource).toEqual(definitionSource);

    await store.createRun(createRun("server-run"));
    await store.createRun(createRun("repo-run", { definitionSource }));
    expect(await store.getRun("server-run")).not.toHaveProperty("definitionSource");
    expect((await store.getRun("repo-run"))?.definitionSource).toEqual(definitionSource);
  });

  test("saves nothing of a step that fails halfway", async () => {
    const store = await openStore(database);
    await createBlueprintRun(store);
    await store.createRun(createRun("run-1", { blueprintRunId: "task", status: "succeeded" }));
    const gate: GateRecord = {
      id: "gate",
      blueprintRunId: "task",
      runId: "run-1",
      stageName: "one",
      gateName: "ok",
      prompt: "Ok?",
      expectedOutputs: "",
      status: "open",
      createdAt: now,
    };
    const step = { blueprintRunId: "task", leaseOwner: "me", version: 0, gate } as const;
    await store.createGate({ ...gate, id: "taken" });
    const taken = { ...step, task: { status: "waiting_on_gate" }, gate: { ...gate, id: "taken" } } as const;
    await expect(store.commitBlueprintRunStep(taken)).rejects.toThrow();
    expect(await store.getBlueprintRun("task")).toMatchObject({ version: 0, status: "running" });
    expect((await store.getRun("run-1"))?.status).toBe("succeeded");

    expect(await store.commitBlueprintRunStep({ ...taken, gate })).toBe(true);
    expect((await store.getRun("run-1"))?.status).toBe("paused_on_gate");
  });

  test("hands out a queued run once, and never a stage that waits for its turn", async () => {
    const store = await openStore(database);
    await createBlueprintRun(store);
    await store.createRun(createRun("stage", { blueprintRunId: "task" }));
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

  test("passes over the runs of repos that have their share, however their names are spelled", async () => {
    const store = await openStore(database);
    const source: FactorySource = { codeForge: "azure-devops", owner: "\u00c9cole", name: "Shop", branch: "main", commit: "abc" };
    await store.createRun(createRun("busy-repo", { definitionSource: source }));
    await store.createRun(createRun("other-repo", { definitionSource: { ...source, name: "other" } }));
    await store.createRun(createRun("server"));
    const exceptRepos = [getRepoKey({ ...source, owner: "\u00e9COLE" }), "github/x/y"];
    const claimed: Array<string | undefined> = [];
    for (let i = 0; i < 3; i++) {
      claimed.push((await store.claimNextRunnableRun("pool", 60_000, { exceptRepos }))?.id);
    }
    expect(claimed).toEqual(["other-repo", "server", undefined]);
    expect((await store.claimNextRunnableRun("pool", 60_000, { exceptRepos: [] }))?.id).toBe("busy-repo");
  });

  test("each repo's spending adds up for each day, also when it comes at once", async () => {
    const store = await openStore(database);
    await Promise.all(Array.from({ length: 20 }, () => store.addRepoSpending("github/acme/shop", "2026-12-31", 0.25)));
    await store.addRepoSpending("github/acme/shop", "2027-01-01", 2);
    await store.addRepoSpending("github/acme/other", "2026-12-31", 3);
    expect(await store.addRepoSpending("github/acme/shop", "2026-12-31", 0)).toBe(5);
    expect(await store.addRepoSpending("github/acme/new", "2026-12-31", 0)).toBe(0);
  });

  test("the server's own requests for each task add up, also when they come at once", async () => {
    const store = await openStore(database);
    const use = { tokens: 1_000, costUsd: 0.25 };
    await Promise.all(Array.from({ length: 20 }, () => store.addServerModelUsage("task", use)));
    await store.addServerModelUsage("other", use);
    expect(await store.addServerModelUsage("task", { tokens: -500, costUsd: -1 })).toEqual({ tokens: 19_500, costUsd: 4 });
    expect(await store.addServerModelUsage("new", { tokens: 0, costUsd: 0 })).toEqual({ tokens: 0, costUsd: 0 });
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

  describe("starting a Blueprint with a new Task", () => {
    async function heldStart() {
      const db = await createDatabase(database);
      const store = await db.open();
      await store.saveSnapshot({
        id: "snap",
        factoryName: "f",
        compiledIr: { name: "f" } as CompiledFactory,
        createdAt: now,
      });
      const task = {
        id: "held",
        snapshotId: "snap",
        triggerSource: "task",
        prompt: "Go",
        status: "queued" as const,
        scopeStack: [frame("one")],
        createdAt: now,
        updatedAt: "2020-01-01T00:00:00.000Z",
      };
      const owner = "creating-server";
      await store.createBlueprintRun(task, { owner, expiresAt: new Date(Date.now() + 60_000).toISOString() });
      return { store, peer: await db.open(), task, owner };
    }

    test("only the owner can release a live start and release resets the idle timer", async () => {
      const { store, peer, task, owner } = await heldStart();
      expect(await peer.claimNextRunnableBlueprintRun("recovery", 60_000)).toBeNull();
      expect(await peer.leaseBlueprintRun(task.id, "other", 60_000)).toBe(false);
      expect(await peer.renewBlueprintRunLease(task.id, "other", 0)).toBe(false);
      expect(await peer.releaseBlueprintRunStart(task.id, "other")).toBe(false);
      expect(await store.renewBlueprintRunLease(task.id, owner, 60_000)).toBe(true);
      expect(await store.releaseBlueprintRunStart(task.id, owner)).toBe(true);
      expect(await store.releaseBlueprintRunStart(task.id, owner)).toBe(false);
      expect(await peer.claimNextRunnableBlueprintRun("recovery", 60_000)).toBeNull();
      expect(await store.leaseBlueprintRun(task.id, "orchestrator", 60_000)).toBe(true);
    });

    test("an expired, unpublished start cannot be leased for execution", async () => {
      const { store, peer, task, owner } = await heldStart();
      expect(await store.renewBlueprintRunLease(task.id, owner, 0)).toBe(true);
      expect(await peer.leaseBlueprintRun(task.id, "direct", 60_000)).toBe(false);
      const recovered = await peer.claimNextRunnableBlueprintRun("recovery", 60_000);
      expect(recovered).toMatchObject({ id: task.id, awaitingTaskCreation: true });
      expect(await store.renewBlueprintRunLease(task.id, owner, 60_000)).toBe(false);
      expect(await store.stopBlueprintRun(task.id, now, owner)).toBeNull();
      // A late publication ends the wait but cannot take the lease back or veto cancellation.
      expect(await peer.releaseBlueprintRunStart(task.id, "recovery")).toBe(false);
      expect((await store.getBlueprintRun(task.id))?.awaitingTaskCreation).toBe(true);
      expect(await store.releaseBlueprintRunStart(task.id, owner)).toBe(false);
      expect(await store.claimNextRunnableBlueprintRun("second", 60_000)).toBeNull();
      expect(await peer.stopBlueprintRun(task.id, now, "recovery")).toEqual([]);
      expect((await store.getBlueprintRun(task.id))?.status).toBe("cancelled");
    });
  });

  describe("stopping and retrying a task", () => {
    const gate: GateRecord = {
      id: "gate",
      blueprintRunId: "task",
      runId: "stage",
      stageName: "one",
      gateName: "ok",
      prompt: "Ok?",
      expectedOutputs: "",
      status: "open",
      createdAt: now,
    };
    const answer = { responseAnswer: "approved", answeredBy: "me", answeredAt: now };

    test("stops the whole tree of runs at once, and nothing outside it", async () => {
      const store = await openStore(database);
      await createBlueprintRun(store);
      const create = async (id: string, extra: Partial<RunRecord>) => {
        await store.createRun(createRun(id, extra));
        await store.appendRunMessage(createMessage(id));
      };
      await create("done", { blueprintRunId: "task", status: "succeeded" });
      await create("stage", { blueprintRunId: "task", status: "running" });
      await create("child", { parentRunId: "stage" });
      await create("grandchild", { parentRunId: "child", status: "running" });
      await create("late-child", { parentRunId: "done" });
      await create("other", {});
      const ids = (runs: RunRecord[] | null) => runs?.map((run) => run.id).sort();
      const tree = ["child", "done", "grandchild", "late-child", "stage"];
      expect(ids(await store.listRunTree("task"))).toEqual(tree);

      expect(ids(await store.stopBlueprintRun("task", now))).toEqual(tree.filter((id) => id !== "done"));
      const statuses = Object.fromEntries(
        (await store.listRunTree("task")).map((run) => [run.id, run.status]),
      );
      expect(statuses).toEqual({
        done: "succeeded",
        stage: "cancelling",
        child: "cancelled",
        grandchild: "cancelling",
        "late-child": "cancelled",
      });
      expect((await store.listRunMessages("child"))[0]?.status).toBe("cancelled");
      expect((await store.listRunMessages("stage"))[0]?.status).toBe("queued");
      expect((await store.getRun("other"))?.status).toBe("queued");

      const task = (await store.getBlueprintRun("task"))!;
      expect([task.status, task.version]).toEqual(["cancelled", 1]);
      expect(await store.stopBlueprintRun("task", now)).toBeNull();
      expect(await store.leaseBlueprintRun("task", "someone", 60_000)).toBe(false);
      expect(await store.renewBlueprintRunLease("task", "me", 60_000)).toBe(false);
      const step = { blueprintRunId: "task", leaseOwner: "me", version: 0, task: { status: "completed" } } as const;
      expect(await store.commitBlueprintRunStep(step)).toBe(false);
    });

    test("doesn't stop a task while its pull request is being opened", async () => {
      const store = await openStore(database);
      await createBlueprintRun(store);
      const outcome = { filesChanged: 1, insertions: 1, deletions: 0, pushStarted: true };
      await store.createRun(
        createRun("stage", { blueprintRunId: "task", status: "succeeded", gitOutcome: outcome }),
      );
      expect(await store.stopBlueprintRun("task", now)).toBeNull();
      expect((await store.getBlueprintRun("task"))?.status).toBe("running");
      await store.updateRun("stage", { gitOutcome: { ...outcome, pushed: true } });
      expect(await store.stopBlueprintRun("task", now)).toEqual([]);
    });

    test("closes an approval, and a retry opens it again", async () => {
      const store = await openStore(database);
      await createBlueprintRun(store);
      await store.createRun(createRun("stage", { blueprintRunId: "task", status: "succeeded" }));
      const step = { blueprintRunId: "task", leaseOwner: "me", version: 0, gate } as const;
      await store.commitBlueprintRunStep({ ...step, task: { status: "waiting_on_gate" } });

      expect(await store.stopBlueprintRun("task", now)).toEqual([]);
      expect((await store.getGate("gate"))?.status).toBe("expired");
      expect((await store.getRun("stage"))?.status).toBe("succeeded");
      expect(await store.answerGate("gate", answer)).toBe(false);

      const { version = 0, scopeStack } = (await store.getBlueprintRun("task"))!;
      const reopen = [{ gateId: "gate", runId: "stage" }];
      const retry = { blueprintRunId: "task", version, scopeStack, retriedAt: now, reopen, waits: true };
      expect(await store.retryBlueprintRun({ ...retry, version: version - 1 })).toBe(false);
      expect(await store.retryBlueprintRun(retry)).toBe(true);
      expect(await store.retryBlueprintRun(retry)).toBe(false);
      expect((await store.getBlueprintRun("task"))?.status).toBe("waiting_on_gate");
      expect((await store.getGate("gate"))?.status).toBe("open");
      expect((await store.getRun("stage"))?.status).toBe("paused_on_gate");
      expect(await store.answerGate("gate", answer)).toBe(true);
      expect((await store.getBlueprintRun("task"))?.status).toBe("running");
    });

    test("starts to wait only while none of its approvals has been answered", async () => {
      const store = await openStore(database);
      await createBlueprintRun(store);
      const commit = (version: number, step: object) =>
        store.commitBlueprintRunStep({ blueprintRunId: "task", leaseOwner: "me", version, task: {}, ...step });
      for (const name of ["one", "two"]) {
        await store.createRun(createRun(name, { blueprintRunId: "task", status: "succeeded" }));
      }
      await commit(0, { gate: { ...gate, id: "first", runId: "one" } });
      expect(await store.answerGate("first", answer)).toBe(true);

      // The second approval opens after the first was answered, and before anyone noticed.
      const second = { ...gate, id: "second", runId: "two" };
      expect(await commit(1, { task: { status: "waiting_on_gate", scopeStack: [frame("two")] }, gate: second })).toBe(true);
      expect(await store.getBlueprintRun("task")).toMatchObject({ status: "running", version: 2, scopeStack: [frame("two")] });
      expect(await store.renewBlueprintRunLease("task", "me", 60_000)).toBe(true);

      await store.updateRun("one", { status: "succeeded" });
      expect(await commit(2, { task: { status: "waiting_on_gate" } })).toBe(true);
      expect((await store.getBlueprintRun("task"))?.status).toBe("waiting_on_gate");
      expect(await store.answerGate("second", answer)).toBe(true);
      expect((await store.getBlueprintRun("task"))?.status).toBe("running");
    });

    test("retries only an ended task with nothing at work, and keeps its new limit", async () => {
      const store = await openStore(database);
      await createBlueprintRun(store);
      await store.createRun(createRun("stage", { blueprintRunId: "task", status: "running" }));
      const retry = async () => {
        const { version = 0 } = (await store.getBlueprintRun("task"))!;
        const budget = { maxTaskTokens: 5, maxTaskCostUsd: 0.5 };
        return store.retryBlueprintRun({ blueprintRunId: "task", version, scopeStack: [frame("one")], budget, retriedAt: now });
      };
      expect(await retry()).toBe(false);
      await store.stopBlueprintRun("task", now);
      expect(await retry()).toBe(false);
      await store.updateRun("stage", { status: "cancelled" });
      await store.updateBlueprintRun("task", { errorMessage: "It broke" });

      expect(await retry()).toBe(true);
      const task = (await store.getBlueprintRun("task"))!;
      expect(task).toMatchObject({ status: "running", budget: { maxTaskTokens: 5, maxTaskCostUsd: 0.5 } });
      expect(new Date(task.retriedAt!).toISOString()).toBe(now);
      expect(task.errorMessage).toBeUndefined();
      expect(await store.leaseBlueprintRun("task", "someone", 60_000)).toBe(true);
    });
  });

  describe("after a server stopped", () => {
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
    const lost = { status: "running", leaseOwner: "gone", leaseExpiresAt: ago(1) } as const;
    const held = { status: "running", leaseOwner: "busy", leaseExpiresAt: ago(-60_000) } as const;

    test("hands out each run it left unfinished once", async () => {
      const store = await openStore(database);
      await createBlueprintRun(store);
      await store.createRun(createRun("working", held));
      await store.createRun(createRun("stage", { ...lost, blueprintRunId: "task" }));
      await store.createRun(createRun("done", { ...lost, status: "succeeded" }));
      await store.createRun(createRun("waiting"));
      await store.createRun(createRun("cut-off", lost));
      await store.createRun(createRun("stopping", { ...lost, status: "cancelling" }));

      const claims = await Promise.all([1, 2, 3, 4].map((n) => store.claimCutOffRun(`server-${n}`, 60_000)));
      const claimed = claims.flatMap((run) => (run ? [run.id] : []));
      expect(claimed.sort()).toEqual(["cut-off", "stopping"]);
      expect(await store.claimCutOffRun("me", 60_000, "working")).toBeNull();

      // Once its task has ended, a run of one can only be a reply.
      await store.updateBlueprintRun("task", { status: "completed" });
      expect((await store.claimCutOffRun("me", 60_000))?.id).toBe("stage");
    });

    test("ends the run's token, and hands it out again if this server stops too", async () => {
      const store = await openStore(database);
      await store.createRun(createRun("run", lost));
      const before = Date.now();
      const run = (await store.claimCutOffRun("me", 60_000))!;
      expect(run).toMatchObject({ status: "running", leaseOwner: "me" });
      expect(Date.parse(run.finishedAt!)).toBeGreaterThanOrEqual(before);
      expect(Date.parse(run.leaseExpiresAt!)).toBeLessThanOrEqual(Date.now() + 30_000);
      await store.renewRunLease("run", "me", 0);
      expect((await store.claimCutOffRun("someone", 60_000))?.leaseOwner).toBe("someone");
    });

    test("queues the run again only for whoever holds it, and not after someone stops it", async () => {
      const store = await openStore(database);
      await store.createRun(createRun("run", lost));
      await store.claimCutOffRun("me", 60_000);
      expect(await store.restartRun("run", "gone", "msg")).toBe(false);
      expect(await store.restartRun("run", "me", "msg")).toBe(true);
      expect(await store.getRun("run")).toMatchObject({ status: "queued", restartedMessageId: "msg" });

      expect(await store.claimRun("run", "me", 60_000)).toBe(true);
      expect(await store.restartRun("run", "me")).toBe(true);
      expect((await store.getRun("run"))?.restartedMessageId).toBe("msg");
      await store.claimRun("run", "me", 60_000);
      await store.requestRunCancel("run", now);
      expect(await store.restartRun("run", "me", "other")).toBe(false);
      expect(await store.getRun("run")).toMatchObject({ status: "cancelling", restartedMessageId: "msg" });
    });

    test("settles a parent before its child runs, unless someone stopped those", async () => {
      const store = await openStore(database);
      await store.createRun(createRun("parent", { ...held, leaseExpiresAt: ago(-20_000) }));
      await store.createRun(createRun("child", { ...lost, parentRunId: "parent" }));
      await store.createRun(createRun("waiting", { parentRunId: "parent" }));
      expect(await store.claimCutOffRun("me", 60_000)).toBeNull();
      expect(await store.claimNextRunnableRun("me", 60_000)).toBeNull();

      await store.requestRunCancel("child", now);
      expect((await store.claimCutOffRun("me", 60_000))?.id).toBe("child");
      await store.renewRunLease("parent", "busy", 60_000);
      expect((await store.claimNextRunnableRun("me", 60_000))?.id).toBe("waiting");
    });

    test("hands out a run without a lease only if it's stopped or asked for, after a while", async () => {
      const store = await openStore(database);
      const createOld = (id: string, status: RunRecord["status"], idleMs: number) =>
        store.createRun(createRun(id, { status, updatedAt: ago(idleMs) }));
      await createOld("old", "running", 120_000);
      await createOld("recent", "cancelling", 1_000);
      expect(await store.claimCutOffRun("me", 60_000)).toBeNull();
      expect(await store.claimCutOffRun("me", 60_000, "recent")).toBeNull();
      expect((await store.claimCutOffRun("me", 60_000, "old"))?.id).toBe("old");
      await createOld("stopped", "cancelling", 120_000);
      expect((await store.claimCutOffRun("me", 60_000))?.id).toBe("stopped");
    });
  });
});

test("SqliteStateStore opens a database from before tasks had a version", async () => {
  const path = createSqliteFile();
  const store = new SqliteStateStore(path);
  await createBlueprintRun(store);
  store.close();
  const db = new Database(path);
  for (const column of ["version", "budget_json", "retried_at"]) {
    db.exec(`ALTER TABLE blueprint_runs DROP COLUMN ${column}`);
  }
  db.close();

  const upgraded = new SqliteStateStore(path);
  cleanups.push(() => upgraded.close());
  expect((await upgraded.getBlueprintRun("task"))?.version).toBe(0);
  const step = { blueprintRunId: "task", leaseOwner: "me", version: 0, task: { scopeStack: [] } };
  expect(await upgraded.commitBlueprintRunStep(step)).toBe(true);
});

test("SqliteStateStore opens a database from before runs kept the model an agent said it used", async () => {
  const path = createSqliteFile();
  const store = new SqliteStateStore(path);
  await store.createRun(createRun("old", { harnessType: "codex", model: "gpt-5-codex" }));
  store.close();
  const db = new Database(path);
  db.exec("ALTER TABLE runs DROP COLUMN reported_model");
  db.close();

  const upgraded = new SqliteStateStore(path);
  cleanups.push(() => upgraded.close());
  const old = (await upgraded.getRun("old"))!;
  expect(old).toMatchObject({ harnessType: "codex", model: "gpt-5-codex" });
  expect(old.reportedModel).toBeUndefined();
  await upgraded.updateRun("old", { reportedModel: "gpt-5-codex-1" });
  expect((await upgraded.getRun("old"))!.reportedModel).toBe("gpt-5-codex-1");
});

describe.each(DATABASES)("missing scores in %s", (database) => {
  const missing = { blueprintRunId: "task", scorerName: "Quality", reason: "The model didn't answer.", createdAt: now };
  const score = { label: "approve", score: 1, passed: true, rationale: "Fine", scorerName: "Quality", createdAt: now };

  test("the scorer's next try for the same run or task replaces one", async () => {
    const store = await openStore(database);
    await createBlueprintRun(store);
    const forRun = { ...missing, runId: "run", stageName: "build", model: "judge" };
    const other = { ...missing, scorerName: "Other", createdAt: new Date(Date.now() + 1000).toISOString() };
    for (const record of [forRun, other, { ...forRun, reason: "Too slow." }]) await store.saveMissingScore(record);
    expect(await store.listMissingScores({ blueprintRunId: "task" })).toEqual([{ ...forRun, reason: "Too slow." }, other]);
    expect(await store.listMissingScores({ runId: "run" })).toHaveLength(1);

    await store.saveMissingScore(missing);
    await store.saveScore({ ...score, id: "one", blueprintRunId: "task", runId: "run" });
    expect(await store.listMissingScores({ runId: "run" })).toEqual([]);
    expect(await store.listMissingScores({ blueprintRunId: "task" })).toHaveLength(2);
    await store.saveScore({ ...score, id: "two", blueprintRunId: "task" });
    expect(await store.listMissingScores({ blueprintRunId: "task" })).toEqual([other]);
    expect(await store.listScoresForBlueprintRun("task")).toHaveLength(2);
  });

  test("a benchmark trial can go without a score, and older ones keep theirs", async () => {
    const files = await createDatabase(database);
    const store = await files.open();
    await store.createBenchmarkRun({ id: "bench", suiteSlug: "s", suiteName: "S", factoryName: "f", status: "running", createdAt: now });
    const trial = { benchmarkRunId: "bench", suiteSlug: "s", configName: "c", taskSlug: "t", status: "succeeded", rationale: "Why", durationMs: 1 } as const;
    await store.saveBenchmarkTrial({ ...trial, id: "old", score: 0, passed: false, createdAt: now });
    await files.exec("ALTER TABLE benchmark_trials DROP COLUMN is_scored");

    const upgraded = await files.open();
    const later = new Date(Date.now() + 1000).toISOString();
    await upgraded.saveBenchmarkTrial({ ...trial, id: "new", score: null, passed: null, createdAt: later });
    expect(await upgraded.listBenchmarkTrials("bench")).toMatchObject([
      { id: "old", score: 0, passed: false },
      { id: "new", score: null, passed: null },
    ]);
  });
});

describe.each(DATABASES)("sessions and foreman fields (%s)", (database) => {
  test("stores worker sessions, run session ids, and question gates", async () => {
    const store = await openStore(database);
    await createBlueprintRun(store);
    const session: BlueprintRunSessionRecord = {
      id: "sess-1",
      blueprintRunId: "task",
      workerName: "foreman",
      isRoot: true,
      scopePath: [],
      createdAt: now,
      updatedAt: now,
    };
    await store.createSession(session);
    expect(await store.getSession("sess-1")).toEqual(session);
    expect(await store.listSessionsForBlueprintRun("task")).toEqual([session]);

    const child: BlueprintRunSessionRecord = {
      id: "sess-2",
      blueprintRunId: "task",
      workerName: "builder",
      parentSessionId: "sess-1",
      scopePath: ["build"],
      createdAt: now,
      updatedAt: now,
    };
    await store.createSession(child);
    expect(await store.listSessionsForBlueprintRun("task")).toEqual([session, child]);
    const updated = await store.updateSession("sess-1", {
      harnessSessionId: "harness-1",
      latestSnapshotKey: "snap-1",
      latestRunId: "run-1",
      primaryRunId: "run-1",
    });
    expect(updated).toMatchObject({
      harnessSessionId: "harness-1",
      latestSnapshotKey: "snap-1",
      latestRunId: "run-1",
      primaryRunId: "run-1",
    });
    expect(await store.updateSession("missing", { latestRunId: "x" })).toBeNull();

    await store.createRun(createRun("run-1", { blueprintRunId: "task", sessionId: "sess-1" }));
    expect((await store.getRun("run-1"))?.sessionId).toBe("sess-1");
    await store.updateRun("run-1", { sessionId: "sess-2" });
    expect((await store.getRun("run-1"))?.sessionId).toBe("sess-2");

    const gate: GateRecord = {
      id: "gate-1",
      blueprintRunId: "task",
      runId: "run-1",
      stageName: "build",
      gateName: "question",
      kind: "question",
      prompt: "Which test command?",
      expectedOutputs: "An answer",
      status: "open",
      createdAt: now,
    };
    await store.createGate(gate);
    expect(await store.getGate("gate-1")).toMatchObject({ kind: "question" });
  });
});
