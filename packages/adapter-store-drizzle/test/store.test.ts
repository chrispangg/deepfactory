import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertArtifactStoreConformance, type TaskStatus } from "@deepagentsdk/factory-protocol";
import { compileFactory } from "@deepagentsdk/factory-spec";
import {
  LocalFsArtifactStore,
  migratePgStateStore,
  PgStateStore,
  splitSqlStatements,
  SqliteStateStore,
  type PgQueryExecutor,
} from "../src/index.ts";

const SAMPLE_FACTORY = join(import.meta.dir, "../../../examples/sample-factory");
const tempDirs: string[] = [];

afterEach(() => {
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
});
