import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import {
  assertArtifactStoreConformance,
  type StateStore,
  type TaskStatus,
} from "@deepagentsdk/factory-protocol";
import { compileFactory, type CompiledFactory } from "@deepagentsdk/factory-spec";
import {
  BunPgQueryExecutor,
  connectPgStateStore,
  LocalFsArtifactStore,
  migratePgStateStore,
  PgStateStore,
  splitSqlStatements,
  SqliteStateStore,
  type PgQueryExecutor,
} from "../src/index.ts";

const SAMPLE_FACTORY = join(import.meta.dir, "../../../examples/sample-factory");
const POSTGRES_URL = process.env.DEEPFACTORY_TEST_POSTGRES_URL;
const DATABASES = POSTGRES_URL ? (["sqlite", "postgres"] as const) : (["sqlite"] as const);
const tempDirs: string[] = [];
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("packages/adapter-store-drizzle", () => {
  test("LocalFsArtifactStore passes ArtifactStore conformance suite and blocks traversal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "deepfactory-artifacts-"));
    tempDirs.push(dir);
    const store = new LocalFsArtifactStore(dir);
    await assertArtifactStoreConformance(store);

    await expect(store.put("../escape.bin", new Uint8Array([1]))).rejects.toThrow("escapes artifact root");
  });

  test("SqliteStateStore persists snapshots, tasks, leases, runs, gates, events, and scores", async () => {
    const dir = mkdtempSync(join(tmpdir(), "deepfactory-sqlite-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "state.db");

    const compiled = compileFactory(SAMPLE_FACTORY);
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;

    const store = new SqliteStateStore(dbPath);
    try {
      const now = new Date().toISOString();
      await store.saveSnapshot({
        id: "snap-1",
        factoryName: compiled.factory.name,
        compiledIr: compiled.factory,
        createdAt: now,
      });

      await store.createTask({
        id: "task-1",
        snapshotId: "snap-1",
        triggerSource: "cli",
        prompt: "Test task",
        status: "queued",
        scopeStack: [{ scopePath: [], currentStage: "triage", scopeWorker: "foreman" }],
        createdAt: now,
        updatedAt: new Date(Date.now() - 60_000).toISOString(),
      });

      // Lease claim succeeds once and prevents a second worker from double-claiming
      const claimed = await store.claimNextRunnableTask("worker-a", 30_000);
      expect(claimed?.id).toBe("task-1");
      expect(claimed?.status).toBe("running");

      const secondClaim = await store.claimNextRunnableTask("worker-b", 30_000);
      expect(secondClaim).toBeNull();

      await store.createRun({
        id: "run-1",
        taskId: "task-1",
        scopePath: [],
        stageName: "spec",
        workerName: "task-worker",
        harnessType: "mock",
        status: "paused_on_gate",
        startedAt: now,
      });

      await store.createGate({
        id: "gate-1",
        taskId: "task-1",
        runId: "run-1",
        stageName: "spec",
        gateName: "schema_signoff",
        prompt: "Approve schema?",
        expectedOutputs: "approved or revise",
        status: "open",
        checkpointKey: "checkpoints/task-1/run-1.json",
        createdAt: now,
      });

      expect((await store.listOpenGates()).length).toBe(1);
      await store.answerGate("gate-1", {
        responseAnswer: "approved",
        responseNote: "LGTM",
        answeredBy: "alice",
        answeredAt: now,
      });
      expect((await store.listOpenGates()).length).toBe(0);

      const ev1 = await store.appendEvent({
        taskId: "task-1",
        runId: "run-1",
        stageName: "spec",
        event: { kind: "assistant_text", text: "Drafted spec" },
        ts: now,
      });
      expect(ev1.seq).toBe(1);
      expect((await store.listEvents({ taskId: "task-1", stageName: "spec" })).length).toBe(1);

      await store.saveScore({
        id: "score-1",
        taskId: "task-1",
        runId: "run-1",
        stageName: "spec",
        scorerName: "Implementation Code Quality",
        label: "approve",
        score: 1.0,
        passed: true,
        rationale: "Clean diff and passing tests.",
        createdAt: now,
      });
      expect((await store.listScoresForTask("task-1"))[0]?.passed).toBe(true);
    } finally {
      store.close();
    }

    // Re-open SQLite file to verify persistence across process restarts
    const reopened = new SqliteStateStore(dbPath);
    try {
      const task = await reopened.getTask("task-1");
      expect(task?.id).toBe("task-1");
      const gate = await reopened.getGate("gate-1");
      expect(gate?.responseAnswer).toBe("approved");
    } finally {
      reopened.close();
    }
  });

  test("SqliteStateStore opens a database from before tasks kept an error, then saves one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "deepfactory-sqlite-old-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "state.db");
    new SqliteStateStore(dbPath).close();
    const old = new Database(dbPath);
    old.exec("ALTER TABLE tasks DROP COLUMN error_message");
    old.exec(
      `INSERT INTO factory_snapshots (id, factory_name, compiled_ir_json, created_at) VALUES ('s', 'f', '{}', '2026-12-01');
       INSERT INTO tasks (id, snapshot_id, trigger_source, prompt, status, scope_stack_json, created_at, updated_at)
       VALUES ('old', 's', 'cli', 'Old task', 'running', '[]', '2026-12-01', '2026-12-01');`,
    );
    old.close();

    const store = new SqliteStateStore(dbPath);
    expect(await store.getTask("old")).not.toHaveProperty("errorMessage");
    await store.updateTask("old", { status: "failed", errorMessage: "Reached the limit." });
    expect(await store.getTask("old")).toMatchObject({
      status: "failed",
      errorMessage: "Reached the limit.",
    });
    store.close();
  });

  test("SqliteStateStore only hands over tasks that nobody is working on", async () => {
    const dir = mkdtempSync(join(tmpdir(), "deepfactory-leases-"));
    tempDirs.push(dir);
    const store = new SqliteStateStore(join(dir, "state.db"));
    const compiled = compileFactory(SAMPLE_FACTORY);
    if (!compiled.ok) throw new Error("The sample factory doesn't compile");
    const TTL = 30_000;
    const at = (msFromNow: number) => new Date(Date.now() + msFromNow).toISOString();
    const base = { snapshotId: "snap-1", triggerSource: "cli", prompt: "Test", scopeStack: [] };
    const claim = async () => (await store.claimNextRunnableTask("claimer", TTL))?.id;
    try {
      await store.saveSnapshot({
        id: "snap-1",
        factoryName: compiled.factory.name,
        compiledIr: compiled.factory,
        createdAt: at(0),
      });
      const createTask = async (id: string, status: TaskStatus, updatedAt: string) => {
        await store.createTask({ ...base, id, status, createdAt: updatedAt, updatedAt });
      };

      // Another server created it and is about to start it.
      await createTask("new", "queued", at(0));
      expect(await claim()).toBeUndefined();

      await createTask("leased", "running", at(-60_000));
      expect(await store.leaseTask("leased", "owner", TTL)).toBe(true);
      expect(await store.renewTaskLease("leased", "owner", TTL)).toBe(true);
      expect(await store.renewTaskLease("leased", "someone-else", TTL)).toBe(false);
      expect(await store.leaseTask("leased", "someone-else", TTL)).toBe(false);
      expect(await claim()).toBeUndefined();
      await store.renewTaskLease("leased", "owner", 0);
      expect(await claim()).toBe("leased");
      expect(await store.leaseTask("leased", "owner", TTL)).toBe(false);

      // Earlier versions lease the run but not its task.
      await createTask("old-version", "running", at(-60_000));
      const run = { taskId: "old-version", scopePath: [], workerName: "w", harnessType: "mock" };
      await store.createRun({
        ...run,
        id: "run-1",
        status: "running",
        startedAt: at(-60_000),
        leaseOwner: "old-server",
        leaseExpiresAt: at(TTL),
      });
      expect(await claim()).toBeUndefined();
      await store.updateRun("run-1", { leaseExpiresAt: at(-1) });
      expect(await claim()).toBe("old-version");

      await createTask("waiting", "waiting_on_gate", at(-60_000));
      const gate = { taskId: "waiting", runId: "run-1", stageName: "s", gateName: "g", prompt: "?" };
      await store.createGate({
        ...gate,
        id: "gate-1",
        expectedOutputs: "",
        status: "open",
        createdAt: at(-60_000),
      });
      expect(await claim()).toBeUndefined();
      expect(await store.answerGate("gate-1", { responseAnswer: "approved", answeredAt: at(0) })).toBe(true);
      expect(await store.answerGate("gate-1", { responseAnswer: "revise", answeredAt: at(0) })).toBe(false);
      expect(await store.getGate("gate-1")).toMatchObject({ responseAnswer: "approved" });
      expect((await store.getTask("waiting"))?.status).toBe("running");
      expect(await claim()).toBeUndefined();

      // Earlier versions save the answer first, and that the task goes on after it.
      for (const [id, answeredAt] of [["just-answered", at(0)], ["answered", at(-TTL - 1)]] as const) {
        await createTask(id, "waiting_on_gate", at(-60_000));
        await store.createGate({
          ...gate,
          id: `gate-${id}`,
          taskId: id,
          expectedOutputs: "",
          status: "answered",
          responseAnswer: "approved",
          createdAt: at(-60_000),
          answeredAt,
        });
      }
      expect(await claim()).toBe("answered");
      expect(await claim()).toBeUndefined();

      await createTask("finished", "completed", at(-60_000));
      expect(await store.leaseTask("finished", "owner", TTL)).toBe(false);
      expect(await claim()).toBeUndefined();
    } finally {
      store.close();
    }
  });

  test("PgStateStore issues FOR UPDATE SKIP LOCKED leases, pg_notify fan-out, and ON CONFLICT delivery deduplication", async () => {
    const queries: Array<{ text: string; params?: unknown[] }> = [];
    const seenDeliveries = new Set<string>();
    let claimedOnce = false;

    const fakePg: PgQueryExecutor = {
      transaction: (use) => use(fakePg),
      async query(text, params) {
        queries.push({ text, params });
        if (text.includes("FOR UPDATE SKIP LOCKED")) {
          if (claimedOnce) return { rows: [] };
          claimedOnce = true;
          return {
            rows: [
              {
                id: "task-pg-1",
                snapshot_id: "snap-1",
                trigger_source: "webhook",
                prompt: "Cloud task",
                status: "running",
                scope_stack: [],
                lease_owner: params?.[0],
                lease_expires_at: params?.[1],
                created_at: "2026-12-22T00:00:00.000Z",
                updated_at: params?.[2],
              },
            ] as never[],
          };
        }
        if (text.includes("INSERT INTO events")) {
          return { rows: [{ seq: 1 }] as never[] };
        }
        if (text.includes("INSERT INTO webhook_deliveries")) {
          const key = `${String(params?.[0])}:${String(params?.[1])}`;
          if (seenDeliveries.has(key)) return { rows: [] };
          seenDeliveries.add(key);
          return { rows: [{ delivery_id: params?.[1] }] as never[] };
        }
        return { rows: [] };
      },
    };

    const pgStore = new PgStateStore(fakePg, { notifyChannel: "specfoundry_events" });
    const replicaA = await pgStore.claimNextRunnableTask("aca-replica-1", 30_000);
    const replicaB = await pgStore.claimNextRunnableTask("aca-replica-2", 30_000);
    expect(replicaA?.id).toBe("task-pg-1");
    expect(replicaA?.status).toBe("running");
    expect(replicaB).toBeNull();
    expect(queries[0]!.text).toContain("FOR UPDATE SKIP LOCKED");
    expect(queries[0]!.params?.[0]).toBe("aca-replica-1");

    const ev = await pgStore.appendEvent({
      taskId: "task-pg-1",
      event: { kind: "assistant_text", text: "Hello from ACA" },
      ts: "2026-12-22T00:00:01.000Z",
    });
    expect(ev.seq).toBe(1);
    expect(queries.some((q) => q.text.includes("pg_notify"))).toBe(true);

    expect(await pgStore.recordWebhookDelivery("github", "deliv-pg-1")).toBe(true);
    expect(await pgStore.recordWebhookDelivery("github", "deliv-pg-1")).toBe(false);
  });

  test("migratePgStateStore applies all bundled PostgreSQL DDL migrations idempotently and close delegates", async () => {
    const executed: string[] = [];
    let closed = false;
    const fakePg: PgQueryExecutor = {
      transaction: (use) => use(fakePg),
      async query(text) {
        executed.push(text);
        return { rows: [] };
      },
      async close() {
        closed = true;
      },
    };

    expect(splitSqlStatements("-- comment\nSELECT 1;\n\nSELECT 2;")).toEqual([
      "SELECT 1",
      "SELECT 2",
    ]);

    const count = await migratePgStateStore(fakePg);
    const folder = join(import.meta.dir, "../drizzle");
    const files = readdirSync(folder).sort();
    expect(files.length).toBeGreaterThanOrEqual(11);
    expect(count).toBe(files.flatMap((file) => splitSqlStatements(readFileSync(join(folder, file), "utf8"))).length);
    expect(executed.some((s) => s.includes("CREATE TABLE IF NOT EXISTS factory_snapshots"))).toBe(true);
    expect(executed.some((s) => s.includes("CREATE TABLE IF NOT EXISTS tasks"))).toBe(true);
    expect(executed.some((s) => s.includes("CREATE TABLE IF NOT EXISTS webhook_deliveries"))).toBe(true);
    expect(executed.some((s) => s.includes("CREATE TABLE IF NOT EXISTS run_messages"))).toBe(true);
    expect(executed.some((s) => s.includes("tasks ADD COLUMN IF NOT EXISTS error_message"))).toBe(true);
    expect(executed.some((s) => s.includes("CREATE TABLE IF NOT EXISTS run_mailbox"))).toBe(true);
    expect(executed.some((s) => s.includes("CREATE TABLE IF NOT EXISTS benchmark_runs"))).toBe(true);
    expect(executed.some((s) => s.includes("CREATE TABLE IF NOT EXISTS benchmark_trials"))).toBe(true);
    expect(executed.some((s) => s.includes("CREATE TABLE IF NOT EXISTS workspaces"))).toBe(true);
    expect(executed.some((s) => s.includes("CREATE TABLE IF NOT EXISTS workspace_messages"))).toBe(true);
    expect(executed.some((s) => s.includes("CREATE TABLE IF NOT EXISTS coordinator_events"))).toBe(true);
    expect(executed.some((s) => s.includes("runs ADD COLUMN IF NOT EXISTS workspace_id"))).toBe(true);
    expect(executed.some((s) => s.includes("tasks ADD COLUMN IF NOT EXISTS workspace_id"))).toBe(true);

    const store = new PgStateStore(fakePg);
    await store.close();
    expect(closed).toBe(true);
  });

  test("SqliteStateStore supports standalone Cloud Agent Runs, run_messages, run leases, cancellation, and standalone events", async () => {
    const dir = mkdtempSync(join(tmpdir(), "deepfactory-sqlite-runs-"));
    tempDirs.push(dir);
    const store = new SqliteStateStore(join(dir, "state.db"));
    try {
      const now = new Date().toISOString();
      await store.createRun({
        id: "run-cloud-1",
        scopePath: [],
        title: "Refactor billing service",
        triggerSource: "api",
        workerName: "adhoc",
        harnessType: "mock",
        model: "claude-sonnet-4-5",
        repoSpec: {
          codeForge: "github",
          owner: "acme",
          name: "billing",
          baseBranch: "main",
          autoCreatePr: false,
        },
        status: "queued",
        inputs: { prompt: "Refactor billing service" },
        createdAt: now,
        startedAt: now,
        updatedAt: now,
      });

      const fetched = await store.getRun("run-cloud-1");
      expect(fetched?.id).toBe("run-cloud-1");
      expect(fetched?.taskId).toBeUndefined();
      expect(fetched?.repoSpec?.owner).toBe("acme");

      const listStandalone = await store.listRuns({ standaloneOnly: true, status: ["queued"] });
      expect(listStandalone.map((r) => r.id)).toEqual(["run-cloud-1"]);

      const msg1 = await store.appendRunMessage({
        runId: "run-cloud-1",
        role: "user",
        author: "alice",
        content: "Initial prompt",
        status: "queued",
        createdAt: now,
      });
      const msg2 = await store.appendRunMessage({
        runId: "run-cloud-1",
        role: "user",
        content: "Follow-up prompt",
        status: "queued",
        createdAt: now,
      });
      expect(msg1.seq).toBe(1);
      expect(msg2.seq).toBe(2);

      // Lease claim succeeds once and blocks a second worker
      const claimedA = await store.claimNextRunnableRun("worker-a", 30_000);
      expect(claimedA?.id).toBe("run-cloud-1");
      expect(claimedA?.status).toBe("running");
      expect(await store.claimNextRunnableRun("worker-b", 30_000)).toBeNull();

      expect(await store.renewRunLease("run-cloud-1", "worker-a", 30_000)).toBe(true);
      expect(await store.renewRunLease("run-cloud-1", "worker-b", 30_000)).toBe(false);

      // Cooperative cancel on a running run sets cancelRequestedAt
      const cancelling = await store.requestRunCancel("run-cloud-1", now);
      expect(cancelling?.cancelRequestedAt).toBeDefined();

      // Standalone events without taskId sequence independently by runId
      const ev1 = await store.appendEvent({
        runId: "run-cloud-1",
        event: { kind: "user_message", messageId: msg1.id, content: "Initial prompt" },
        ts: now,
      });
      const ev2 = await store.appendEvent({
        runId: "run-cloud-1",
        event: { kind: "assistant_text", text: "Working on it" },
        ts: now,
      });
      expect(ev1.seq).toBe(1);
      expect(ev2.seq).toBe(2);
      expect((await store.listEvents({ runId: "run-cloud-1", afterSeq: 1 })).map((e) => e.seq)).toEqual([2]);

      await store.updateRunMessage(msg1.id, { status: "completed", snapshotKey: "snapshots/run-cloud-1/1.json" });
      const msgs = await store.listRunMessages("run-cloud-1");
      expect(msgs[0]?.status).toBe("completed");
      expect(msgs[0]?.snapshotKey).toBe("snapshots/run-cloud-1/1.json");

      // Slice 9 & 10: standalone run scores, run_mailbox, and benchmark tables
      await store.saveScore({
        id: "score-standalone-1",
        runId: "run-cloud-1",
        scorerName: "Implementation Code Quality",
        label: "approve",
        score: 1.0,
        passed: true,
        rationale: "Verified standalone diff",
        modelUsed: "claude-haiku-4-5",
        createdAt: now,
      });
      const runScores = await store.listScoresForRun("run-cloud-1");
      expect(runScores).toHaveLength(1);
      expect(runScores[0]?.taskId).toBeUndefined();

      const mbx = await store.postMailboxMessage({
        fromRunId: "run-cloud-1",
        toRunId: "run-child-1",
        kind: "message",
        body: "Please inspect module B",
        createdAt: now,
      });
      await store.markMailboxRead(mbx.id, now);
      const mailbox = await store.listMailboxMessages("run-cloud-1");
      expect(mailbox).toHaveLength(1);
      expect(mailbox[0]?.readAt).toBe(now);

      await store.createBenchmarkRun({
        id: "bench-1",
        suiteSlug: "core-bench",
        suiteName: "Core Bench",
        factoryName: "acme-engineering",
        status: "completed",
        createdAt: now,
        finishedAt: now,
      });
      await store.saveBenchmarkTrial({
        id: "trial-1",
        benchmarkRunId: "bench-1",
        suiteSlug: "core-bench",
        configName: "opus",
        taskSlug: "task-a",
        runId: "run-cloud-1",
        status: "succeeded",
        score: 1.0,
        passed: true,
        rationale: "Passed all checks",
        durationMs: 120,
        createdAt: now,
      });
      expect((await store.listBenchmarkRuns())).toHaveLength(1);
      expect((await store.listBenchmarkTrials("bench-1"))[0]?.passed).toBe(true);
    } finally {
      store.close();
    }
  });

  test("PgStateStore uses FOR UPDATE SKIP LOCKED for coordinator batch claims and partial unique ON CONFLICT for event dedupe", async () => {
    const queries: Array<{ text: string; params?: unknown[] }> = [];
    const fakePg: PgQueryExecutor = {
      transaction: (use) => use(fakePg),
      async query(text, params) {
        queries.push({ text, params });
        if (text.includes("INSERT INTO coordinator_events")) {
          const isDup = queries.filter((q) => q.text.includes("INSERT INTO coordinator_events")).length > 1;
          if (isDup) return { rows: [] };
          return {
            rows: [
              {
                id: params?.[0],
                workspace_id: params?.[1],
                kind: params?.[2],
                dedupe_key: params?.[3],
                payload_json: params?.[4],
                status: "pending",
                attempts: 0,
                available_at: params?.[5],
                created_at: params?.[7],
              },
            ] as never[],
          };
        }
        if (text.includes("UPDATE workspaces") && text.includes("FOR UPDATE SKIP LOCKED")) {
          return {
            rows: [
              {
                id: "ws-pg-1",
                name: "PG Workspace",
                factory_choice: "auto",
                repos_json: "[]",
                status: "active",
                version: 0,
                lease_owner: params?.[0],
                lease_expires_at: params?.[1],
                wake_count_window: 0,
                created_at: "2026-12-26T00:00:00.000Z",
                updated_at: params?.[2],
              },
            ] as never[],
          };
        }
        if (text.includes("UPDATE coordinator_events") && text.includes("FOR UPDATE SKIP LOCKED")) {
          return {
            rows: [
              {
                id: "cev-1",
                workspace_id: "ws-pg-1",
                kind: "user_message",
                dedupe_key: "msg:1",
                payload_json: '{"content":"hello"}',
                status: "processing",
                attempts: 1,
                available_at: "2026-12-26T00:00:00.000Z",
                created_at: "2026-12-26T00:00:00.000Z",
              },
            ] as never[],
          };
        }
        return { rows: [] };
      },
    };

    const pgStore = new PgStateStore(fakePg);
    const first = await pgStore.enqueueCoordinatorEvent({
      workspaceId: "ws-pg-1",
      kind: "user_message",
      dedupeKey: "msg:1",
      payload: { content: "hello" },
      createdAt: "2026-12-26T00:00:00.000Z",
    });
    const dup = await pgStore.enqueueCoordinatorEvent({
      workspaceId: "ws-pg-1",
      kind: "user_message",
      dedupeKey: "msg:1",
      payload: { content: "hello" },
      createdAt: "2026-12-26T00:00:00.000Z",
    });
    expect(first?.id).toBeDefined();
    expect(dup).toBeNull();
    expect(
      queries.some((q) =>
        q.text.includes("ON CONFLICT (workspace_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING"),
      ),
    ).toBe(true);

    const batch = await pgStore.claimNextCoordinatorBatch("replica-1", 30_000);
    expect(batch?.workspace.id).toBe("ws-pg-1");
    expect(batch?.events).toHaveLength(1);
    expect(queries.filter((q) => q.text.includes("FOR UPDATE SKIP LOCKED")).length).toBe(2);
  });
});

async function openWorkspaceTestStore(database: (typeof DATABASES)[number]): Promise<StateStore> {
  if (database === "sqlite") {
    const dir = mkdtempSync(join(tmpdir(), "deepfactory-ws-sqlite-"));
    tempDirs.push(dir);
    const store = new SqliteStateStore(join(dir, "state.db"));
    cleanups.push(() => store.close());
    return store;
  }
  const dbName = `ws_${randomUUID().replaceAll("-", "")}`;
  const admin = new SQL(POSTGRES_URL!);
  await admin.unsafe(`CREATE DATABASE ${dbName}`);
  const url = new URL(POSTGRES_URL!);
  url.pathname = `/${dbName}`;
  cleanups.push(async () => {
    await admin.unsafe(`DROP DATABASE ${dbName} WITH (FORCE)`);
    await admin.close();
  });
  const store = await connectPgStateStore(url.toString());
  cleanups.push(() => store.close());
  return store;
}

describe.each(DATABASES)("Foreman workspace persistence (%s)", (database) => {
  test("CRUD with 0..N repos, optimistic version conflicts, bounded listing, and messages", async () => {
    const store = await openWorkspaceTestStore(database);
    const t0 = "2026-12-26T00:00:00.000Z";
    const t1 = "2026-12-26T00:01:00.000Z";
    const t2 = "2026-12-26T00:02:00.000Z";

    // 0 repos (docs/research workspace)
    const ws0 = await store.createWorkspace({
      id: "ws-zero",
      name: "Research Notes",
      goal: "Investigate architecture",
      factoryChoice: "auto",
      repos: [],
      status: "active",
      createdAt: t0,
      updatedAt: t0,
    });
    expect(ws0.repos).toEqual([]);
    expect(ws0.version).toBe(0);
    expect(ws0.wakeCountWindow).toBe(0);

    // N repos (multi-repo workspace)
    const wsMulti = await store.createWorkspace({
      id: "ws-multi",
      name: "Platform Rollout",
      goal: "Ship API + Web together",
      instructions: "Keep PRs small",
      factoryChoice: "repo",
      factoryName: "platform",
      repos: [
        { codeForge: "github", owner: "acme", name: "api", baseBranch: "main" },
        { codeForge: "github", owner: "acme", name: "web", baseBranch: "main" },
      ],
      status: "active",
      createdAt: t1,
      updatedAt: t1,
    });
    expect(wsMulti.repos).toHaveLength(2);
    expect(wsMulti.repos[1]?.name).toBe("web");

    // Optimistic version update succeeds on matching version and fails on stale version
    const updated = await store.updateWorkspace(
      "ws-multi",
      { name: "Platform Rollout v2", goal: "Ship v2", status: "paused", updatedAt: t2 },
      0,
    );
    expect(updated?.version).toBe(1);
    expect(updated?.name).toBe("Platform Rollout v2");
    expect(updated?.status).toBe("paused");

    const stale = await store.updateWorkspace("ws-multi", { name: "Stale Overwrite" }, 0);
    expect(stale).toBeNull();
    expect((await store.getWorkspace("ws-multi"))?.name).toBe("Platform Rollout v2");

    // Status filter + bounded listing
    expect((await store.listWorkspaces({ status: "active" })).map((w) => w.id)).toEqual(["ws-zero"]);
    expect((await store.listWorkspaces({ status: "paused" })).map((w) => w.id)).toEqual(["ws-multi"]);
    expect(await store.listWorkspaces({ limit: 1 })).toHaveLength(1);

    // Workspace messages: sequential seq + recent bounded slice in chronological order + afterSeq
    const m1 = await store.appendWorkspaceMessage({
      workspaceId: "ws-zero",
      role: "user",
      content: "Message 1",
      createdAt: t0,
    });
    const m2 = await store.appendWorkspaceMessage({
      workspaceId: "ws-zero",
      role: "assistant",
      content: "Reply 2",
      toolCalls: [{ name: "spawn_worker_run" }],
      triggerEventIds: ["cev-1"],
      createdAt: t1,
    });
    const m3 = await store.appendWorkspaceMessage({
      workspaceId: "ws-zero",
      role: "user",
      content: "Message 3",
      createdAt: t2,
    });
    expect([m1.seq, m2.seq, m3.seq]).toEqual([1, 2, 3]);

    // Bounded recent messages returns the newest N in ascending seq order
    const recent = await store.listWorkspaceMessages("ws-zero", { limit: 2 });
    expect(recent.map((m) => m.seq)).toEqual([2, 3]);
    expect(recent[0]?.toolCalls).toEqual([{ name: "spawn_worker_run" }]);

    // Incremental afterSeq listing
    const incremental = await store.listWorkspaceMessages("ws-zero", { afterSeq: 1, limit: 10 });
    expect(incremental.map((m) => m.seq)).toEqual([2, 3]);
  });

  test("coordinator wake inbox deduplication, debounce, concurrent leasing, renewal/release, and completion", async () => {
    const store = await openWorkspaceTestStore(database);
    const t0 = "2026-12-26T00:00:00.000Z";
    const tFuture = "2026-12-26T00:05:00.000Z";
    const tAfter = "2026-12-26T00:06:00.000Z";

    await store.createWorkspace({
      id: "ws-a",
      name: "Workspace A",
      factoryChoice: "auto",
      repos: [],
      status: "active",
      createdAt: t0,
      updatedAt: t0,
    });
    await store.createWorkspace({
      id: "ws-paused",
      name: "Paused Workspace",
      factoryChoice: "auto",
      repos: [],
      status: "paused",
      createdAt: t0,
      updatedAt: t0,
    });

    // Deduplication on (workspace_id, dedupe_key)
    const ev1 = await store.enqueueCoordinatorEvent({
      workspaceId: "ws-a",
      kind: "child_run_finished",
      dedupeKey: "run:r1:succeeded",
      payload: { runId: "r1" },
      availableAt: t0,
      createdAt: t0,
    });
    const ev1Dup = await store.enqueueCoordinatorEvent({
      workspaceId: "ws-a",
      kind: "child_run_finished",
      dedupeKey: "run:r1:succeeded",
      payload: { runId: "r1" },
      availableAt: t0,
      createdAt: t0,
    });
    expect(ev1).not.toBeNull();
    expect(ev1Dup).toBeNull();

    // Same dedupeKey in a different workspace is allowed
    const evOtherWs = await store.enqueueCoordinatorEvent({
      workspaceId: "ws-paused",
      kind: "child_run_finished",
      dedupeKey: "run:r1:succeeded",
      payload: { runId: "r1" },
      availableAt: t0,
      createdAt: t0,
    });
    expect(evOtherWs).not.toBeNull();

    // Null dedupeKey allows multiple events; future availableAt respects debounce
    const ev2 = await store.enqueueCoordinatorEvent({
      workspaceId: "ws-a",
      kind: "user_message",
      payload: { text: "immediate" },
      availableAt: t0,
      createdAt: t0,
    });
    const evFuture = await store.enqueueCoordinatorEvent({
      workspaceId: "ws-a",
      kind: "child_run_finished",
      payload: { runId: "r2" },
      availableAt: tFuture,
      createdAt: t0,
    });
    expect(ev2).not.toBeNull();
    expect(evFuture).not.toBeNull();

    // Concurrent claims: only ONE replica claims ws-a, and ws-paused is skipped!
    const [claimA, claimB] = await Promise.all([
      store.claimNextCoordinatorBatch("replica-a", 30_000, { nowIso: t0 }),
      store.claimNextCoordinatorBatch("replica-b", 30_000, { nowIso: t0 }),
    ]);
    const winners = [claimA, claimB].filter((c): c is NonNullable<typeof c> => c !== null);
    expect(winners).toHaveLength(1);
    const batch = winners[0]!;
    const winnerOwner = batch.workspace.leaseOwner!;
    const loserOwner = winnerOwner === "replica-a" ? "replica-b" : "replica-a";

    expect(batch.workspace.id).toBe("ws-a");
    // Only the 2 ready events at t0 are claimed (evFuture remains pending until tFuture)
    expect(batch.events.map((e) => e.id).sort()).toEqual([ev1!.id, ev2!.id].sort());
    expect(batch.events.every((e) => e.status === "processing" && e.attempts === 1)).toBe(true);

    // Lease renewal & release respect ownership
    expect(await store.renewWorkspaceLease("ws-a", loserOwner, 30_000)).toBe(false);
    expect(await store.renewWorkspaceLease("ws-a", winnerOwner, 30_000)).toBe(true);
    expect(await store.releaseWorkspaceLease("ws-a", loserOwner)).toBe(false);

    // Complete first batch as done and release lease
    await store.completeCoordinatorEvents(
      batch.events.map((e) => e.id),
      { status: "done", processedAt: t0 },
    );
    expect(await store.releaseWorkspaceLease("ws-a", winnerOwner)).toBe(true);

    // Before tFuture, nothing is claimable
    expect(await store.claimNextCoordinatorBatch("replica-c", 30_000, { nowIso: t0 })).toBeNull();

    // At tAfter (>= tFuture), evFuture becomes claimable
    const batch2 = await store.claimNextCoordinatorBatch("replica-c", 30_000, { nowIso: tAfter });
    expect(batch2?.events.map((e) => e.id)).toEqual([evFuture!.id]);

    // Fail with retryAt puts event back into pending, then permanent failure marks failed
    const tRetry = "2026-12-26T00:07:00.000Z";
    await store.completeCoordinatorEvents([evFuture!.id], {
      status: "failed",
      errorMessage: "temporary timeout",
      retryAt: tRetry,
    });
    await store.releaseWorkspaceLease("ws-a", "replica-c");

    const retryBatch = await store.claimNextCoordinatorBatch("replica-d", 30_000, {
      nowIso: "2026-12-26T00:08:00.000Z",
    });
    expect(retryBatch?.events[0]?.id).toBe(evFuture!.id);
    expect(retryBatch?.events[0]?.attempts).toBe(2);

    await store.completeCoordinatorEvents([evFuture!.id], {
      status: "failed",
      errorMessage: "max retries exceeded",
      processedAt: "2026-12-26T00:08:01.000Z",
    });
    const failedEvents = await store.listCoordinatorEvents("ws-a", { status: "failed" });
    expect(failedEvents).toHaveLength(1);
    expect(failedEvents[0]?.errorMessage).toBe("max retries exceeded");
  });

  test("attaches existing runs and Blueprint tasks to a workspace and queries them", async () => {
    const store = await openWorkspaceTestStore(database);
    const now = new Date().toISOString();

    await store.saveSnapshot({
      id: "snap-ws",
      factoryName: "f",
      compiledIr: { name: "f" } as CompiledFactory,
      createdAt: now,
    });
    await store.createWorkspace({
      id: "ws-link",
      name: "Linked Work",
      factoryChoice: "auto",
      repos: [],
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    await store.createRun({
      id: "run-standalone",
      scopePath: [],
      workerName: "builder",
      harnessType: "mock",
      status: "running",
      startedAt: now,
    });
    await store.createTask({
      id: "task-bp",
      snapshotId: "snap-ws",
      triggerSource: "api",
      prompt: "Ship feature",
      status: "running",
      scopeStack: [],
      createdAt: now,
      updatedAt: now,
    });

    const attachedRun = await store.attachRunToWorkspace("run-standalone", "ws-link");
    expect(attachedRun?.workspaceId).toBe("ws-link");
    expect((await store.listRuns({ workspaceId: "ws-link" })).map((r) => r.id)).toEqual([
      "run-standalone",
    ]);
    expect(await store.attachRunToWorkspace("missing-run", "ws-link")).toBeNull();

    const attachedTask = await store.attachTaskToWorkspace("task-bp", "ws-link");
    expect(attachedTask?.workspaceId).toBe("ws-link");
    expect((await store.listTasksForWorkspace("ws-link")).map((t) => t.id)).toEqual(["task-bp"]);
    expect(await store.attachTaskToWorkspace("missing-task", "ws-link")).toBeNull();

    // Detaching clears workspaceId
    const detachedRun = await store.attachRunToWorkspace("run-standalone", null);
    expect(detachedRun?.workspaceId).toBeUndefined();
    expect(await store.listRuns({ workspaceId: "ws-link" })).toEqual([]);
  });

  test("upgrades an existing pre-0017 database cleanly without losing legacy runs or tasks", async () => {
    const now = "2026-12-26T00:00:00.000Z";
    if (database === "sqlite") {
      const dir = mkdtempSync(join(tmpdir(), "deepfactory-ws-upgrade-"));
      tempDirs.push(dir);
      const dbPath = join(dir, "state.db");
      new SqliteStateStore(dbPath).close();

      // Simulate a pre-0017 SQLite database: drop new tables, indexes, and workspace_id columns
      const legacy = new Database(dbPath);
      legacy.exec(`
        PRAGMA foreign_keys = OFF;
        DROP INDEX IF EXISTS idx_runs_workspace;
        DROP INDEX IF EXISTS idx_tasks_workspace;
        DROP TABLE IF EXISTS coordinator_events;
        DROP TABLE IF EXISTS workspace_messages;
        DROP TABLE IF EXISTS workspaces;
        ALTER TABLE runs DROP COLUMN workspace_id;
        ALTER TABLE tasks DROP COLUMN workspace_id;
        INSERT INTO factory_snapshots (id, factory_name, compiled_ir_json, created_at)
          VALUES ('snap-legacy', 'f', '{"name":"f"}', '${now}');
        INSERT INTO tasks (id, snapshot_id, trigger_source, prompt, status, scope_stack_json, created_at, updated_at)
          VALUES ('task-legacy', 'snap-legacy', 'cli', 'Legacy task', 'completed', '[]', '${now}', '${now}');
        INSERT INTO runs (id, scope_path_json, worker_name, harness_type, status, created_at, started_at, updated_at)
          VALUES ('run-legacy', '[]', 'w', 'mock', 'succeeded', '${now}', '${now}', '${now}');
      `);
      legacy.close();

      const upgraded = new SqliteStateStore(dbPath);
      cleanups.push(() => upgraded.close());
      expect((await upgraded.getTask("task-legacy"))?.id).toBe("task-legacy");
      expect((await upgraded.getRun("run-legacy"))?.id).toBe("run-legacy");

      await upgraded.createWorkspace({
        id: "ws-after-upgrade",
        name: "Upgraded Workspace",
        factoryChoice: "auto",
        repos: [],
        status: "active",
        createdAt: now,
        updatedAt: now,
      });
      expect((await upgraded.attachRunToWorkspace("run-legacy", "ws-after-upgrade"))?.workspaceId).toBe(
        "ws-after-upgrade",
      );
      expect((await upgraded.attachTaskToWorkspace("task-legacy", "ws-after-upgrade"))?.workspaceId).toBe(
        "ws-after-upgrade",
      );
      return;
    }

    // PostgreSQL: apply 0001..0016 first, seed legacy rows, then run full migratePgStateStore twice (idempotency)
    const dbName = `ws_upg_${randomUUID().replaceAll("-", "")}`;
    const admin = new SQL(POSTGRES_URL!);
    await admin.unsafe(`CREATE DATABASE ${dbName}`);
    const url = new URL(POSTGRES_URL!);
    url.pathname = `/${dbName}`;
    cleanups.push(async () => {
      await admin.unsafe(`DROP DATABASE ${dbName} WITH (FORCE)`);
      await admin.close();
    });

    const executor = new BunPgQueryExecutor({ url: url.toString() });
    cleanups.push(() => executor.close());
    const drizzleDir = join(import.meta.dir, "../drizzle");
    const pre0017Files = readdirSync(drizzleDir)
      .filter((f) => f.endsWith(".sql") && f < "0017_")
      .sort();
    for (const file of pre0017Files) {
      for (const stmt of splitSqlStatements(readFileSync(join(drizzleDir, file), "utf8"))) {
        await executor.query(stmt);
      }
    }
    await executor.query(
      `INSERT INTO factory_snapshots (id, factory_name, compiled_ir, created_at) VALUES ('snap-legacy', 'f', '{"name":"f"}'::jsonb, $1::timestamptz)`,
      [now],
    );
    await executor.query(
      `INSERT INTO tasks (id, snapshot_id, trigger_source, prompt, status, scope_stack, created_at, updated_at) VALUES ('task-legacy', 'snap-legacy', 'cli', 'Legacy task', 'completed', '[]'::jsonb, $1::timestamptz, $1::timestamptz)`,
      [now],
    );
    await executor.query(
      `INSERT INTO runs (id, scope_path, worker_name, harness_type, status, created_at, started_at, updated_at) VALUES ('run-legacy', '[]'::jsonb, 'w', 'mock', 'succeeded', $1::timestamptz, $1::timestamptz, $1::timestamptz)`,
      [now],
    );

    // Apply all migrations including 0017, twice to verify idempotency
    await migratePgStateStore(executor);
    await migratePgStateStore(executor);

    const pgStore = new PgStateStore(executor);
    expect((await pgStore.getTask("task-legacy"))?.id).toBe("task-legacy");
    expect((await pgStore.getRun("run-legacy"))?.id).toBe("run-legacy");
    await pgStore.createWorkspace({
      id: "ws-after-upgrade",
      name: "Upgraded PG Workspace",
      factoryChoice: "auto",
      repos: [],
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    expect((await pgStore.attachRunToWorkspace("run-legacy", "ws-after-upgrade"))?.workspaceId).toBe(
      "ws-after-upgrade",
    );
    expect((await pgStore.attachTaskToWorkspace("task-legacy", "ws-after-upgrade"))?.workspaceId).toBe(
      "ws-after-upgrade",
    );
  });
});
