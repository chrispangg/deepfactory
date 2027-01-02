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
  type BlueprintRunStatus,
  VersionConflictError,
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

const LEGACY_SQLITE_DDL = `PRAGMA busy_timeout = 5000;
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  goal TEXT,
  instructions TEXT,
  factory_choice TEXT NOT NULL DEFAULT 'auto',
  factory_name TEXT,
  factory_source_json TEXT,
  repos_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active',
  version INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_expires_at TEXT,
  last_wake_at TEXT,
  wake_count_window INTEGER NOT NULL DEFAULT 0,
  wake_window_started_at TEXT,
  session_summary TEXT,
  next_task_seq INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_workspaces_status_updated ON workspaces (status, updated_at DESC);

CREATE TABLE IF NOT EXISTS project_tasks (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  task_key TEXT NOT NULL,
  parent_task_id TEXT REFERENCES project_tasks(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'queued',
  priority TEXT NOT NULL DEFAULT 'medium',
  tags_json TEXT NOT NULL DEFAULT '[]',
  notes TEXT,
  linked_run_ids_json TEXT NOT NULL DEFAULT '[]',
  linked_task_ids_json TEXT NOT NULL DEFAULT '[]',
  pr_refs_json TEXT NOT NULL DEFAULT '[]',
  version INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (workspace_id, task_key)
);
CREATE INDEX IF NOT EXISTS idx_project_tasks_ws_status_updated ON project_tasks (workspace_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_project_tasks_ws_parent ON project_tasks (workspace_id, parent_task_id);

CREATE TABLE IF NOT EXISTS project_documents (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  content_type TEXT NOT NULL,
  blob_key TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  etag TEXT NOT NULL,
  author_kind TEXT NOT NULL,
  author_run_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (workspace_id, path)
);
CREATE INDEX IF NOT EXISTS idx_project_documents_ws_path ON project_documents (workspace_id, path);

CREATE TABLE IF NOT EXISTS project_document_revisions (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES project_documents(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  blob_key TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  author_kind TEXT NOT NULL,
  author_run_id TEXT,
  summary TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (document_id, version)
);
CREATE INDEX IF NOT EXISTS idx_project_doc_revisions_doc_ver ON project_document_revisions (document_id, version DESC);

CREATE TABLE IF NOT EXISTS workspace_messages (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  tool_calls_json TEXT,
  trigger_event_ids_json TEXT,
  usage_json TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (workspace_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_workspace_messages_ws_seq ON workspace_messages (workspace_id, seq);

CREATE TABLE IF NOT EXISTS coordinator_events (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  dedupe_key TEXT,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  available_at TEXT NOT NULL,
  error_message TEXT,
  created_at TEXT NOT NULL,
  processed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_coord_events_ws_status_avail ON coordinator_events (workspace_id, status, available_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_coord_events_dedupe ON coordinator_events (workspace_id, dedupe_key) WHERE dedupe_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS factory_snapshots (
  id TEXT PRIMARY KEY,
  factory_name TEXT NOT NULL,
  git_sha TEXT,
  compiled_ir_json TEXT NOT NULL,
  files_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  snapshot_id TEXT NOT NULL REFERENCES factory_snapshots(id),
  workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
  trigger_source TEXT NOT NULL,
  trigger_payload_json TEXT,
  prompt TEXT NOT NULL,
  status TEXT NOT NULL,
  scope_stack_json TEXT NOT NULL,
  error_message TEXT,
  version INTEGER NOT NULL DEFAULT 0,
  budget_json TEXT,
  factory_source_json TEXT,
  retried_at TEXT,
  lease_owner TEXT,
  lease_expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tasks_status_updated ON tasks (status, updated_at);

CREATE TABLE IF NOT EXISTS task_sessions (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  worker_name TEXT NOT NULL,
  is_root INTEGER NOT NULL DEFAULT 0,
  parent_session_id TEXT,
  scope_path_json TEXT NOT NULL DEFAULT '[]',
  primary_run_id TEXT,
  harness_session_id TEXT,
  latest_snapshot_key TEXT,
  latest_run_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_task_sessions_task ON task_sessions (task_id);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  task_id TEXT REFERENCES tasks(id),
  workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
  parent_run_id TEXT,
  session_id TEXT,
  scope_path_json TEXT NOT NULL,
  stage_name TEXT,
  title TEXT,
  trigger_source TEXT NOT NULL DEFAULT 'blueprint',
  external_ref TEXT,
  factory_name TEXT,
  factory_snapshot_id TEXT,
  factory_source_json TEXT,
  worker_name TEXT NOT NULL,
  harness_type TEXT NOT NULL,
  model TEXT,
  reported_model TEXT,
  reasoning_level TEXT,
  runner_name TEXT,
  harness_session_id TEXT,
  sandbox_target TEXT,
  repo_spec_json TEXT,
  workspace_snapshot_key TEXT,
  git_outcome_json TEXT,
  status TEXT NOT NULL,
  inputs_json TEXT,
  outputs_json TEXT,
  usage_json TEXT,
  lease_owner TEXT,
  lease_expires_at TEXT,
  cancel_requested_at TEXT,
  restarted_message_id TEXT,
  error_code TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL DEFAULT '',
  started_at TEXT NOT NULL,
  finished_at TEXT,
  updated_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_runs_task ON runs (task_id);
CREATE INDEX IF NOT EXISTS idx_runs_status_updated ON runs (status, updated_at);
CREATE INDEX IF NOT EXISTS idx_runs_parent ON runs (parent_run_id);
CREATE INDEX IF NOT EXISTS idx_runs_session ON runs (session_id);

CREATE TABLE IF NOT EXISTS run_messages (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  role TEXT NOT NULL,
  author TEXT,
  content TEXT NOT NULL,
  status TEXT NOT NULL,
  snapshot_key TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_run_messages_run_seq ON run_messages (run_id, seq);

CREATE TABLE IF NOT EXISTS gates (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  run_id TEXT NOT NULL REFERENCES runs(id),
  stage_name TEXT NOT NULL,
  gate_name TEXT NOT NULL,
  kind TEXT,
  prompt TEXT NOT NULL,
  expected_outputs TEXT NOT NULL,
  status TEXT NOT NULL,
  response_answer TEXT,
  response_note TEXT,
  answered_by TEXT,
  checkpoint_key TEXT,
  created_at TEXT NOT NULL,
  answered_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_gates_status ON gates (status);
CREATE INDEX IF NOT EXISTS idx_gates_task ON gates (task_id);

CREATE TABLE IF NOT EXISTS user_questions (
  id TEXT PRIMARY KEY,
  run_id TEXT,
  task_id TEXT,
  workspace_id TEXT,
  questions_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  answers_json TEXT,
  answered_by TEXT,
  created_at TEXT NOT NULL,
  answered_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_user_questions_status ON user_questions (status);
CREATE INDEX IF NOT EXISTS idx_user_questions_run ON user_questions (run_id);
CREATE INDEX IF NOT EXISTS idx_user_questions_task ON user_questions (task_id);
CREATE INDEX IF NOT EXISTS idx_user_questions_workspace ON user_questions (workspace_id);

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  task_id TEXT REFERENCES tasks(id),
  run_id TEXT,
  stage_name TEXT,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  ts TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_task_seq ON events (task_id, seq);
CREATE INDEX IF NOT EXISTS idx_events_run_seq ON events (run_id, seq);

CREATE TABLE IF NOT EXISTS scores (
  id TEXT PRIMARY KEY,
  task_id TEXT REFERENCES tasks(id),
  run_id TEXT,
  stage_name TEXT,
  scorer_name TEXT NOT NULL,
  label TEXT NOT NULL,
  score REAL NOT NULL,
  passed INTEGER NOT NULL,
  rationale TEXT NOT NULL,
  model_used TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_scores_task ON scores (task_id);
CREATE INDEX IF NOT EXISTS idx_scores_run ON scores (run_id);

CREATE TABLE IF NOT EXISTS missing_scores (
  target_id TEXT NOT NULL,
  scorer_name TEXT NOT NULL,
  task_id TEXT REFERENCES tasks(id),
  run_id TEXT,
  stage_name TEXT,
  model TEXT,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (target_id, scorer_name)
);
CREATE INDEX IF NOT EXISTS idx_missing_scores_task ON missing_scores (task_id);

CREATE TABLE IF NOT EXISTS run_mailbox (
  id TEXT PRIMARY KEY,
  from_run_id TEXT NOT NULL,
  to_run_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  body TEXT NOT NULL,
  read_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_run_mailbox_to ON run_mailbox (to_run_id);
CREATE INDEX IF NOT EXISTS idx_run_mailbox_from ON run_mailbox (from_run_id);

CREATE TABLE IF NOT EXISTS benchmark_runs (
  id TEXT PRIMARY KEY,
  suite_slug TEXT NOT NULL,
  suite_name TEXT NOT NULL,
  factory_name TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_benchmark_runs_suite ON benchmark_runs (suite_slug, created_at);

CREATE TABLE IF NOT EXISTS benchmark_trials (
  id TEXT PRIMARY KEY,
  benchmark_run_id TEXT NOT NULL REFERENCES benchmark_runs(id),
  suite_slug TEXT NOT NULL,
  config_name TEXT NOT NULL,
  task_slug TEXT NOT NULL,
  run_id TEXT,
  status TEXT NOT NULL,
  score REAL NOT NULL,
  passed INTEGER NOT NULL,
  is_scored INTEGER NOT NULL DEFAULT 1,
  rationale TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  usage_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_benchmark_trials_run ON benchmark_trials (benchmark_run_id);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  webhook_name TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  received_at TEXT NOT NULL,
  PRIMARY KEY (webhook_name, delivery_id)
);

CREATE TABLE IF NOT EXISTS settings (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS repo_spending (
  repo TEXT NOT NULL,
  day TEXT NOT NULL,
  cost_usd REAL NOT NULL,
  PRIMARY KEY (repo, day)
);

CREATE TABLE IF NOT EXISTS server_model_usage (
  work_id TEXT PRIMARY KEY,
  tokens INTEGER NOT NULL,
  cost_usd REAL NOT NULL
);
`;

/** Creates a pre-0021 SQLite database file with the old vocabulary table/column names. */
function openLegacySqliteDb(dbPath: string): Database {
  const legacy = new Database(dbPath);
  legacy.exec(LEGACY_SQLITE_DDL);
  return legacy;
}

function tableColumnNames(dbPath: string, table: string): string[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db
      .query<{ name: string }, []>(`PRAGMA table_info(${table})`)
      .all()
      .map((column) => column.name);
  } finally {
    db.close();
  }
}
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

      await store.createBlueprintRun({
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
      const claimed = await store.claimNextRunnableBlueprintRun("worker-a", 30_000);
      expect(claimed?.id).toBe("task-1");
      expect(claimed?.status).toBe("running");

      const secondClaim = await store.claimNextRunnableBlueprintRun("worker-b", 30_000);
      expect(secondClaim).toBeNull();

      await store.createRun({
        id: "run-1",
        blueprintRunId: "task-1",
        scopePath: [],
        stageName: "spec",
        workerName: "task-worker",
        harnessType: "mock",
        status: "paused_on_gate",
        startedAt: now,
      });

      await store.createGate({
        id: "gate-1",
        blueprintRunId: "task-1",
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
        blueprintRunId: "task-1",
        runId: "run-1",
        stageName: "spec",
        event: { kind: "assistant_text", text: "Drafted spec" },
        ts: now,
      });
      expect(ev1.seq).toBe(1);
      expect((await store.listEvents({ blueprintRunId: "task-1", stageName: "spec" })).length).toBe(1);

      await store.saveScore({
        id: "score-1",
        blueprintRunId: "task-1",
        runId: "run-1",
        stageName: "spec",
        scorerName: "Implementation Code Quality",
        label: "approve",
        score: 1.0,
        passed: true,
        rationale: "Clean diff and passing tests.",
        createdAt: now,
      });
      expect((await store.listScoresForBlueprintRun("task-1"))[0]?.passed).toBe(true);
    } finally {
      store.close();
    }

    // Re-open SQLite file to verify persistence across process restarts
    const reopened = new SqliteStateStore(dbPath);
    try {
      const task = await reopened.getBlueprintRun("task-1");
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
    old.exec("ALTER TABLE blueprint_runs DROP COLUMN error_message");
    old.exec("ALTER TABLE blueprint_runs DROP COLUMN task_creation_owner");
    old.exec(
      `INSERT INTO factory_snapshots (id, factory_name, compiled_ir_json, created_at) VALUES ('s', 'f', '{}', '2026-12-01');
       INSERT INTO blueprint_runs (id, snapshot_id, trigger_source, prompt, status, scope_stack_json, created_at, updated_at)
       VALUES ('old', 's', 'cli', 'Old task', 'running', '[]', '2026-12-01', '2026-12-01');`,
    );
    old.close();

    const store = new SqliteStateStore(dbPath);
    expect(await store.getBlueprintRun("old")).not.toHaveProperty("errorMessage");
    expect((await store.getBlueprintRun("old"))?.awaitingTaskCreation).toBeUndefined();
    await store.updateBlueprintRun("old", { status: "failed", errorMessage: "Reached the limit." });
    expect(await store.getBlueprintRun("old")).toMatchObject({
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
    const claim = async () => (await store.claimNextRunnableBlueprintRun("claimer", TTL))?.id;
    try {
      await store.saveSnapshot({
        id: "snap-1",
        factoryName: compiled.factory.name,
        compiledIr: compiled.factory,
        createdAt: at(0),
      });
      const createBlueprintRun = async (id: string, status: BlueprintRunStatus, updatedAt: string) => {
        await store.createBlueprintRun({ ...base, id, status, createdAt: updatedAt, updatedAt });
      };

      // Another server created it and is about to start it.
      await createBlueprintRun("new", "queued", at(0));
      expect(await claim()).toBeUndefined();

      await createBlueprintRun("leased", "running", at(-60_000));
      expect(await store.leaseBlueprintRun("leased", "owner", TTL)).toBe(true);
      expect(await store.renewBlueprintRunLease("leased", "owner", TTL)).toBe(true);
      expect(await store.renewBlueprintRunLease("leased", "someone-else", TTL)).toBe(false);
      expect(await store.leaseBlueprintRun("leased", "someone-else", TTL)).toBe(false);
      expect(await claim()).toBeUndefined();
      await store.renewBlueprintRunLease("leased", "owner", 0);
      expect(await claim()).toBe("leased");
      expect(await store.leaseBlueprintRun("leased", "owner", TTL)).toBe(false);

      // Earlier versions lease the run but not its task.
      await createBlueprintRun("old-version", "running", at(-60_000));
      const run = { blueprintRunId: "old-version", scopePath: [], workerName: "w", harnessType: "mock" };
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

      await createBlueprintRun("waiting", "waiting_on_gate", at(-60_000));
      const gate = { blueprintRunId: "waiting", runId: "run-1", stageName: "s", gateName: "g", prompt: "?" };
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
      expect((await store.getBlueprintRun("waiting"))?.status).toBe("running");
      expect(await claim()).toBeUndefined();

      // Earlier versions save the answer first, and that the task goes on after it.
      for (const [id, answeredAt] of [["just-answered", at(0)], ["answered", at(-TTL - 1)]] as const) {
        await createBlueprintRun(id, "waiting_on_gate", at(-60_000));
        await store.createGate({
          ...gate,
          id: `gate-${id}`,
          blueprintRunId: id,
          expectedOutputs: "",
          status: "answered",
          responseAnswer: "approved",
          createdAt: at(-60_000),
          answeredAt,
        });
      }
      expect(await claim()).toBe("answered");
      expect(await claim()).toBeUndefined();

      await createBlueprintRun("finished", "completed", at(-60_000));
      expect(await store.leaseBlueprintRun("finished", "owner", TTL)).toBe(false);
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
    const replicaA = await pgStore.claimNextRunnableBlueprintRun("aca-replica-1", 30_000);
    const replicaB = await pgStore.claimNextRunnableBlueprintRun("aca-replica-2", 30_000);
    expect(replicaA?.id).toBe("task-pg-1");
    expect(replicaA?.status).toBe("running");
    expect(replicaB).toBeNull();
    expect(queries[0]!.text).toContain("FOR UPDATE SKIP LOCKED");
    expect(queries[0]!.params?.[0]).toBe("aca-replica-1");

    const ev = await pgStore.appendEvent({
      blueprintRunId: "task-pg-1",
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
    const dollarStatements = splitSqlStatements(
      "DO $$ BEGIN IF true THEN ALTER TABLE a RENAME TO b; END IF; END $$; SELECT 'x;y';",
    );
    expect(dollarStatements).toHaveLength(2);
    expect(dollarStatements[0]).toContain("ALTER TABLE a RENAME TO b");
    expect(dollarStatements[1]).toBe("SELECT 'x;y'");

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
    expect(executed.some((s) => s.includes("CREATE TABLE IF NOT EXISTS idempotency_keys"))).toBe(true);
    expect(executed.some((s) => s.includes("CREATE TABLE IF NOT EXISTS audit_events"))).toBe(true);
    expect(executed.some((s) => s.includes("CREATE TABLE IF NOT EXISTS organizations"))).toBe(true);
    expect(executed.some((s) => s.includes("CREATE TABLE IF NOT EXISTS organization_members"))).toBe(true);
    expect(executed.some((s) => s.includes("CREATE TABLE IF NOT EXISTS teams"))).toBe(true);
    expect(executed.some((s) => s.includes("CREATE TABLE IF NOT EXISTS team_members"))).toBe(true);
    expect(executed.some((s) => s.includes("CREATE TABLE IF NOT EXISTS factory_members"))).toBe(true);
    expect(executed.some((s) => s.includes("CREATE TABLE IF NOT EXISTS scoped_invitations"))).toBe(true);
    expect(executed.some((s) => s.includes("factories ADD COLUMN IF NOT EXISTS organization_id"))).toBe(true);
    expect(executed.some((s) => s.includes("org-default") && s.includes("team-default"))).toBe(true);
    expect(
      executed.some(
        (s) => s.includes("WHERE kind = 'personal'") && s.includes("DELETE FROM factories"),
      ),
    ).toBe(true);
    expect(executed.some((s) => s.includes("CREATE TABLE IF NOT EXISTS workspaces"))).toBe(true);
    expect(executed.some((s) => s.includes("CREATE TABLE IF NOT EXISTS workspace_messages"))).toBe(true);
    expect(executed.some((s) => s.includes("CREATE TABLE IF NOT EXISTS coordinator_events"))).toBe(true);
    expect(executed.some((s) => s.includes("runs ADD COLUMN IF NOT EXISTS workspace_id"))).toBe(true);
    expect(executed.some((s) => s.includes("tasks ADD COLUMN IF NOT EXISTS workspace_id"))).toBe(true);
    expect(executed.some((s) => s.includes("workspaces ADD COLUMN IF NOT EXISTS next_task_seq"))).toBe(true);
    expect(executed.some((s) => s.includes("CREATE TABLE IF NOT EXISTS project_tasks"))).toBe(true);
    expect(executed.some((s) => s.includes("CREATE TABLE IF NOT EXISTS project_documents"))).toBe(true);
    expect(executed.some((s) => s.includes("CREATE TABLE IF NOT EXISTS project_document_revisions"))).toBe(true);
    expect(executed.some((s) => s.includes("RENAME TO") && s.includes("blueprint_runs"))).toBe(true);
    expect(
      executed.some(
        (s) => s.includes("blueprint_runs") && s.includes("task_creation_owner"),
      ),
    ).toBe(true);

    const store = new PgStateStore(fakePg);
    await store.close();
    expect(closed).toBe(true);
  });

  test("migratePgStateStore skips redundant DDL when _deepfactory_migrations matches and re-runs on hash or catalog drift", async () => {
    let storedHash: string | undefined;
    let storedCatalogHash: string | undefined;
    let liveCatalogHash = "catalog-v1";
    const executed: string[] = [];
    const fakePg: PgQueryExecutor = {
      transaction: (use) => use(fakePg),
      async query(text, params) {
        executed.push(text);
        if (text.includes("to_regclass('_deepfactory_migrations')")) {
          return { rows: [{ reg: storedHash ? "_deepfactory_migrations" : null } as never] };
        }
        if (text.includes("FROM _deepfactory_migrations")) {
          return {
            rows: storedHash
              ? [
                  {
                    schema_hash: storedHash,
                    catalog_hash: storedCatalogHash,
                    live_catalog_hash: liveCatalogHash,
                  } as never,
                ]
              : [],
          };
        }
        if (text.includes("INSERT INTO _deepfactory_migrations")) {
          storedHash = String(params?.[0] ?? "");
          storedCatalogHash = liveCatalogHash;
        }
        return { rows: [] };
      },
      async close() {},
    };

    const firstCount = await migratePgStateStore(fakePg);
    expect(firstCount).toBeGreaterThan(0);
    expect(storedHash).toMatch(/^[0-9a-f]{64}$/);

    executed.length = 0;
    const secondCount = await migratePgStateStore(fakePg);
    expect(secondCount).toBe(0);
    expect(executed.some((s) => s.includes("CREATE TABLE"))).toBe(false);

    // Simulate a dropped table or column in the live catalog
    liveCatalogHash = "catalog-dropped-col";
    executed.length = 0;
    const healCount = await migratePgStateStore(fakePg);
    expect(healCount).toBe(firstCount);
    expect(executed.some((s) => s.includes("CREATE TABLE IF NOT EXISTS settings"))).toBe(true);
    expect(storedCatalogHash).toBe("catalog-dropped-col");

    // Simulate a database migrated with an older schema version
    storedHash = "outdated-hash";
    executed.length = 0;
    const upgradeCount = await migratePgStateStore(fakePg);
    expect(upgradeCount).toBe(firstCount);
    expect(executed.some((s) => s.includes("CREATE TABLE IF NOT EXISTS factory_snapshots"))).toBe(true);
    expect(storedHash).not.toBe("outdated-hash");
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
      expect(fetched?.blueprintRunId).toBeUndefined();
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

      // Standalone events without blueprintRunId sequence independently by runId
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
      expect(runScores[0]?.blueprintRunId).toBeUndefined();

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
                factory_id: params?.[1],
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
        if (text.includes("UPDATE factories") && text.includes("FOR UPDATE SKIP LOCKED")) {
          return {
            rows: [
              {
                id: "ws-pg-1",
                name: "PG Workspace",
                definition_mode: "auto",
                description: "PG Factory",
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
                factory_id: "ws-pg-1",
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
      factoryId: "ws-pg-1",
      kind: "user_message",
      dedupeKey: "msg:1",
      payload: { content: "hello" },
      createdAt: "2026-12-26T00:00:00.000Z",
    });
    const dup = await pgStore.enqueueCoordinatorEvent({
      factoryId: "ws-pg-1",
      kind: "user_message",
      dedupeKey: "msg:1",
      payload: { content: "hello" },
      createdAt: "2026-12-26T00:00:00.000Z",
    });
    expect(first?.id).toBeDefined();
    expect(dup).toBeNull();
    expect(
      queries.some((q) =>
        q.text.includes("ON CONFLICT (factory_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING"),
      ),
    ).toBe(true);

    const batch = await pgStore.claimNextCoordinatorBatch("replica-1", 30_000);
    expect(batch?.factory.id).toBe("ws-pg-1");
    expect(batch?.events).toHaveLength(1);
    expect(queries.filter((q) => q.text.includes("FOR UPDATE SKIP LOCKED")).length).toBe(2);
  });
});

describe.each(DATABASES)("Factory vocabulary schema upgrade (%s)", (database) => {
  test("upgrades seeded legacy workspaces, project_tasks, blueprint tasks, documents, and runs to new names", async () => {
    const now = "2026-12-26T00:00:00.000Z";
    if (database === "sqlite") {
      const dir = mkdtempSync(join(tmpdir(), "deepfactory-vocab-upgrade-"));
      tempDirs.push(dir);
      const dbPath = join(dir, "state.db");
      const legacy = openLegacySqliteDb(dbPath);
      legacy.exec(`
        INSERT INTO factory_snapshots (id, factory_name, compiled_ir_json, created_at)
          VALUES ('snap-vocab', 'f', '{"name":"f"}', '${now}');
        INSERT INTO workspaces (id, name, goal, instructions, factory_choice, factory_name, factory_source_json, repos_json, status, version, wake_count_window, next_task_seq, created_at, updated_at)
          VALUES ('ws-vocab', 'Legacy Workspace', 'Goal', 'Instructions', 'repo', 'legacy-def', '{"codeForge":"github","owner":"acme","name":"api","branch":"main","commit":"abc"}', '[{"owner":"acme","name":"api"}]', 'active', 2, 1, 2, '${now}', '${now}');
        INSERT INTO workspace_messages (id, workspace_id, seq, role, content, created_at)
          VALUES ('wmsg-1', 'ws-vocab', 1, 'user', 'hello', '${now}');
        INSERT INTO coordinator_events (id, workspace_id, kind, dedupe_key, payload_json, status, attempts, available_at, created_at)
          VALUES ('cev-1', 'ws-vocab', 'user_message', 'k1', '{}', 'pending', 0, '${now}', '${now}');
        INSERT INTO project_tasks (id, workspace_id, task_key, title, status, priority, tags_json, linked_run_ids_json, linked_task_ids_json, pr_refs_json, version, created_at, updated_at)
          VALUES ('ptask-legacy', 'ws-vocab', 'DF-1', 'Legacy board task', 'queued', 'medium', '[]', '["run-vocab","task-shared"]', '["task-shared","task-vocab"]', '[{"url":"https://example.test/pr/1","state":"open"}]', 1, '${now}', '${now}');
        INSERT INTO project_documents (id, workspace_id, path, content_type, blob_key, size_bytes, version, etag, author_kind, created_at, updated_at)
          VALUES ('pdoc-legacy', 'ws-vocab', 'MEMORY.md', 'text/markdown', 'workspaces/ws-vocab/blobs/old', 4, 1, 'old', 'human', '${now}', '${now}');
        INSERT INTO project_document_revisions (id, document_id, version, blob_key, size_bytes, author_kind, summary, created_at)
          VALUES ('prev-legacy', 'pdoc-legacy', 1, 'workspaces/ws-vocab/blobs/old', 4, 'human', 'initial', '${now}');
        INSERT INTO tasks (id, snapshot_id, workspace_id, trigger_source, prompt, status, scope_stack_json, version, factory_source_json, created_at, updated_at)
          VALUES ('task-vocab', 'snap-vocab', 'ws-vocab', 'web', 'Legacy Blueprint task', 'completed', '[]', 1, '{"codeForge":"github","owner":"acme","name":"api","branch":"main","commit":"abc"}', '${now}', '${now}');
        INSERT INTO task_sessions (id, task_id, worker_name, is_root, scope_path_json, created_at, updated_at)
          VALUES ('sess-vocab', 'task-vocab', 'foreman', 1, '[]', '${now}', '${now}');
        INSERT INTO runs (id, task_id, workspace_id, scope_path_json, worker_name, harness_type, status, created_at, started_at, updated_at)
          VALUES ('run-vocab', 'task-vocab', 'ws-vocab', '[]', 'implementer', 'mock', 'succeeded', '${now}', '${now}', '${now}');
        INSERT INTO gates (id, task_id, run_id, stage_name, gate_name, prompt, expected_outputs, status, created_at)
          VALUES ('gate-vocab', 'task-vocab', 'run-vocab', 'plan', 'approval', 'Approve?', 'approved', 'open', '${now}');
        INSERT INTO user_questions (id, run_id, task_id, workspace_id, questions_json, status, created_at)
          VALUES ('q-vocab', 'run-vocab', 'task-vocab', 'ws-vocab', '[]', 'open', '${now}');
        INSERT INTO events (id, task_id, run_id, seq, kind, payload_json, ts)
          VALUES ('ev-vocab', 'task-vocab', 'run-vocab', 1, 'assistant_text', '{}', '${now}');
        INSERT INTO scores (id, task_id, run_id, scorer_name, label, score, passed, rationale, created_at)
          VALUES ('score-vocab', 'task-vocab', 'run-vocab', 's', 'pass', 1, 1, 'ok', '${now}');
        INSERT INTO missing_scores (target_id, scorer_name, task_id, reason, created_at)
          VALUES ('run-vocab', 's2', 'task-vocab', 'unknown', '${now}');
      `);
      legacy.close();

      const store = new SqliteStateStore(dbPath);
      cleanups.push(() => store.close());
      const factory = await store.getFactory("ws-vocab");
      expect(factory).toMatchObject({
        id: "ws-vocab",
        name: "Legacy Workspace",
        definitionMode: "repo",
        definitionName: "legacy-def",
        definitionSource: { owner: "acme", name: "api" },
      });
      expect((await store.listFactoryMessages("ws-vocab"))[0]).toMatchObject({
        id: "wmsg-1",
        factoryId: "ws-vocab",
        content: "hello",
      });
      expect((await store.listCoordinatorEvents("ws-vocab"))[0]?.factoryId).toBe("ws-vocab");
      expect(await store.getTask("ws-vocab", "DF-1")).toMatchObject({
        id: "ptask-legacy",
        factoryId: "ws-vocab",
        linkedRunIds: ["run-vocab", "task-shared", "task-vocab"],
        prRefs: [{ url: "https://example.test/pr/1", state: "open" }],
      });
      expect(tableColumnNames(dbPath, "tasks")).not.toContain("linked_blueprint_run_ids_json");
      expect(await store.getLibraryDocument("ws-vocab", "pdoc-legacy")).toMatchObject({
        factoryId: "ws-vocab",
        blobKey: "workspaces/ws-vocab/blobs/old",
      });
      expect((await store.listLibraryDocumentRevisions("ws-vocab", "pdoc-legacy"))[0]?.id).toBe(
        "prev-legacy",
      );
      expect(await store.getBlueprintRun("task-vocab")).toMatchObject({
        id: "task-vocab",
        factoryId: "ws-vocab",
        definitionSource: { owner: "acme", name: "api" },
      });
      expect((await store.listSessionsForBlueprintRun("task-vocab"))[0]).toMatchObject({
        id: "sess-vocab",
        blueprintRunId: "task-vocab",
      });
      expect(await store.getRun("run-vocab")).toMatchObject({
        id: "run-vocab",
        blueprintRunId: "task-vocab",
        factoryId: "ws-vocab",
      });
      expect(await store.getGate("gate-vocab")).toMatchObject({
        id: "gate-vocab",
        blueprintRunId: "task-vocab",
      });
      expect((await store.listUserQuestions({ factoryId: "ws-vocab" }))[0]).toMatchObject({
        id: "q-vocab",
        blueprintRunId: "task-vocab",
        factoryId: "ws-vocab",
      });
      expect((await store.listEvents({ blueprintRunId: "task-vocab" }))[0]?.blueprintRunId).toBe(
        "task-vocab",
      );
      expect((await store.listScoresForBlueprintRun("task-vocab"))[0]?.blueprintRunId).toBe(
        "task-vocab",
      );
      expect((await store.listMissingScores({ blueprintRunId: "task-vocab" }))[0]?.blueprintRunId).toBe(
        "task-vocab",
      );
      return;
    }

    if (!POSTGRES_URL) return;
    const dbName = `vocab_upg_${randomUUID().replaceAll("-", "")}`;
    const admin = new SQL(POSTGRES_URL);
    await admin.unsafe(`CREATE DATABASE ${dbName}`);
    const url = new URL(POSTGRES_URL);
    url.pathname = `/${dbName}`;
    cleanups.push(async () => {
      await admin.unsafe(`DROP DATABASE ${dbName} WITH (FORCE)`);
      await admin.close();
    });
    const executor = new BunPgQueryExecutor({ url: url.toString() });
    cleanups.push(() => executor.close());
    const drizzleDir = join(import.meta.dir, "../drizzle");
    const pre0021Files = readdirSync(drizzleDir)
      .filter((f) => f.endsWith(".sql") && f < "0021_")
      .sort();
    for (const file of pre0021Files) {
      for (const stmt of splitSqlStatements(readFileSync(join(drizzleDir, file), "utf8"))) {
        await executor.query(stmt);
      }
    }
    await executor.query(
      `INSERT INTO factory_snapshots (id, factory_name, compiled_ir, created_at)
       VALUES ('snap-vocab', 'f', '{"name":"f"}'::jsonb, $1::timestamptz)`,
      [now],
    );
    await executor.query(
      `INSERT INTO workspaces (id, name, goal, instructions, factory_choice, factory_name, factory_source_json, repos_json, status, version, wake_count_window, next_task_seq, created_at, updated_at)
       VALUES ('ws-vocab', 'Legacy Workspace', 'Goal', 'Instructions', 'repo', 'legacy-def', '{"codeForge":"github","owner":"acme","name":"api","branch":"main","commit":"abc"}', '[]', 'active', 2, 1, 2, $1::timestamptz, $1::timestamptz)`,
      [now],
    );
    await executor.query(
      `INSERT INTO workspace_messages (id, workspace_id, seq, role, content, created_at)
       VALUES ('wmsg-1', 'ws-vocab', 1, 'user', 'hello', $1::timestamptz)`,
      [now],
    );
    await executor.query(
      `INSERT INTO coordinator_events (id, workspace_id, kind, dedupe_key, payload_json, status, attempts, available_at, created_at)
       VALUES ('cev-1', 'ws-vocab', 'user_message', 'k1', '{}', 'pending', 0, $1::timestamptz, $1::timestamptz)`,
      [now],
    );
    await executor.query(
      `INSERT INTO project_tasks (id, workspace_id, task_key, title, status, priority, tags_json, linked_run_ids_json, linked_task_ids_json, pr_refs_json, version, created_at, updated_at)
       VALUES ('ptask-legacy', 'ws-vocab', 'DF-1', 'Legacy board task', 'queued', 'medium', '[]', '["run-vocab","task-shared"]', '["task-shared","task-vocab"]', '[{"url":"https://example.test/pr/1","state":"open"}]', 1, $1::timestamptz, $1::timestamptz)`,
      [now],
    );
    await executor.query(
      `INSERT INTO project_documents (id, workspace_id, path, content_type, blob_key, size_bytes, version, etag, author_kind, created_at, updated_at)
       VALUES ('pdoc-legacy', 'ws-vocab', 'MEMORY.md', 'text/markdown', 'workspaces/ws-vocab/blobs/old', 4, 1, 'old', 'human', $1::timestamptz, $1::timestamptz)`,
      [now],
    );
    await executor.query(
      `INSERT INTO project_document_revisions (id, document_id, version, blob_key, size_bytes, author_kind, summary, created_at)
       VALUES ('prev-legacy', 'pdoc-legacy', 1, 'workspaces/ws-vocab/blobs/old', 4, 'human', 'initial', $1::timestamptz)`,
      [now],
    );
    await executor.query(
      `INSERT INTO tasks (id, snapshot_id, workspace_id, trigger_source, prompt, status, scope_stack, version, factory_source, created_at, updated_at)
       VALUES ('task-vocab', 'snap-vocab', 'ws-vocab', 'web', 'Legacy Blueprint task', 'completed', '[]'::jsonb, 1, '{"codeForge":"github","owner":"acme","name":"api","branch":"main","commit":"abc"}'::jsonb, $1::timestamptz, $1::timestamptz)`,
      [now],
    );
    await executor.query(
      `INSERT INTO task_sessions (id, task_id, worker_name, is_root, scope_path, created_at, updated_at)
       VALUES ('sess-vocab', 'task-vocab', 'foreman', TRUE, '[]'::jsonb, $1::timestamptz, $1::timestamptz)`,
      [now],
    );
    await executor.query(
      `INSERT INTO runs (id, task_id, workspace_id, scope_path, worker_name, harness_type, status, created_at, started_at, updated_at)
       VALUES ('run-vocab', 'task-vocab', 'ws-vocab', '[]'::jsonb, 'implementer', 'mock', 'succeeded', $1::timestamptz, $1::timestamptz, $1::timestamptz)`,
      [now],
    );
    await executor.query(
      `INSERT INTO gates (id, task_id, run_id, stage_name, gate_name, prompt, expected_outputs, status, created_at)
       VALUES ('gate-vocab', 'task-vocab', 'run-vocab', 'plan', 'approval', 'Approve?', 'approved', 'open', $1::timestamptz)`,
      [now],
    );
    await executor.query(
      `INSERT INTO user_questions (id, run_id, task_id, workspace_id, questions_json, status, created_at)
       VALUES ('q-vocab', 'run-vocab', 'task-vocab', 'ws-vocab', '[]'::jsonb, 'open', $1::timestamptz)`,
      [now],
    );
    await executor.query(
      `INSERT INTO events (id, task_id, run_id, seq, kind, payload, ts)
       VALUES ('ev-vocab', 'task-vocab', 'run-vocab', 1, 'assistant_text', '{}'::jsonb, $1::timestamptz)`,
      [now],
    );
    await executor.query(
      `INSERT INTO scores (id, task_id, run_id, scorer_name, label, score, passed, rationale, created_at)
       VALUES ('score-vocab', 'task-vocab', 'run-vocab', 's', 'pass', 1, TRUE, 'ok', $1::timestamptz)`,
      [now],
    );
    await executor.query(
      `INSERT INTO missing_scores (target_id, scorer_name, task_id, reason, created_at)
       VALUES ('run-vocab', 's2', 'task-vocab', 'unknown', $1::timestamptz)`,
      [now],
    );

    await migratePgStateStore(executor);
    await migratePgStateStore(executor);
    // Replay all post-0020 migrations directly to prove the SQL itself is idempotent even without the fast-path skip.
    for (const file of ["0021_better_auth_pg.sql", "0022_factory_vocabulary_pg.sql", "0023_unify_task_linked_runs_pg.sql", "0024_idempotency_keys_pg.sql"]) {
      const migration = readFileSync(join(drizzleDir, file), "utf8");
      for (const stmt of splitSqlStatements(migration)) {
        await executor.query(stmt);
      }
    }
    const legacyNames = await executor.query<{ name: string }>(
      `SELECT indexname AS name FROM pg_indexes WHERE schemaname = 'public'
       UNION ALL
       SELECT conname AS name FROM pg_constraint WHERE connamespace = 'public'::regnamespace`,
    );
    expect(
      legacyNames.rows
        .map((row) => row.name)
        .filter((name) =>
          /(workspaces|workspace_messages|project_|task_sessions|tasks_snapshot_id|tasks_workspace_id|runs_task_id|gates_task_id|events_task_id|scores_task_id|missing_scores_task_id|user_questions_task_id|user_questions_workspace_id)/.test(
            name,
          ),
        ),
    ).toEqual([]);

    const pgStore = new PgStateStore(executor);
    expect(await pgStore.getFactory("ws-vocab")).toMatchObject({
      id: "ws-vocab",
      definitionMode: "repo",
      definitionName: "legacy-def",
    });
    expect((await pgStore.listFactoryMessages("ws-vocab"))[0]).toMatchObject({
      id: "wmsg-1",
      factoryId: "ws-vocab",
    });
    expect((await pgStore.listCoordinatorEvents("ws-vocab"))[0]?.factoryId).toBe("ws-vocab");
    expect(await pgStore.getTask("ws-vocab", "DF-1")).toMatchObject({
      id: "ptask-legacy",
      factoryId: "ws-vocab",
      linkedRunIds: ["run-vocab", "task-shared", "task-vocab"],
      prRefs: [{ url: "https://example.test/pr/1", state: "open" }],
    });
    const pgTaskColumns = await executor.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'tasks'`,
    );
    expect(pgTaskColumns.rows.map((row) => row.column_name)).not.toContain(
      "linked_blueprint_run_ids_json",
    );
    expect(await pgStore.getLibraryDocument("ws-vocab", "pdoc-legacy")).toMatchObject({
      factoryId: "ws-vocab",
      blobKey: "workspaces/ws-vocab/blobs/old",
    });
    expect((await pgStore.listLibraryDocumentRevisions("ws-vocab", "pdoc-legacy"))[0]?.id).toBe(
      "prev-legacy",
    );
    expect(await pgStore.getBlueprintRun("task-vocab")).toMatchObject({
      id: "task-vocab",
      factoryId: "ws-vocab",
    });
    expect((await pgStore.listSessionsForBlueprintRun("task-vocab"))[0]).toMatchObject({
      id: "sess-vocab",
      blueprintRunId: "task-vocab",
    });
    expect(await pgStore.getRun("run-vocab")).toMatchObject({
      id: "run-vocab",
      blueprintRunId: "task-vocab",
      factoryId: "ws-vocab",
    });
    expect(await pgStore.getGate("gate-vocab")).toMatchObject({
      id: "gate-vocab",
      blueprintRunId: "task-vocab",
    });
    expect((await pgStore.listUserQuestions({ factoryId: "ws-vocab" }))[0]).toMatchObject({
      id: "q-vocab",
      factoryId: "ws-vocab",
      blueprintRunId: "task-vocab",
    });
    expect((await pgStore.listEvents({ blueprintRunId: "task-vocab" }))[0]?.blueprintRunId).toBe(
      "task-vocab",
    );
    expect((await pgStore.listScoresForBlueprintRun("task-vocab"))[0]?.blueprintRunId).toBe(
      "task-vocab",
    );
    expect((await pgStore.listMissingScores({ blueprintRunId: "task-vocab" }))[0]?.blueprintRunId).toBe(
      "task-vocab",
    );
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
    const ws0 = await store.createFactory({
      id: "ws-zero",
      name: "Research Notes",
      goal: "Investigate architecture",
      definitionMode: "auto",
      repos: [],
      status: "active",
      createdAt: t0,
      updatedAt: t0,
    });
    expect(ws0.repos).toEqual([]);
    expect(ws0.version).toBe(0);
    expect(ws0.wakeCountWindow).toBe(0);

    // N repos (multi-repo workspace)
    const wsMulti = await store.createFactory({
      id: "ws-multi",
      name: "Platform Rollout",
      goal: "Ship API + Web together",
      instructions: "Keep PRs small",
      definitionMode: "repo",
      definitionName: "platform",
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
    const updated = await store.updateFactory(
      "ws-multi",
      { name: "Platform Rollout v2", goal: "Ship v2", status: "paused", updatedAt: t2 },
      0,
    );
    expect(updated?.version).toBe(1);
    expect(updated?.name).toBe("Platform Rollout v2");
    expect(updated?.status).toBe("paused");

    const stale = await store.updateFactory("ws-multi", { name: "Stale Overwrite" }, 0);
    expect(stale).toBeNull();
    expect((await store.getFactory("ws-multi"))?.name).toBe("Platform Rollout v2");

    // Status filter + bounded listing
    expect((await store.listFactories({ status: "active" })).map((w) => w.id)).toEqual(["ws-zero"]);
    expect((await store.listFactories({ status: "paused" })).map((w) => w.id)).toEqual(["ws-multi"]);
    expect(await store.listFactories({ limit: 1 })).toHaveLength(1);

    // Workspace messages: sequential seq + recent bounded slice in chronological order + afterSeq
    const m1 = await store.appendFactoryMessage({
      factoryId: "ws-zero",
      role: "user",
      content: "Message 1",
      createdAt: t0,
    });
    const m2 = await store.appendFactoryMessage({
      factoryId: "ws-zero",
      role: "assistant",
      content: "Reply 2",
      toolCalls: [{ name: "spawn_worker_run" }],
      triggerEventIds: ["cev-1"],
      createdAt: t1,
    });
    const m3 = await store.appendFactoryMessage({
      factoryId: "ws-zero",
      role: "user",
      content: "Message 3",
      createdAt: t2,
    });
    expect([m1.seq, m2.seq, m3.seq]).toEqual([1, 2, 3]);

    // Bounded recent messages returns the newest N in ascending seq order
    const recent = await store.listFactoryMessages("ws-zero", { limit: 2 });
    expect(recent.map((m) => m.seq)).toEqual([2, 3]);
    expect(recent[0]?.toolCalls).toEqual([{ name: "spawn_worker_run" }]);

    // Incremental afterSeq listing
    const incremental = await store.listFactoryMessages("ws-zero", { afterSeq: 1, limit: 10 });
    expect(incremental.map((m) => m.seq)).toEqual([2, 3]);
  });

  test("coordinator wake inbox deduplication, debounce, concurrent leasing, renewal/release, and completion", async () => {
    const store = await openWorkspaceTestStore(database);
    const t0 = "2026-12-26T00:00:00.000Z";
    const tFuture = "2026-12-26T00:05:00.000Z";
    const tAfter = "2026-12-26T00:06:00.000Z";

    await store.createFactory({
      id: "ws-a",
      name: "Workspace A",
      definitionMode: "auto",
      repos: [],
      status: "active",
      createdAt: t0,
      updatedAt: t0,
    });
    await store.createFactory({
      id: "ws-paused",
      name: "Paused Workspace",
      definitionMode: "auto",
      repos: [],
      status: "paused",
      createdAt: t0,
      updatedAt: t0,
    });

    // Deduplication on (workspace_id, dedupe_key)
    const ev1 = await store.enqueueCoordinatorEvent({
      factoryId: "ws-a",
      kind: "child_run_finished",
      dedupeKey: "run:r1:succeeded",
      payload: { runId: "r1" },
      availableAt: t0,
      createdAt: t0,
    });
    const ev1Dup = await store.enqueueCoordinatorEvent({
      factoryId: "ws-a",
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
      factoryId: "ws-paused",
      kind: "child_run_finished",
      dedupeKey: "run:r1:succeeded",
      payload: { runId: "r1" },
      availableAt: t0,
      createdAt: t0,
    });
    expect(evOtherWs).not.toBeNull();

    // Null dedupeKey allows multiple events; future availableAt respects debounce
    const ev2 = await store.enqueueCoordinatorEvent({
      factoryId: "ws-a",
      kind: "user_message",
      payload: { text: "immediate" },
      availableAt: t0,
      createdAt: t0,
    });
    const evFuture = await store.enqueueCoordinatorEvent({
      factoryId: "ws-a",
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
    const winnerOwner = batch.factory.leaseOwner!;
    const loserOwner = winnerOwner === "replica-a" ? "replica-b" : "replica-a";

    expect(batch.factory.id).toBe("ws-a");
    // Only the 2 ready events at t0 are claimed (evFuture remains pending until tFuture)
    expect(batch.events.map((e) => e.id).sort()).toEqual([ev1!.id, ev2!.id].sort());
    expect(batch.events.every((e) => e.status === "processing" && e.attempts === 1)).toBe(true);

    // Lease renewal & release respect ownership
    expect(await store.renewFactoryLease("ws-a", loserOwner, 30_000)).toBe(false);
    expect(await store.renewFactoryLease("ws-a", winnerOwner, 30_000)).toBe(true);
    expect(await store.releaseFactoryLease("ws-a", loserOwner)).toBe(false);

    // Complete first batch as done and release lease
    await store.completeCoordinatorEvents(
      batch.events.map((e) => e.id),
      { status: "done", processedAt: t0 },
    );
    expect(await store.releaseFactoryLease("ws-a", winnerOwner)).toBe(true);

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
    await store.releaseFactoryLease("ws-a", "replica-c");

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
    await store.createFactory({
      id: "ws-link",
      name: "Linked Work",
      definitionMode: "auto",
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
    await store.createBlueprintRun({
      id: "task-bp",
      snapshotId: "snap-ws",
      triggerSource: "api",
      prompt: "Ship feature",
      status: "running",
      scopeStack: [],
      createdAt: now,
      updatedAt: now,
    });

    const attachedRun = await store.attachRunToFactory("run-standalone", "ws-link");
    expect(attachedRun?.factoryId).toBe("ws-link");
    expect((await store.listRuns({ factoryId: "ws-link" })).map((r) => r.id)).toEqual([
      "run-standalone",
    ]);
    expect(await store.attachRunToFactory("missing-run", "ws-link")).toBeNull();

    const attachedTask = await store.attachBlueprintRunToFactory("task-bp", "ws-link");
    expect(attachedTask?.factoryId).toBe("ws-link");
    expect((await store.listBlueprintRunsForFactory("ws-link")).map((t) => t.id)).toEqual(["task-bp"]);
    expect(await store.attachBlueprintRunToFactory("missing-task", "ws-link")).toBeNull();

    // Detaching clears factoryId
    const detachedRun = await store.attachRunToFactory("run-standalone", null);
    expect(detachedRun?.factoryId).toBeUndefined();
    expect(await store.listRuns({ factoryId: "ws-link" })).toEqual([]);
  });

  test("upgrades an existing pre-0017 database cleanly without losing legacy runs or tasks", async () => {
    const now = "2026-12-26T00:00:00.000Z";
    if (database === "sqlite") {
      const dir = mkdtempSync(join(tmpdir(), "deepfactory-ws-upgrade-"));
      tempDirs.push(dir);
      const dbPath = join(dir, "state.db");
      const legacy = openLegacySqliteDb(dbPath);
      legacy.exec(`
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
      expect((await upgraded.getBlueprintRun("task-legacy"))?.id).toBe("task-legacy");
      expect((await upgraded.getRun("run-legacy"))?.id).toBe("run-legacy");

      await upgraded.createFactory({
        id: "ws-after-upgrade",
        name: "Upgraded Workspace",
        definitionMode: "auto",
        repos: [],
        status: "active",
        createdAt: now,
        updatedAt: now,
      });
      expect((await upgraded.attachRunToFactory("run-legacy", "ws-after-upgrade"))?.factoryId).toBe(
        "ws-after-upgrade",
      );
      expect((await upgraded.attachBlueprintRunToFactory("task-legacy", "ws-after-upgrade"))?.factoryId).toBe(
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
    expect((await pgStore.getBlueprintRun("task-legacy"))?.id).toBe("task-legacy");
    expect((await pgStore.getRun("run-legacy"))?.id).toBe("run-legacy");
    await pgStore.createFactory({
      id: "ws-after-upgrade",
      name: "Upgraded PG Workspace",
      definitionMode: "auto",
      repos: [],
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    expect((await pgStore.attachRunToFactory("run-legacy", "ws-after-upgrade"))?.factoryId).toBe(
      "ws-after-upgrade",
    );
    expect((await pgStore.attachBlueprintRunToFactory("task-legacy", "ws-after-upgrade"))?.factoryId).toBe(
      "ws-after-upgrade",
    );
  });
});

describe("PgStateStore SQL locking for Task Board & Library", () => {
  test("atomically increments workspaces.next_task_seq and uses FOR UPDATE for optimistic conflict checks", async () => {
    const queries: Array<{ text: string; params?: unknown[] }> = [];
    let nextSeq = 1;
    const fakePg: PgQueryExecutor = {
      transaction: (use) => use(fakePg),
      async query(text, params) {
        queries.push({ text, params });
        if (text.includes("UPDATE factories SET next_task_seq = next_task_seq + 1")) {
          nextSeq += 1;
          return { rows: [{ next_task_seq: nextSeq } as never] };
        }
        if (text.includes("INSERT INTO tasks")) {
          return {
            rows: [
              {
                id: params?.[0],
                factory_id: params?.[1],
                task_key: params?.[2],
                parent_task_id: params?.[3],
                title: params?.[4],
                description: params?.[5],
                status: params?.[6],
                priority: params?.[7],
                tags_json: params?.[8],
                notes: params?.[9],
                linked_run_ids_json: params?.[10],
                pr_refs_json: params?.[11],
                version: 0,
                created_at: params?.[12],
                updated_at: params?.[13],
              } as never,
            ],
          };
        }
        if (text.includes("SELECT * FROM tasks") && text.includes("FOR UPDATE")) {
          return {
            rows: [
              {
                id: "ptask-1",
                factory_id: "ws-pg",
                task_key: "DF-1",
                title: "Initial",
                status: "queued",
                priority: "medium",
                tags_json: "[]",
                linked_run_ids_json: "[]",
                pr_refs_json: "[]",
                version: 2,
                created_at: "2026-12-26T00:00:00.000Z",
                updated_at: "2026-12-26T00:00:00.000Z",
              } as never,
            ],
          };
        }
        if (text.includes("SELECT id FROM factories WHERE id = $1 FOR UPDATE")) {
          return { rows: [{ id: params?.[0] } as never] };
        }
        return { rows: [] };
      },
    };

    const pgStore = new PgStateStore(fakePg);
    const created = await pgStore.createTask({
      id: "ptask-1",
      factoryId: "ws-pg",
      title: "Initial",
      createdAt: "2026-12-26T00:00:00.000Z",
    });
    expect(created.taskKey).toBe("DF-1");
    expect(
      queries.some((q) => q.text.includes("UPDATE factories SET next_task_seq = next_task_seq + 1")),
    ).toBe(true);

    await expect(
      pgStore.updateTask("ws-pg", "ptask-1", { title: "Stale" }, 1),
    ).rejects.toBeInstanceOf(VersionConflictError);
    expect(queries.some((q) => q.text.includes("FOR UPDATE"))).toBe(true);
  });
});

describe.each(DATABASES)("Foreman Task Board & Workspace Library persistence (%s)", (database) => {
  test("creates monotonic per-workspace task keys safely under concurrency, filters, and enforces optimistic version locks", async () => {
    const store = await openWorkspaceTestStore(database);
    const t0 = "2026-12-26T00:00:00.000Z";
    const t1 = "2026-12-26T00:01:00.000Z";

    await store.createFactory({
      id: "ws-board-a",
      name: "Board A",
      definitionMode: "auto",
      repos: [],
      status: "active",
      createdAt: t0,
      updatedAt: t0,
    });
    await store.createFactory({
      id: "ws-board-b",
      name: "Board B",
      definitionMode: "auto",
      repos: [],
      status: "active",
      createdAt: t0,
      updatedAt: t0,
    });

    // Concurrent creates in WS A allocate unique monotonic DF-1..DF-5
    const createdA = await Promise.all(
      [1, 2, 3, 4, 5].map((n) =>
        store.createTask({
          factoryId: "ws-board-a",
          title: `Task ${n}`,
          status: n <= 2 ? "queued" : "in_progress",
          priority: n === 1 ? "urgent" : "medium",
          tags: n % 2 === 0 ? ["even", "api"] : ["odd"],
          createdAt: t0,
        }),
      ),
    );
    expect(createdA.map((t) => t.taskKey).sort()).toEqual(["DF-1", "DF-2", "DF-3", "DF-4", "DF-5"]);

    // Separate workspace starts independently at DF-1
    const taskB1 = await store.createTask({
      factoryId: "ws-board-b",
      title: "WS B Task 1",
      createdAt: t0,
    });
    expect(taskB1.taskKey).toBe("DF-1");

    // Deleting DF-5 does NOT reuse DF-5; next task gets DF-6
    const df1 = createdA.find((t) => t.taskKey === "DF-1")!;
    const df5 = await store.getTask("ws-board-a", "DF-5");
    expect(df5).not.toBeNull();
    expect(await store.deleteTask("ws-board-a", "DF-5", 0)).toBe(true);
    const df6 = await store.createTask({
      factoryId: "ws-board-a",
      parentTaskId: df1.id,
      title: "Child of first",
      tags: ["subtask"],
      createdAt: t1,
    });
    expect(df6.taskKey).toBe("DF-6");
    expect(df6.parentTaskId).toBe(df1.id);

    // Filtering + bounded limits
    expect(
      (await store.listTasks("ws-board-a", { status: "queued" })).every(
        (t) => t.status === "queued",
      ),
    ).toBe(true);
    expect(
      (await store.listTasks("ws-board-a", { parentTaskId: df1.id })).map(
        (t) => t.taskKey,
      ),
    ).toEqual(["DF-6"]);
    expect(
      (await store.listTasks("ws-board-a", { tag: "api" })).every((t) =>
        t.tags.includes("api"),
      ),
    ).toBe(true);
    expect(await store.listTasks("ws-board-a", { limit: 2 })).toHaveLength(2);

    // Optimistic version updates & conflicts
    const updated = await store.updateTask(
      "ws-board-a",
      df1.taskKey,
      {
        status: "needs_you",
        notes: "Needs review",
        linkedRunIds: ["run-1"],
        linkedBlueprintRunIds: ["task-1"],
        prRefs: [{ url: "https://github.com/acme/repo/pull/10", number: 10, state: "open" }],
        updatedAt: t1,
      },
      0,
    );
    if (!updated) throw new Error("Expected DF-1 to exist after the update");
    expect(updated.version).toBe(1);
    expect(updated.status).toBe("needs_you");
    expect(updated.linkedRunIds).toEqual(["run-1", "task-1"]);
    expect(updated.prRefs[0]?.number).toBe(10);

    // Both Factories have a DF-1. An explicit match can overlap the stored link.
    expect(await store.listTasksForRun("ws-board-a", "run-1", "DF-1")).toEqual([updated]);
    expect(await store.listTasksForRun("ws-board-a", "task-1")).toEqual([updated]);
    expect(await store.listTasksForRun("ws-board-a", "run-10")).toEqual([]);
    expect(await store.listTasksForRun("ws-board-b", "run-1", df1.id)).toEqual([]);

    try {
      await store.updateTask("ws-board-a", df1.id, { title: "Stale" }, 0);
      throw new Error("Expected VersionConflictError");
    } catch (err) {
      expect(err).toBeInstanceOf(VersionConflictError);
      expect((err as VersionConflictError).code).toBe("TASK_VERSION_CONFLICT");
      expect((err as VersionConflictError).currentVersion).toBe(1);
    }

    await expect(
      store.deleteTask("ws-board-a", df1.id, 0),
    ).rejects.toBeInstanceOf(VersionConflictError);
  });

  test("persists Library documents, revision history, prefix queries, optimistic locks, and non-destructive rollback", async () => {
    const store = await openWorkspaceTestStore(database);
    const t0 = "2026-12-26T00:00:00.000Z";
    const t1 = "2026-12-26T00:01:00.000Z";
    const t2 = "2026-12-26T00:02:00.000Z";

    await store.createFactory({
      id: "ws-lib",
      name: "Library WS",
      definitionMode: "auto",
      repos: [],
      status: "active",
      createdAt: t0,
      updatedAt: t0,
    });

    // Create v1 with expectedVersion: 0
    const created = await store.upsertLibraryDocument({
      factoryId: "ws-lib",
      path: "docs/arch.md",
      contentType: "text/markdown; charset=utf-8",
      blobKey: "workspaces/ws-lib/blobs/aaa111",
      sizeBytes: 12,
      etag: "aaa111",
      authorKind: "human",
      summary: "v1 draft",
      expectedVersion: 0,
      nowIso: t0,
    });
    expect(created.created).toBe(true);
    expect(created.document.version).toBe(1);
    expect(created.revision.version).toBe(1);

    // Create-only expectedVersion: 0 now conflicts
    await expect(
      store.upsertLibraryDocument({
        factoryId: "ws-lib",
        path: "docs/arch.md",
        contentType: "text/markdown; charset=utf-8",
        blobKey: "workspaces/ws-lib/blobs/bbb222",
        sizeBytes: 14,
        etag: "bbb222",
        authorKind: "human",
        expectedVersion: 0,
      }),
    ).rejects.toBeInstanceOf(VersionConflictError);

    // Update v2 with expectedEtag
    const updated = await store.upsertLibraryDocument({
      factoryId: "ws-lib",
      path: "docs/arch.md",
      contentType: "text/markdown; charset=utf-8",
      blobKey: "workspaces/ws-lib/blobs/bbb222",
      sizeBytes: 24,
      etag: "bbb222",
      authorKind: "foreman",
      summary: "v2 expanded",
      expectedEtag: "aaa111",
      nowIso: t1,
    });
    expect(updated.created).toBe(false);
    expect(updated.document.version).toBe(2);
    expect(updated.revision.version).toBe(2);

    // Stale ETag throws VersionConflictError
    await expect(
      store.upsertLibraryDocument({
        factoryId: "ws-lib",
        path: "docs/arch.md",
        contentType: "text/markdown; charset=utf-8",
        blobKey: "workspaces/ws-lib/blobs/ccc333",
        sizeBytes: 30,
        etag: "ccc333",
        authorKind: "worker",
        authorRunId: "run-w1",
        expectedEtag: "aaa111",
      }),
    ).rejects.toBeInstanceOf(VersionConflictError);

    // Prefix listing & wildcard escaping
    await store.upsertLibraryDocument({
      factoryId: "ws-lib",
      path: "docs/a_b.md",
      contentType: "text/markdown; charset=utf-8",
      blobKey: "workspaces/ws-lib/blobs/ddd444",
      sizeBytes: 5,
      etag: "ddd444",
      authorKind: "human",
      nowIso: t1,
    });
    await store.upsertLibraryDocument({
      factoryId: "ws-lib",
      path: "docs/axb.md",
      contentType: "text/markdown; charset=utf-8",
      blobKey: "workspaces/ws-lib/blobs/eee555",
      sizeBytes: 5,
      etag: "eee555",
      authorKind: "human",
      nowIso: t1,
    });
    await store.upsertLibraryDocument({
      factoryId: "ws-lib",
      path: "plans/p2.md",
      contentType: "text/markdown; charset=utf-8",
      blobKey: "workspaces/ws-lib/blobs/fff666",
      sizeBytes: 5,
      etag: "fff666",
      authorKind: "foreman",
      nowIso: t1,
    });

    expect((await store.listLibraryDocuments("ws-lib", { prefix: "docs/" })).map((d) => d.path)).toEqual([
      "docs/a_b.md",
      "docs/arch.md",
      "docs/axb.md",
    ]);
    // Literal underscore must not match 'x'
    expect((await store.listLibraryDocuments("ws-lib", { prefix: "docs/a_" })).map((d) => d.path)).toEqual([
      "docs/a_b.md",
    ]);
    expect(await store.listLibraryDocuments("ws-lib", { limit: 2 })).toHaveLength(2);
    expect(await store.getLibraryDocumentUsage!("ws-lib")).toEqual({
      fileCount: 4,
      totalBytes: 39,
    });
    expect(await store.getLibraryDocumentUsage!("ws-nonexistent")).toEqual({
      fileCount: 0,
      totalBytes: 0,
    });

    // Rollback to v1 creates v3 and preserves full history [3, 2, 1]
    await expect(
      store.rollbackLibraryDocument({
        factoryId: "ws-lib",
        documentId: created.document.id,
        targetVersion: 1,
        authorKind: "human",
        expectedVersion: 1,
      }),
    ).rejects.toBeInstanceOf(VersionConflictError);

    const rolled = await store.rollbackLibraryDocument({
      factoryId: "ws-lib",
      documentId: created.document.id,
      targetVersion: 1,
      authorKind: "human",
      summary: "Restore v1",
      expectedVersion: 2,
      nowIso: t2,
    });
    expect(rolled?.document.version).toBe(3);
    expect(rolled?.document.blobKey).toBe("workspaces/ws-lib/blobs/aaa111");
    expect(rolled?.document.etag).toBe("aaa111");
    expect(await store.getLibraryDocumentUsage!("ws-lib")).toEqual({
      fileCount: 4,
      totalBytes: 27,
    });
    expect(rolled?.revision.summary).toBe("Restore v1");

    const revs = await store.listLibraryDocumentRevisions("ws-lib", created.document.id);
    expect(revs.map((r) => r.version)).toEqual([3, 2, 1]);

    // Delete respects optimistic version and cascades revisions
    await expect(
      store.deleteLibraryDocument("ws-lib", { path: "docs/arch.md" }, { expectedVersion: 2 }),
    ).rejects.toBeInstanceOf(VersionConflictError);
    const deleted = await store.deleteLibraryDocument(
      "ws-lib",
      { path: "docs/arch.md" },
      { expectedVersion: 3 },
    );
    expect(deleted?.id).toBe(created.document.id);
    expect(await store.getLibraryDocumentByPath("ws-lib", "docs/arch.md")).toBeNull();
    expect(await store.listLibraryDocumentRevisions("ws-lib", created.document.id)).toEqual([]);
  });

  test("upgrades a pre-0018 database cleanly and enables Task Board + Library on existing workspaces", async () => {
    const now = "2026-12-26T00:00:00.000Z";
    if (database === "sqlite") {
      const dir = mkdtempSync(join(tmpdir(), "deepfactory-0018-upgrade-"));
      tempDirs.push(dir);
      const dbPath = join(dir, "state.db");
      const legacy = openLegacySqliteDb(dbPath);
      legacy.exec(`
        INSERT INTO workspaces (id, name, factory_choice, repos_json, status, version, wake_count_window, created_at, updated_at)
          VALUES ('ws-pre18', 'Legacy WS', 'auto', '[]', 'active', 0, 0, '${now}', '${now}');
      `);
      legacy.close();

      const upgraded = new SqliteStateStore(dbPath);
      cleanups.push(() => upgraded.close());
      const task = await upgraded.createTask({
        factoryId: "ws-pre18",
        title: "First upgraded task",
        createdAt: now,
      });
      expect(task.taskKey).toBe("DF-1");
      const doc = await upgraded.upsertLibraryDocument({
        factoryId: "ws-pre18",
        path: "MEMORY.md",
        contentType: "text/markdown; charset=utf-8",
        blobKey: "workspaces/ws-pre18/blobs/abc",
        sizeBytes: 3,
        etag: "abc",
        authorKind: "foreman",
        nowIso: now,
      });
      expect(doc.document.version).toBe(1);
      return;
    }

    const dbName = `ws_0018_${randomUUID().replaceAll("-", "")}`;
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
    const pre0018Files = readdirSync(drizzleDir)
      .filter((f) => f.endsWith(".sql") && f < "0018_")
      .sort();
    for (const file of pre0018Files) {
      for (const stmt of splitSqlStatements(readFileSync(join(drizzleDir, file), "utf8"))) {
        await executor.query(stmt);
      }
    }
    await executor.query(
      `INSERT INTO workspaces (id, name, factory_choice, repos_json, status, version, wake_count_window, created_at, updated_at)
       VALUES ('ws-pre18', 'Legacy PG WS', 'auto', '[]', 'active', 0, 0, $1::timestamptz, $1::timestamptz)`,
      [now],
    );

    await migratePgStateStore(executor);
    await migratePgStateStore(executor);

    const pgStore = new PgStateStore(executor);
    const task = await pgStore.createTask({
      factoryId: "ws-pre18",
      title: "First upgraded PG task",
      createdAt: now,
    });
    expect(task.taskKey).toBe("DF-1");
    const doc = await pgStore.upsertLibraryDocument({
      factoryId: "ws-pre18",
      path: "MEMORY.md",
      contentType: "text/markdown; charset=utf-8",
      blobKey: "workspaces/ws-pre18/blobs/abc",
      sizeBytes: 3,
      etag: "abc",
      authorKind: "foreman",
      nowIso: now,
    });
    expect(doc.document.version).toBe(1);
  });
});

describe.each(DATABASES)("Ticket 4 idempotency keys and cursor pagination (%s)", (database) => {
  test("stores idempotent responses scoped by principal, ignores duplicate writes, and purges expired rows", async () => {
    const store = await openWorkspaceTestStore(database);
    const now = "2026-12-26T00:00:00.000Z";
    const base = {
      principal: "alice:operator:*:fp1",
      keyHash: "hash-key-1",
      method: "POST",
      path: "/api/v1/runs",
      requestHash: "body-hash-1",
      createdAt: now,
      expiresAt: "2026-12-27T00:00:00.000Z",
    };
    await store.saveIdempotencyKey({ ...base, responseStatus: 201, responseBody: '{"run":{"id":"run-1"}}' });
    expect(await store.getIdempotencyKey(base.principal, base.keyHash)).toMatchObject({
      principal: base.principal,
      keyHash: base.keyHash,
      method: "POST",
      path: "/api/v1/runs",
      requestHash: "body-hash-1",
      responseStatus: 201,
      responseBody: '{"run":{"id":"run-1"}}',
      createdAt: now,
      expiresAt: base.expiresAt,
    });
    // Same principal + key hash is write-once (no duplicate side effects on replay).
    await store.saveIdempotencyKey({ ...base, responseStatus: 500, responseBody: '{"error":"different"}' });
    expect((await store.getIdempotencyKey(base.principal, base.keyHash))?.responseBody).toContain("run-1");
    // Another principal/key never collides with the first.
    expect(await store.getIdempotencyKey("bob:operator:*:fp2", base.keyHash)).toBeNull();
    await store.saveIdempotencyKey({
      ...base,
      principal: "bob:operator:*:fp2",
      responseStatus: 202,
      responseBody: '{"run":{"id":"run-2"}}',
    });
    expect((await store.getIdempotencyKey("bob:operator:*:fp2", base.keyHash))?.responseStatus).toBe(202);
    // Expired records are purged.
    await store.saveIdempotencyKey({
      ...base,
      keyHash: "hash-expired",
      expiresAt: "2026-12-25T00:00:00.000Z",
      responseStatus: 200,
      responseBody: "{}",
    });
    expect(await store.purgeExpiredIdempotencyKeys(now)).toBe(1);
    expect(await store.getIdempotencyKey(base.principal, "hash-expired")).toBeNull();
    expect(await store.getIdempotencyKey(base.principal, base.keyHash)).not.toBeNull();
  });

  test("factory, task, run, blueprint-run, and library list cursors use stable keyset ordering", async () => {
    const store = await openWorkspaceTestStore(database);
    const t = (n: number) => `2026-12-26T00:0${n}:00.000Z`;
    for (const [index, id] of ["ws-a", "ws-b", "ws-c"].entries()) {
      await store.createFactory({
        id,
        name: `Factory ${id}`,
        definitionMode: "auto",
        repos: [],
        status: "active",
        createdAt: t(index),
        updatedAt: t(index),
      });
    }
    // Newest first: ws-c, ws-b, ws-a
    const firstFactories = await store.listFactories({ limit: 2 });
    expect(firstFactories.map((f) => f.id)).toEqual(["ws-c", "ws-b"]);
    const nextFactories = await store.listFactories({
      limit: 2,
      cursor: { id: firstFactories.at(-1)!.id, updatedAt: firstFactories.at(-1)!.updatedAt },
    });
    expect(nextFactories.map((f) => f.id)).toEqual(["ws-a"]);
    expect((await store.listFactories({ name: "Factory ws-b" })).map((f) => f.id)).toEqual(["ws-b"]);

    for (const [index, title] of ["Task one", "Task two", "Task three"].entries()) {
      const task = await store.createTask({
        factoryId: "ws-c",
        title,
        createdAt: t(index),
        updatedAt: t(index),
      });
      expect(task.taskKey).toBe(`DF-${index + 1}`);
    }
    const firstTasks = await store.listTasks("ws-c", { limit: 2 });
    const nextTasks = await store.listTasks("ws-c", {
      limit: 2,
      cursor: { id: firstTasks.at(-1)!.id, updatedAt: firstTasks.at(-1)!.updatedAt },
    });
    expect(nextTasks).toHaveLength(1);
    expect(nextTasks[0]!.title).toBe("Task one");

    for (const [index, id] of ["run-a", "run-b", "run-c"].entries()) {
      await store.createRun({
        id,
        scopePath: [],
        workerName: "w",
        harnessType: "mock",
        status: "succeeded",
        createdAt: t(index),
        startedAt: t(index),
        updatedAt: t(index),
      });
    }
    const firstRuns = await store.listRuns({ limit: 2 });
    expect(firstRuns.map((r) => r.id)).toEqual(["run-c", "run-b"]);
    const nextRuns = await store.listRuns({
      limit: 2,
      cursor: { id: firstRuns.at(-1)!.id, updatedAt: firstRuns.at(-1)!.updatedAt },
    });
    expect(nextRuns.map((r) => r.id)).toEqual(["run-a"]);

    const compiled = compileFactory(SAMPLE_FACTORY);
    if (!compiled.ok) throw new Error("The sample factory doesn't compile");
    await store.saveSnapshot({
      id: "snap-cursor",
      factoryName: compiled.factory.name,
      compiledIr: compiled.factory,
      createdAt: t(0),
    });
    for (const [index, id] of ["task-a", "task-b", "task-c"].entries()) {
      await store.createBlueprintRun({
        id,
        snapshotId: "snap-cursor",
        triggerSource: "api",
        prompt: id,
        status: "completed",
        scopeStack: [],
        factoryId: "ws-c",
        createdAt: t(index),
        updatedAt: t(index),
      });
    }
    const firstBlueprint = await store.listBlueprintRuns(2);
    expect(firstBlueprint.map((r) => r.id)).toEqual(["task-c", "task-b"]);
    const nextBlueprint = await store.listBlueprintRuns(2, {
      id: firstBlueprint.at(-1)!.id,
      updatedAt: firstBlueprint.at(-1)!.updatedAt,
    });
    expect(nextBlueprint.map((r) => r.id)).toEqual(["task-a"]);
    const byFactory = await store.listBlueprintRunsForFactory("ws-c", 2);
    const nextByFactory = await store.listBlueprintRunsForFactory("ws-c", 2, {
      id: byFactory.at(-1)!.id,
      updatedAt: byFactory.at(-1)!.updatedAt,
    });
    expect(byFactory.map((r) => r.id)).toEqual(["task-c", "task-b"]);
    expect(nextByFactory.map((r) => r.id)).toEqual(["task-a"]);

    for (const [version, path] of ["MEMORY.md", "docs/a.md", "docs/b.md"].entries()) {
      await store.upsertLibraryDocument({
        factoryId: "ws-c",
        path,
        contentType: "text/markdown; charset=utf-8",
        blobKey: `blob-${version}`,
        sizeBytes: 1,
        etag: `etag-${version}`,
        authorKind: "human",
        nowIso: t(version),
      });
    }
    const firstDocs = await store.listLibraryDocuments("ws-c", { limit: 2 });
    expect(firstDocs.map((d) => d.path)).toEqual(["MEMORY.md", "docs/a.md"]);
    const nextDocs = await store.listLibraryDocuments("ws-c", {
      limit: 2,
      cursor: { id: firstDocs.at(-1)!.id, path: firstDocs.at(-1)!.path },
    });
    expect(nextDocs.map((d) => d.path)).toEqual(["docs/b.md"]);
  });
});
