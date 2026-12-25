import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { and, asc, desc, eq, gt, inArray, isNull, max, or } from "drizzle-orm";
import { drizzle, type BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import type {
  BenchmarkRunRecord,
  BenchmarkRunStatus,
  BenchmarkTrialRecord,
  CoordinatorEventBatch,
  CoordinatorEventKind,
  CoordinatorEventRecord,
  CoordinatorEventStatus,
  EventRecord,
  FactorySnapshotRecord,
  FactorySource,
  FactorySourceFile,
  GateRecord,
  NormalizedEvent,
  RunGitOutcome,
  RunListFilter,
  RunMailboxKind,
  RunMailboxMessage,
  RunMessageRecord,
  RunRecord,
  RunRepoSpec,
  RunStatus,
  ScopeFrame,
  MissingScoreRecord,
  ScoreRecord,
  StateStore,
  TaskBudget,
  TaskRecord,
  TaskRetry,
  TaskStatus,
  TaskStep,
  UsageMetrics,
  WebhookDeliveryRecord,
  WorkspaceFactoryChoice,
  WorkspaceListFilter,
  WorkspaceMessageRecord,
  WorkspaceMessageRole,
  WorkspaceRecord,
  WorkspaceStatus,
  WorkspaceUpdatePatch,
} from "@deepagentsdk/factory-protocol";
import { getRepoKey } from "@deepagentsdk/factory-protocol";
import type { CompiledFactory } from "@deepagentsdk/factory-spec";
import * as schema from "./schema-sqlite.ts";

const SQLITE_DDL = `
PRAGMA busy_timeout = 5000;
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
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_workspaces_status_updated ON workspaces (status, updated_at DESC);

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

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  task_id TEXT REFERENCES tasks(id),
  workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
  parent_run_id TEXT,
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

const EXTRA_TASK_COLUMNS: Array<[string, string]> = [
  ["workspace_id", "TEXT"],
  ["error_message", "TEXT"],
  ["version", "INTEGER NOT NULL DEFAULT 0"],
  ["budget_json", "TEXT"],
  ["factory_source_json", "TEXT"],
  ["retried_at", "TEXT"],
];

const EXTRA_BENCHMARK_TRIAL_COLUMNS: Array<[string, string]> = [["is_scored", "INTEGER NOT NULL DEFAULT 1"]];

const EXTRA_RUN_COLUMNS: Array<[string, string]> = [
  ["workspace_id", "TEXT"],
  ["title", "TEXT"],
  ["trigger_source", "TEXT NOT NULL DEFAULT 'blueprint'"],
  ["external_ref", "TEXT"],
  ["factory_name", "TEXT"],
  ["factory_snapshot_id", "TEXT"],
  ["factory_source_json", "TEXT"],
  ["model", "TEXT"],
  ["reported_model", "TEXT"],
  ["reasoning_level", "TEXT"],
  ["runner_name", "TEXT"],
  ["repo_spec_json", "TEXT"],
  ["workspace_snapshot_key", "TEXT"],
  ["git_outcome_json", "TEXT"],
  ["lease_owner", "TEXT"],
  ["lease_expires_at", "TEXT"],
  ["cancel_requested_at", "TEXT"],
  ["restarted_message_id", "TEXT"],
  ["error_code", "TEXT"],
  ["error_message", "TEXT"],
  ["created_at", "TEXT NOT NULL DEFAULT ''"],
  ["updated_at", "TEXT NOT NULL DEFAULT ''"],
];

/** Whether no unfinished Blueprint task takes care of the run. */
const RUN_IS_FREE = `(task_id IS NULL OR EXISTS (
  SELECT 1 FROM tasks
  WHERE tasks.id = runs.task_id AND tasks.status IN ('completed', 'failed', 'cancelled')
))`;

/** Takes the time half a lease from now. */
const PARENT_MAY_BE_CUT_OFF = `EXISTS (
  SELECT 1 FROM runs AS parent
  WHERE parent.id = runs.parent_run_id
    AND parent.status IN ('running', 'cancelling')
    AND parent.lease_expires_at <= ?
)`;

/** Takes the task's id. */
const RUN_TREE = `WITH RECURSIVE tree(id) AS (
  SELECT id FROM runs WHERE task_id = ?
  UNION
  SELECT runs.id FROM runs JOIN tree ON runs.parent_run_id = tree.id
)`;

/** Runs of a task that someone has answered an approval of, and that wait for no other. */
const ANSWERED_RUNS = `SELECT id FROM runs
  WHERE task_id = ? AND status = 'paused_on_gate' AND NOT EXISTS (
    SELECT 1 FROM gates WHERE gates.run_id = runs.id AND gates.status = 'open'
  )`;

function toTaskValues(
  patch: Partial<Pick<TaskRecord, "status" | "scopeStack" | "errorMessage" | "updatedAt">>,
): Partial<typeof schema.tasks.$inferInsert> {
  return {
    updatedAt: patch.updatedAt ?? new Date().toISOString(),
    ...(patch.status !== undefined ? { status: patch.status } : {}),
    ...(patch.scopeStack !== undefined ? { scopeStackJson: JSON.stringify(patch.scopeStack) } : {}),
    ...(patch.errorMessage !== undefined ? { errorMessage: patch.errorMessage } : {}),
    ...(patch.status && patch.status !== "running" ? { leaseOwner: null, leaseExpiresAt: null } : {}),
  };
}

function mapTaskRow(row: typeof schema.tasks.$inferSelect): TaskRecord {
  return {
    id: row.id,
    snapshotId: row.snapshotId,
    ...(row.workspaceId ? { workspaceId: row.workspaceId } : {}),
    triggerSource: row.triggerSource,
    ...(row.triggerPayloadJson
      ? { triggerPayload: JSON.parse(row.triggerPayloadJson) as Record<string, unknown> }
      : {}),
    prompt: row.prompt,
    status: row.status as TaskStatus,
    scopeStack: JSON.parse(row.scopeStackJson) as ScopeFrame[],
    ...(row.errorMessage ? { errorMessage: row.errorMessage } : {}),
    ...(row.budgetJson ? { budget: JSON.parse(row.budgetJson) as TaskBudget } : {}),
    ...(row.factorySourceJson
      ? { factorySource: JSON.parse(row.factorySourceJson) as FactorySource }
      : {}),
    ...(row.retriedAt ? { retriedAt: row.retriedAt } : {}),
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapRunRow(row: typeof schema.runs.$inferSelect): RunRecord {
  return {
    id: row.id,
    ...(row.taskId ? { taskId: row.taskId } : {}),
    ...(row.workspaceId ? { workspaceId: row.workspaceId } : {}),
    ...(row.parentRunId ? { parentRunId: row.parentRunId } : {}),
    scopePath: JSON.parse(row.scopePathJson) as string[],
    ...(row.stageName ? { stageName: row.stageName } : {}),
    ...(row.title ? { title: row.title } : {}),
    ...(row.triggerSource ? { triggerSource: row.triggerSource } : {}),
    ...(row.externalRef ? { externalRef: row.externalRef } : {}),
    ...(row.factoryName ? { factoryName: row.factoryName } : {}),
    ...(row.factorySnapshotId ? { factorySnapshotId: row.factorySnapshotId } : {}),
    ...(row.factorySourceJson
      ? { factorySource: JSON.parse(row.factorySourceJson) as FactorySource }
      : {}),
    workerName: row.workerName,
    harnessType: row.harnessType,
    ...(row.model ? { model: row.model } : {}),
    ...(row.reportedModel ? { reportedModel: row.reportedModel } : {}),
    ...(row.reasoningLevel ? { reasoningLevel: row.reasoningLevel } : {}),
    ...(row.runnerName ? { runnerName: row.runnerName } : {}),
    ...(row.harnessSessionId ? { harnessSessionId: row.harnessSessionId } : {}),
    ...(row.sandboxTarget ? { sandboxTarget: row.sandboxTarget } : {}),
    ...(row.repoSpecJson ? { repoSpec: JSON.parse(row.repoSpecJson) as RunRepoSpec } : {}),
    ...(row.workspaceSnapshotKey ? { workspaceSnapshotKey: row.workspaceSnapshotKey } : {}),
    ...(row.gitOutcomeJson ? { gitOutcome: JSON.parse(row.gitOutcomeJson) as RunGitOutcome } : {}),
    status: row.status as RunStatus,
    ...(row.inputsJson ? { inputs: JSON.parse(row.inputsJson) as Record<string, unknown> } : {}),
    ...(row.outputsJson ? { outputs: JSON.parse(row.outputsJson) as Record<string, unknown> } : {}),
    ...(row.usageJson ? { usage: JSON.parse(row.usageJson) as UsageMetrics } : {}),
    ...(row.leaseOwner ? { leaseOwner: row.leaseOwner } : {}),
    ...(row.leaseExpiresAt ? { leaseExpiresAt: row.leaseExpiresAt } : {}),
    ...(row.cancelRequestedAt ? { cancelRequestedAt: row.cancelRequestedAt } : {}),
    ...(row.restartedMessageId ? { restartedMessageId: row.restartedMessageId } : {}),
    ...(row.errorCode ? { errorCode: row.errorCode } : {}),
    ...(row.errorMessage ? { errorMessage: row.errorMessage } : {}),
    ...(row.createdAt ? { createdAt: row.createdAt } : {}),
    startedAt: row.startedAt,
    ...(row.finishedAt ? { finishedAt: row.finishedAt } : {}),
    ...(row.updatedAt ? { updatedAt: row.updatedAt } : {}),
  };
}

function mapRunMessageRow(row: typeof schema.runMessages.$inferSelect): RunMessageRecord {
  return {
    id: row.id,
    runId: row.runId,
    seq: row.seq,
    role: row.role as RunMessageRecord["role"],
    ...(row.author ? { author: row.author } : {}),
    content: row.content,
    status: row.status as RunMessageRecord["status"],
    ...(row.snapshotKey ? { snapshotKey: row.snapshotKey } : {}),
    createdAt: row.createdAt,
    ...(row.startedAt ? { startedAt: row.startedAt } : {}),
    ...(row.finishedAt ? { finishedAt: row.finishedAt } : {}),
  };
}

function mapGateRow(row: typeof schema.gates.$inferSelect): GateRecord {
  return {
    id: row.id,
    taskId: row.taskId,
    runId: row.runId,
    stageName: row.stageName,
    gateName: row.gateName,
    prompt: row.prompt,
    expectedOutputs: row.expectedOutputs,
    status: row.status as GateRecord["status"],
    ...(row.responseAnswer ? { responseAnswer: row.responseAnswer } : {}),
    ...(row.responseNote ? { responseNote: row.responseNote } : {}),
    ...(row.answeredBy ? { answeredBy: row.answeredBy } : {}),
    ...(row.checkpointKey ? { checkpointKey: row.checkpointKey } : {}),
    createdAt: row.createdAt,
    ...(row.answeredAt ? { answeredAt: row.answeredAt } : {}),
  };
}

function clampLimit(limit: number | undefined, defaultLimit: number, maxLimit = 200): number {
  if (limit === undefined || !Number.isFinite(limit)) return defaultLimit;
  return Math.max(1, Math.min(Math.floor(limit), maxLimit));
}

function normalizeIso(ts: string): string {
  const parsed = Date.parse(ts);
  return Number.isNaN(parsed) ? ts : new Date(parsed).toISOString();
}

function mapWorkspaceRow(row: typeof schema.workspaces.$inferSelect): WorkspaceRecord {
  return {
    id: row.id,
    name: row.name,
    ...(row.goal != null ? { goal: row.goal } : {}),
    ...(row.instructions != null ? { instructions: row.instructions } : {}),
    factoryChoice: row.factoryChoice as WorkspaceFactoryChoice,
    ...(row.factoryName != null ? { factoryName: row.factoryName } : {}),
    ...(row.factorySourceJson
      ? { factorySource: JSON.parse(row.factorySourceJson) as FactorySource }
      : {}),
    repos: JSON.parse(row.reposJson || "[]") as RunRepoSpec[],
    status: row.status as WorkspaceStatus,
    version: row.version,
    ...(row.leaseOwner != null ? { leaseOwner: row.leaseOwner } : {}),
    ...(row.leaseExpiresAt != null ? { leaseExpiresAt: row.leaseExpiresAt } : {}),
    ...(row.lastWakeAt != null ? { lastWakeAt: row.lastWakeAt } : {}),
    wakeCountWindow: row.wakeCountWindow,
    ...(row.wakeWindowStartedAt != null ? { wakeWindowStartedAt: row.wakeWindowStartedAt } : {}),
    ...(row.sessionSummary != null ? { sessionSummary: row.sessionSummary } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapWorkspaceMessageRow(
  row: typeof schema.workspaceMessages.$inferSelect,
): WorkspaceMessageRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    seq: row.seq,
    role: row.role as WorkspaceMessageRole,
    content: row.content,
    ...(row.toolCallsJson ? { toolCalls: JSON.parse(row.toolCallsJson) as unknown[] } : {}),
    ...(row.triggerEventIdsJson
      ? { triggerEventIds: JSON.parse(row.triggerEventIdsJson) as string[] }
      : {}),
    ...(row.usageJson ? { usage: JSON.parse(row.usageJson) as UsageMetrics } : {}),
    createdAt: row.createdAt,
  };
}

function mapCoordinatorEventRow(
  row: typeof schema.coordinatorEvents.$inferSelect,
): CoordinatorEventRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    kind: row.kind as CoordinatorEventKind,
    ...(row.dedupeKey != null ? { dedupeKey: row.dedupeKey } : {}),
    payload: JSON.parse(row.payloadJson) as Record<string, unknown>,
    status: row.status as CoordinatorEventStatus,
    attempts: row.attempts,
    availableAt: row.availableAt,
    ...(row.errorMessage != null ? { errorMessage: row.errorMessage } : {}),
    createdAt: row.createdAt,
    ...(row.processedAt != null ? { processedAt: row.processedAt } : {}),
  };
}

export class SqliteStateStore implements StateStore {
  readonly id = "sqlite";
  private readonly sqlite: Database;
  private readonly db: BunSQLiteDatabase<typeof schema>;

  constructor(dbPath: string = ":memory:") {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.sqlite = new Database(dbPath);
    this.sqlite.exec(SQLITE_DDL);
    this.ensureLegacyColumns();
    this.db = drizzle(this.sqlite, { schema });
  }

  private ensureLegacyColumns(): void {
    const extraColumns: Array<[table: string, columns: Array<[string, string]>]> = [
      ["factory_snapshots", [["files_json", "TEXT"]]],
      ["runs", EXTRA_RUN_COLUMNS],
      ["tasks", EXTRA_TASK_COLUMNS],
      ["benchmark_trials", EXTRA_BENCHMARK_TRIAL_COLUMNS],
    ];
    for (const [table, columns] of extraColumns) {
      const existing = new Set(
        this.sqlite
          .query<{ name: string }, []>(`PRAGMA table_info(${table})`)
          .all()
          .map((c) => c.name),
      );
      for (const [col, def] of columns) {
        if (!existing.has(col)) {
          this.sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
        }
      }
    }
    this.sqlite.exec(`
      CREATE INDEX IF NOT EXISTS idx_runs_workspace ON runs (workspace_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_tasks_workspace ON tasks (workspace_id, updated_at DESC);
    `);
  }

  close(): void {
    this.sqlite.close();
  }

  async saveSnapshot(snapshot: FactorySnapshotRecord): Promise<void> {
    this.db
      .insert(schema.factorySnapshots)
      .values({
        id: snapshot.id,
        factoryName: snapshot.factoryName,
        gitSha: snapshot.gitSha ?? null,
        compiledIrJson: JSON.stringify(snapshot.compiledIr),
        filesJson: snapshot.files ? JSON.stringify(snapshot.files) : null,
        createdAt: snapshot.createdAt,
      })
      .onConflictDoNothing()
      .run();
  }

  async getSnapshot(id: string): Promise<FactorySnapshotRecord | null> {
    const row = this.db
      .select()
      .from(schema.factorySnapshots)
      .where(eq(schema.factorySnapshots.id, id))
      .get();
    if (!row) return null;
    return {
      id: row.id,
      factoryName: row.factoryName,
      ...(row.gitSha ? { gitSha: row.gitSha } : {}),
      compiledIr: JSON.parse(row.compiledIrJson) as CompiledFactory,
      ...(row.filesJson ? { files: JSON.parse(row.filesJson) as FactorySourceFile[] } : {}),
      createdAt: row.createdAt,
    };
  }

  async createTask(task: Omit<TaskRecord, "version">): Promise<void> {
    this.db
      .insert(schema.tasks)
      .values({
        id: task.id,
        snapshotId: task.snapshotId,
        workspaceId: task.workspaceId ?? null,
        triggerSource: task.triggerSource,
        triggerPayloadJson: task.triggerPayload ? JSON.stringify(task.triggerPayload) : null,
        prompt: task.prompt,
        status: task.status,
        scopeStackJson: JSON.stringify(task.scopeStack),
        errorMessage: task.errorMessage ?? null,
        budgetJson: task.budget ? JSON.stringify(task.budget) : null,
        factorySourceJson: task.factorySource ? JSON.stringify(task.factorySource) : null,
        createdAt: task.createdAt,
        updatedAt: task.updatedAt,
      })
      .run();
  }

  async getTask(id: string): Promise<TaskRecord | null> {
    const row = this.db.select().from(schema.tasks).where(eq(schema.tasks.id, id)).get();
    return row ? mapTaskRow(row) : null;
  }

  async listTasks(limit = 50): Promise<TaskRecord[]> {
    const rows = this.db
      .select()
      .from(schema.tasks)
      .orderBy(desc(schema.tasks.createdAt))
      .limit(limit)
      .all();
    return rows.map(mapTaskRow);
  }

  async updateTask(
    id: string,
    patch: Partial<Pick<TaskRecord, "status" | "scopeStack" | "errorMessage" | "updatedAt">>,
  ): Promise<void> {
    this.db.update(schema.tasks).set(toTaskValues(patch)).where(eq(schema.tasks.id, id)).run();
  }

  async claimNextRunnableTask(leaseOwner: string, leaseTtlMs: number): Promise<TaskRecord | null> {
    const nowIso = new Date().toISOString();
    const expiresIso = new Date(Date.now() + leaseTtlMs).toISOString();
    const idleSinceIso = new Date(Date.now() - leaseTtlMs).toISOString();

    const claimTx = this.sqlite.transaction((): TaskRecord | null => {
      const candidate = this.sqlite
        .query<{ id: string }, [string, string, string, string]>(
          `SELECT id FROM tasks
           WHERE (
               status IN ('queued', 'running')
               OR (status = 'waiting_on_gate' AND NOT EXISTS (
                 SELECT 1 FROM gates
                 WHERE gates.task_id = tasks.id AND (gates.status = 'open' OR gates.answered_at > ?)
               ))
             )
             AND (
               lease_expires_at <= ?
               OR (lease_expires_at IS NULL AND updated_at <= ? AND NOT EXISTS (
                 SELECT 1 FROM runs WHERE runs.task_id = tasks.id AND runs.lease_expires_at > ?
               ))
             )
           ORDER BY updated_at ASC
           LIMIT 1`,
        )
        .get(idleSinceIso, nowIso, idleSinceIso, nowIso);

      if (!candidate) return null;

      this.sqlite
        .query(
          `UPDATE tasks
           SET status = 'running', lease_owner = ?, lease_expires_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(leaseOwner, expiresIso, nowIso, candidate.id);

      const row = this.db.select().from(schema.tasks).where(eq(schema.tasks.id, candidate.id)).get();
      return row ? mapTaskRow(row) : null;
    });

    return claimTx.immediate();
  }

  async leaseTask(id: string, leaseOwner: string, leaseTtlMs: number): Promise<boolean> {
    const now = Date.now();
    const res = this.sqlite
      .query(
        `UPDATE tasks
         SET lease_owner = ?, lease_expires_at = ?, status = 'running', updated_at = ?
         WHERE id = ? AND status IN ('queued', 'running')
           AND (lease_expires_at IS NULL OR lease_expires_at <= ?)`,
      )
      .run(
        leaseOwner,
        new Date(now + leaseTtlMs).toISOString(),
        new Date(now).toISOString(),
        id,
        new Date(now).toISOString(),
      );
    return res.changes > 0;
  }

  async renewTaskLease(id: string, leaseOwner: string, leaseTtlMs: number): Promise<boolean> {
    const res = this.sqlite
      .query("UPDATE tasks SET lease_expires_at = ? WHERE id = ? AND lease_owner = ? AND status = 'running'")
      .run(new Date(Date.now() + leaseTtlMs).toISOString(), id, leaseOwner);
    return res.changes > 0;
  }

  async commitTaskStep({ taskId, leaseOwner, version, task, run, gate }: TaskStep): Promise<boolean> {
    return this.sqlite.transaction((): boolean => {
      const moved = this.db
        .update(schema.tasks)
        .set({ version: version + 1 })
        .where(
          and(
            eq(schema.tasks.id, taskId),
            eq(schema.tasks.version, version),
            eq(schema.tasks.leaseOwner, leaseOwner),
          ),
        )
        .returning({ id: schema.tasks.id })
        .get();
      if (!moved) return false;
      if (run) {
        this.insertRun(run.record);
        this.insertRunMessage(run.message);
      }
      if (gate) {
        this.patchRun(gate.runId, { status: "paused_on_gate" });
        this.insertGate(gate);
      }
      const isAnswered = task.status === "waiting_on_gate" && this.sqlite.query(ANSWERED_RUNS).get(taskId);
      this.db
        .update(schema.tasks)
        .set(toTaskValues(isAnswered ? { ...task, status: undefined } : task))
        .where(eq(schema.tasks.id, taskId))
        .run();
      return true;
    }).immediate();
  }

  async stopTask(id: string, stoppedAt: string): Promise<RunRecord[] | null> {
    const ids = this.sqlite.transaction((): string[] | null => {
      const task = this.sqlite
        .query("SELECT id FROM tasks WHERE id = ? AND status IN ('queued', 'running', 'waiting_on_gate')")
        .get(id);
      if (!task) return null;
      const latestRun = this.db
        .select()
        .from(schema.runs)
        .where(eq(schema.runs.taskId, id))
        .orderBy(desc(schema.runs.startedAt))
        .limit(1)
        .get();
      const outcome = latestRun && mapRunRow(latestRun).gitOutcome;
      if (outcome?.pushStarted && !outcome.pushed) return null;

      this.sqlite
        .query(
          `UPDATE tasks
           SET status = 'cancelled', version = version + 1, lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
           WHERE id = ?`,
        )
        .run(stoppedAt, id);
      this.sqlite.query("UPDATE gates SET status = 'expired' WHERE task_id = ? AND status = 'open'").run(id);
      // Its agent had finished, and only the approval was missing.
      this.sqlite
        .query(
          `UPDATE runs SET status = 'succeeded', finished_at = ?, updated_at = ?
           WHERE task_id = ? AND status = 'paused_on_gate'`,
        )
        .run(stoppedAt, stoppedAt, id);
      const stopped = this.sqlite
        .query<{ id: string }, string[]>(
          `${RUN_TREE}
           UPDATE runs
           SET status = CASE status WHEN 'queued' THEN 'cancelled' ELSE 'cancelling' END,
               finished_at = CASE status WHEN 'queued' THEN ? ELSE finished_at END,
               cancel_requested_at = ?, updated_at = ?
           WHERE id IN (SELECT id FROM tree) AND status IN ('queued', 'running')
           RETURNING id`,
        )
        .all(id, stoppedAt, stoppedAt, stoppedAt);
      for (const run of stopped) {
        this.sqlite
          .query(
            `UPDATE run_messages SET status = 'cancelled', finished_at = ?
             WHERE run_id = ? AND status = 'queued'
               AND (SELECT status FROM runs WHERE id = run_id) = 'cancelled'`,
          )
          .run(stoppedAt, run.id);
      }
      return stopped.map((run) => run.id);
    }).immediate();
    if (!ids) return null;
    return Promise.all(ids.map(async (runId) => (await this.getRun(runId))!));
  }

  async retryTask({ taskId, version, scopeStack, budget, retriedAt, reopen = [], waits, push }: TaskRetry): Promise<boolean> {
    return this.sqlite.transaction((): boolean => {
      const moved = this.sqlite
        .query(
          `UPDATE tasks
           SET status = ?, scope_stack_json = ?, budget_json = ?, retried_at = ?, error_message = NULL,
               version = version + 1, lease_owner = NULL, lease_expires_at = ?, updated_at = ?
           WHERE id = ? AND version = ? AND status IN ('failed', 'cancelled', 'waiting_on_gate') AND NOT EXISTS (
             SELECT 1 FROM runs
             WHERE runs.task_id = tasks.id AND runs.status IN ('queued', 'running', 'cancelling')
           )`,
        )
        .run(
          waits ? "waiting_on_gate" : "running",
          JSON.stringify(scopeStack),
          budget ? JSON.stringify(budget) : null,
          retriedAt,
          waits ? null : retriedAt,
          retriedAt,
          taskId,
          version,
        );
      if (moved.changes === 0) return false;
      for (const { gateId, runId } of reopen) {
        this.db.update(schema.gates).set({ status: "open" }).where(eq(schema.gates.id, gateId)).run();
        this.patchRun(runId, { status: "paused_on_gate" });
      }
      if (push) {
        this.patchRun(push.runId, { gitOutcome: push.gitOutcome });
        if (push.requeue) this.resetRun(push.runId);
      }
      return true;
    }).immediate();
  }

  async createRun(run: RunRecord): Promise<void> {
    this.insertRun(run);
  }

  private insertRun(run: RunRecord): void {
    const now = new Date().toISOString();
    this.db
      .insert(schema.runs)
      .values({
        id: run.id,
        taskId: run.taskId ?? null,
        workspaceId: run.workspaceId ?? null,
        parentRunId: run.parentRunId ?? null,
        scopePathJson: JSON.stringify(run.scopePath ?? []),
        stageName: run.stageName ?? null,
        title: run.title ?? null,
        triggerSource: run.triggerSource ?? (run.taskId ? "blueprint" : "api"),
        externalRef: run.externalRef ?? null,
        factoryName: run.factoryName ?? null,
        factorySnapshotId: run.factorySnapshotId ?? null,
        factorySourceJson: run.factorySource ? JSON.stringify(run.factorySource) : null,
        workerName: run.workerName,
        harnessType: run.harnessType,
        model: run.model ?? null,
        reportedModel: run.reportedModel ?? null,
        reasoningLevel: run.reasoningLevel ?? null,
        runnerName: run.runnerName ?? null,
        harnessSessionId: run.harnessSessionId ?? null,
        sandboxTarget: run.sandboxTarget ?? null,
        repoSpecJson: run.repoSpec ? JSON.stringify(run.repoSpec) : null,
        workspaceSnapshotKey: run.workspaceSnapshotKey ?? null,
        gitOutcomeJson: run.gitOutcome ? JSON.stringify(run.gitOutcome) : null,
        status: run.status,
        inputsJson: run.inputs ? JSON.stringify(run.inputs) : null,
        outputsJson: run.outputs ? JSON.stringify(run.outputs) : null,
        usageJson: run.usage ? JSON.stringify(run.usage) : null,
        leaseOwner: run.leaseOwner ?? null,
        leaseExpiresAt: run.leaseExpiresAt ?? null,
        cancelRequestedAt: run.cancelRequestedAt ?? null,
        errorCode: run.errorCode ?? null,
        errorMessage: run.errorMessage ?? null,
        createdAt: run.createdAt ?? run.startedAt ?? now,
        startedAt: run.startedAt ?? now,
        finishedAt: run.finishedAt ?? null,
        updatedAt: run.updatedAt ?? run.startedAt ?? now,
      })
      .run();
  }

  async getRun(id: string): Promise<RunRecord | null> {
    const row = this.db.select().from(schema.runs).where(eq(schema.runs.id, id)).get();
    return row ? mapRunRow(row) : null;
  }

  async listRuns(filter: RunListFilter = {}): Promise<RunRecord[]> {
    const conditions = [];
    if (filter.status) {
      if (Array.isArray(filter.status)) {
        if (filter.status.length > 0) conditions.push(inArray(schema.runs.status, filter.status));
      } else {
        conditions.push(eq(schema.runs.status, filter.status));
      }
    }
    if (filter.harnessType) conditions.push(eq(schema.runs.harnessType, filter.harnessType));
    if (filter.standaloneOnly) conditions.push(isNull(schema.runs.taskId));
    if (filter.workspaceId) conditions.push(eq(schema.runs.workspaceId, filter.workspaceId));
    if (filter.parentRunId) conditions.push(eq(schema.runs.parentRunId, filter.parentRunId));
    if (filter.externalRef) conditions.push(eq(schema.runs.externalRef, filter.externalRef));

    const query = this.db.select().from(schema.runs);
    const filtered = conditions.length > 0 ? query.where(and(...conditions)) : query;
    const rows = filtered
      .orderBy(desc(schema.runs.updatedAt), desc(schema.runs.startedAt))
      .limit(filter.limit ?? 50)
      .all();
    return rows.map(mapRunRow);
  }

  async updateRun(id: string, patch: Partial<RunRecord>): Promise<void> {
    this.patchRun(id, patch);
  }

  private patchRun(id: string, patch: Partial<RunRecord>): void {
    const values: Partial<typeof schema.runs.$inferInsert> = {
      updatedAt: patch.updatedAt ?? new Date().toISOString(),
    };
    if (patch.title !== undefined) values.title = patch.title;
    if (patch.workspaceId !== undefined) values.workspaceId = patch.workspaceId;
    if (patch.factorySnapshotId !== undefined) values.factorySnapshotId = patch.factorySnapshotId;
    if (patch.model !== undefined) values.model = patch.model;
    if (patch.reportedModel !== undefined) values.reportedModel = patch.reportedModel;
    if (patch.reasoningLevel !== undefined) values.reasoningLevel = patch.reasoningLevel;
    if (patch.runnerName !== undefined) values.runnerName = patch.runnerName;
    if (patch.harnessSessionId !== undefined) values.harnessSessionId = patch.harnessSessionId;
    if (patch.sandboxTarget !== undefined) values.sandboxTarget = patch.sandboxTarget;
    if (patch.repoSpec !== undefined) values.repoSpecJson = JSON.stringify(patch.repoSpec);
    if (patch.workspaceSnapshotKey !== undefined) values.workspaceSnapshotKey = patch.workspaceSnapshotKey;
    if (patch.gitOutcome !== undefined) values.gitOutcomeJson = JSON.stringify(patch.gitOutcome);
    if (patch.status !== undefined) values.status = patch.status;
    if (patch.inputs !== undefined) values.inputsJson = JSON.stringify(patch.inputs);
    if (patch.outputs !== undefined) values.outputsJson = JSON.stringify(patch.outputs);
    if (patch.usage !== undefined) values.usageJson = JSON.stringify(patch.usage);
    if (patch.leaseOwner !== undefined) values.leaseOwner = patch.leaseOwner;
    if (patch.leaseExpiresAt !== undefined) values.leaseExpiresAt = patch.leaseExpiresAt;
    if (patch.cancelRequestedAt !== undefined) values.cancelRequestedAt = patch.cancelRequestedAt;
    if (patch.errorCode !== undefined) values.errorCode = patch.errorCode;
    if (patch.errorMessage !== undefined) values.errorMessage = patch.errorMessage;
    if (patch.startedAt !== undefined) values.startedAt = patch.startedAt;
    if (patch.finishedAt !== undefined) values.finishedAt = patch.finishedAt;

    if (
      patch.status &&
      patch.status !== "running" &&
      patch.status !== "cancelling"
    ) {
      values.leaseOwner = null;
      values.leaseExpiresAt = null;
    }

    this.db.update(schema.runs).set(values).where(eq(schema.runs.id, id)).run();
  }

  async listRunTree(taskId: string): Promise<RunRecord[]> {
    const ids = this.sqlite
      .query<{ id: string }, [string]>(`${RUN_TREE} SELECT id FROM tree`)
      .all(taskId)
      .map((row) => row.id);
    return this.db.select().from(schema.runs).where(inArray(schema.runs.id, ids)).all().map(mapRunRow);
  }

  async listRunsForTask(taskId: string): Promise<RunRecord[]> {
    const rows = this.db
      .select()
      .from(schema.runs)
      .where(eq(schema.runs.taskId, taskId))
      .orderBy(asc(schema.runs.startedAt))
      .all();
    return rows.map(mapRunRow);
  }

  async claimNextRunnableRun(
    leaseOwner: string,
    leaseTtlMs: number,
    { parentRunIds, exceptRepos = [] }: { parentRunIds?: string[]; exceptRepos?: string[] } = {},
  ): Promise<RunRecord | null> {
    const nowIso = new Date().toISOString();
    const expiresIso = new Date(Date.now() + leaseTtlMs).toISOString();
    const halfLeaseIso = new Date(Date.now() + leaseTtlMs / 2).toISOString();

    const claimTx = this.sqlite.transaction((): RunRecord | null => {
      const queued = this.sqlite
        .query<{ id: string; source: string | null }, string[]>(
          `SELECT id, factory_source_json AS source FROM runs
           WHERE ${RUN_IS_FREE}
             AND status = 'queued'
             AND cancel_requested_at IS NULL
             AND (lease_expires_at IS NULL OR lease_expires_at <= ?)
             AND NOT ${PARENT_MAY_BE_CUT_OFF}
             ${parentRunIds ? `AND parent_run_id IN (${parentRunIds.map(() => "?").join(", ")})` : ""}
           ORDER BY updated_at ASC
           ${exceptRepos.length > 0 ? "" : "LIMIT 1"}`,
        )
        .all(nowIso, halfLeaseIso, ...(parentRunIds ?? []));
      // Not in the query, because SQLite only lowers the case of plain letters.
      const candidate = queued.find(
        ({ source }) => !source || !exceptRepos.includes(getRepoKey(JSON.parse(source))),
      );
      if (!candidate) return null;

      this.sqlite
        .query(
          `UPDATE runs
           SET status = 'running', lease_owner = ?, lease_expires_at = ?, started_at = COALESCE(started_at, ?), updated_at = ?
           WHERE id = ?`,
        )
        .run(leaseOwner, expiresIso, nowIso, nowIso, candidate.id);

      const row = this.db.select().from(schema.runs).where(eq(schema.runs.id, candidate.id)).get();
      return row ? mapRunRow(row) : null;
    });

    return claimTx.immediate();
  }

  async claimRun(id: string, leaseOwner: string, leaseTtlMs: number): Promise<boolean> {
    const now = Date.now();
    const res = this.sqlite
      .query(
        `UPDATE runs
         SET status = 'running', lease_owner = ?, lease_expires_at = ?, updated_at = ?
         WHERE id = ? AND status = 'queued' AND cancel_requested_at IS NULL`,
      )
      .run(leaseOwner, new Date(now + leaseTtlMs).toISOString(), new Date(now).toISOString(), id);
    return res.changes > 0;
  }

  async requeueRun(id: string): Promise<void> {
    this.resetRun(id);
  }

  private resetRun(id: string): void {
    this.db
      .update(schema.runs)
      .set({
        status: "queued",
        leaseOwner: null,
        leaseExpiresAt: null,
        cancelRequestedAt: null,
        errorCode: null,
        errorMessage: null,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(schema.runs.id, id))
      .run();
  }

  async claimCutOffRun(leaseOwner: string, leaseTtlMs: number, runId?: string): Promise<RunRecord | null> {
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const halfLeaseIso = new Date(now + leaseTtlMs / 2).toISOString();
    const idleSinceIso = new Date(now - leaseTtlMs).toISOString();
    // One statement, so no other server can claim the run in between.
    const claimed = this.sqlite
      .query<{ id: string }, string[]>(
        `UPDATE runs
         SET lease_owner = ?, lease_expires_at = ?, finished_at = ?, updated_at = ?
         WHERE id = (
           SELECT id FROM runs
           WHERE ${RUN_IS_FREE}
             AND status IN ('running', 'cancelling')
             AND (lease_expires_at <= ? OR (
               lease_expires_at IS NULL AND updated_at <= ? ${runId ? "" : "AND status = 'cancelling'"}
             ))
             AND (status = 'cancelling' OR NOT ${PARENT_MAY_BE_CUT_OFF})
             ${runId ? "AND id = ?" : ""}
           ORDER BY updated_at ASC
           LIMIT 1
         )
         RETURNING id`,
      )
      .get(
        leaseOwner,
        halfLeaseIso,
        nowIso,
        nowIso,
        nowIso,
        idleSinceIso,
        halfLeaseIso,
        ...(runId ? [runId] : []),
      );
    return claimed ? this.getRun(claimed.id) : null;
  }

  async restartRun(id: string, leaseOwner: string, restartedMessageId?: string): Promise<boolean> {
    const res = this.sqlite
      .query(
        `UPDATE runs
         SET status = 'queued', lease_owner = NULL, lease_expires_at = NULL,
             restarted_message_id = COALESCE(?, restarted_message_id), updated_at = ?
         WHERE id = ? AND lease_owner = ? AND status = 'running' AND cancel_requested_at IS NULL`,
      )
      .run(restartedMessageId ?? null, new Date().toISOString(), id, leaseOwner);
    return res.changes > 0;
  }

  async renewRunLease(runId: string, leaseOwner: string, leaseTtlMs: number): Promise<boolean> {
    const nowIso = new Date().toISOString();
    const expiresIso = new Date(Date.now() + leaseTtlMs).toISOString();
    const res = this.sqlite
      .query(
        `UPDATE runs
         SET lease_expires_at = ?, updated_at = ?
         WHERE id = ? AND lease_owner = ? AND status IN ('running', 'cancelling')`,
      )
      .run(expiresIso, nowIso, runId, leaseOwner);
    return res.changes > 0;
  }

  async requestRunCancel(runId: string, requestedAt: string): Promise<RunRecord | null> {
    const tx = this.sqlite.transaction((): RunRecord | null => {
      const row = this.db.select().from(schema.runs).where(eq(schema.runs.id, runId)).get();
      if (!row) return null;

      if (row.status === "queued") {
        this.sqlite
          .query(
            `UPDATE runs
             SET status = 'cancelled', cancel_requested_at = ?, finished_at = ?, lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
             WHERE id = ?`,
          )
          .run(requestedAt, requestedAt, requestedAt, runId);
      } else if (row.status === "running") {
        this.sqlite
          .query(
            `UPDATE runs
             SET status = 'cancelling', cancel_requested_at = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(requestedAt, requestedAt, runId);
      }

      const updated = this.db.select().from(schema.runs).where(eq(schema.runs.id, runId)).get();
      return updated ? mapRunRow(updated) : null;
    });

    return tx.immediate();
  }

  async appendRunMessage(msg: Omit<RunMessageRecord, "id" | "seq">): Promise<RunMessageRecord> {
    const row = this.db
      .select({ maxSeq: max(schema.runMessages.seq) })
      .from(schema.runMessages)
      .where(eq(schema.runMessages.runId, msg.runId))
      .get();
    const seq = (row?.maxSeq ?? 0) + 1;
    const message = { id: `msg-${randomUUID().slice(0, 8)}`, seq, ...msg };
    this.insertRunMessage(message);
    return message;
  }

  private insertRunMessage(msg: RunMessageRecord): void {
    this.db
      .insert(schema.runMessages)
      .values({
        id: msg.id,
        runId: msg.runId,
        seq: msg.seq,
        role: msg.role,
        author: msg.author ?? null,
        content: msg.content,
        status: msg.status,
        snapshotKey: msg.snapshotKey ?? null,
        createdAt: msg.createdAt,
        startedAt: msg.startedAt ?? null,
        finishedAt: msg.finishedAt ?? null,
      })
      .run();
  }

  async listRunMessages(runId: string): Promise<RunMessageRecord[]> {
    const rows = this.db
      .select()
      .from(schema.runMessages)
      .where(eq(schema.runMessages.runId, runId))
      .orderBy(asc(schema.runMessages.seq))
      .all();
    return rows.map(mapRunMessageRow);
  }

  async updateRunMessage(id: string, patch: Partial<RunMessageRecord>): Promise<void> {
    const values: Partial<typeof schema.runMessages.$inferInsert> = {};
    if (patch.status !== undefined) values.status = patch.status;
    if (patch.snapshotKey !== undefined) values.snapshotKey = patch.snapshotKey;
    if (patch.startedAt !== undefined) values.startedAt = patch.startedAt;
    if (patch.finishedAt !== undefined) values.finishedAt = patch.finishedAt;
    if (Object.keys(values).length === 0) return;

    this.db.update(schema.runMessages).set(values).where(eq(schema.runMessages.id, id)).run();
  }

  async createGate(gate: GateRecord): Promise<void> {
    this.insertGate(gate);
  }

  private insertGate(gate: GateRecord): void {
    this.db
      .insert(schema.gates)
      .values({
        id: gate.id,
        taskId: gate.taskId,
        runId: gate.runId,
        stageName: gate.stageName,
        gateName: gate.gateName,
        prompt: gate.prompt,
        expectedOutputs: gate.expectedOutputs,
        status: gate.status,
        responseAnswer: gate.responseAnswer ?? null,
        responseNote: gate.responseNote ?? null,
        answeredBy: gate.answeredBy ?? null,
        checkpointKey: gate.checkpointKey ?? null,
        createdAt: gate.createdAt,
        answeredAt: gate.answeredAt ?? null,
      })
      .run();
  }

  async getGate(id: string): Promise<GateRecord | null> {
    const row = this.db.select().from(schema.gates).where(eq(schema.gates.id, id)).get();
    return row ? mapGateRow(row) : null;
  }

  async listOpenGates(): Promise<GateRecord[]> {
    const rows = this.db
      .select()
      .from(schema.gates)
      .where(eq(schema.gates.status, "open"))
      .orderBy(asc(schema.gates.createdAt))
      .all();
    return rows.map(mapGateRow);
  }

  async listGatesForTask(taskId: string): Promise<GateRecord[]> {
    const rows = this.db
      .select()
      .from(schema.gates)
      .where(eq(schema.gates.taskId, taskId))
      .orderBy(asc(schema.gates.createdAt))
      .all();
    return rows.map(mapGateRow);
  }

  async answerGate(
    id: string,
    answer: {
      responseAnswer: string;
      responseNote?: string;
      answeredBy?: string;
      answeredAt: string;
    },
  ): Promise<boolean> {
    return this.sqlite.transaction((): boolean => {
      const gate = this.db
        .update(schema.gates)
        .set({
          status: "answered",
          responseAnswer: answer.responseAnswer,
          responseNote: answer.responseNote ?? null,
          answeredBy: answer.answeredBy ?? null,
          answeredAt: answer.answeredAt,
        })
        .where(and(eq(schema.gates.id, id), eq(schema.gates.status, "open")))
        .returning({ taskId: schema.gates.taskId })
        .get();
      if (!gate) return false;
      this.db
        .update(schema.tasks)
        .set({ status: "running", updatedAt: answer.answeredAt })
        .where(and(eq(schema.tasks.id, gate.taskId), eq(schema.tasks.status, "waiting_on_gate")))
        .run();
      return true;
    }).immediate();
  }

  async appendEvent(input: Omit<EventRecord, "id" | "seq">): Promise<EventRecord> {
    const scopeCond = input.taskId
      ? eq(schema.events.taskId, input.taskId)
      : input.runId
        ? eq(schema.events.runId, input.runId)
        : undefined;

    const seqRow = scopeCond
      ? this.db
          .select({ maxSeq: max(schema.events.seq) })
          .from(schema.events)
          .where(scopeCond)
          .get()
      : undefined;
    const seq = (seqRow?.maxSeq ?? 0) + 1;
    const id = randomUUID();

    this.db
      .insert(schema.events)
      .values({
        id,
        taskId: input.taskId ?? null,
        runId: input.runId ?? null,
        stageName: input.stageName ?? null,
        seq,
        kind: input.event.kind,
        payloadJson: JSON.stringify(input.event),
        ts: input.ts,
      })
      .run();

    return {
      id,
      seq,
      ...input,
    };
  }

  async listEvents(filter: {
    taskId?: string;
    runId?: string;
    stageName?: string;
    afterSeq?: number;
  }): Promise<EventRecord[]> {
    const conditions = [];
    if (filter.taskId) conditions.push(eq(schema.events.taskId, filter.taskId));
    if (filter.runId) conditions.push(eq(schema.events.runId, filter.runId));
    if (filter.stageName) conditions.push(eq(schema.events.stageName, filter.stageName));
    if (filter.afterSeq !== undefined) conditions.push(gt(schema.events.seq, filter.afterSeq));

    const query = this.db.select().from(schema.events);
    const filtered = conditions.length > 0 ? query.where(and(...conditions)) : query;
    const rows = filtered.orderBy(asc(schema.events.seq)).all();

    return rows.map((row) => ({
      id: row.id,
      ...(row.taskId ? { taskId: row.taskId } : {}),
      ...(row.runId ? { runId: row.runId } : {}),
      ...(row.stageName ? { stageName: row.stageName } : {}),
      seq: row.seq,
      event: JSON.parse(row.payloadJson) as NormalizedEvent,
      ts: row.ts,
    }));
  }

  async saveScore(score: ScoreRecord): Promise<void> {
    this.db.transaction((tx) => {
      tx.insert(schema.scores)
        .values({
          id: score.id,
          taskId: score.taskId ?? null,
          runId: score.runId ?? null,
          stageName: score.stageName ?? null,
          scorerName: score.scorerName,
          label: score.label,
          score: score.score,
          passed: score.passed ? 1 : 0,
          rationale: score.rationale,
          modelUsed: score.modelUsed ?? null,
          createdAt: score.createdAt,
        })
        .run();
      const { targetId, scorerName } = schema.missingScores;
      tx.delete(schema.missingScores)
        .where(and(eq(targetId, score.runId ?? score.taskId ?? ""), eq(scorerName, score.scorerName)))
        .run();
    });
  }

  async saveMissingScore(missing: MissingScoreRecord): Promise<void> {
    const row = {
      targetId: missing.runId ?? missing.taskId ?? "",
      scorerName: missing.scorerName,
      taskId: missing.taskId ?? null,
      runId: missing.runId ?? null,
      stageName: missing.stageName ?? null,
      model: missing.model ?? null,
      reason: missing.reason,
      createdAt: missing.createdAt,
    };
    const { targetId, scorerName } = schema.missingScores;
    await this.db
      .insert(schema.missingScores)
      .values(row)
      .onConflictDoUpdate({ target: [targetId, scorerName], set: row });
  }

  async listMissingScores(filter: { taskId: string } | { runId: string }): Promise<MissingScoreRecord[]> {
    const { taskId, runId, createdAt } = schema.missingScores;
    const rows = await this.db
      .select()
      .from(schema.missingScores)
      .where("taskId" in filter ? eq(taskId, filter.taskId) : eq(runId, filter.runId))
      .orderBy(asc(createdAt));
    return rows.map((row) => ({
      ...(row.taskId ? { taskId: row.taskId } : {}),
      ...(row.runId ? { runId: row.runId } : {}),
      ...(row.stageName ? { stageName: row.stageName } : {}),
      scorerName: row.scorerName,
      ...(row.model ? { model: row.model } : {}),
      reason: row.reason,
      createdAt: row.createdAt,
    }));
  }

  async listScoresForTask(taskId: string): Promise<ScoreRecord[]> {
    const rows = this.db
      .select()
      .from(schema.scores)
      .where(eq(schema.scores.taskId, taskId))
      .orderBy(asc(schema.scores.createdAt))
      .all();

    return rows.map((row) => ({
      id: row.id,
      ...(row.taskId ? { taskId: row.taskId } : {}),
      ...(row.runId ? { runId: row.runId } : {}),
      ...(row.stageName ? { stageName: row.stageName } : {}),
      scorerName: row.scorerName,
      label: row.label,
      score: row.score,
      passed: row.passed === 1,
      rationale: row.rationale,
      ...(row.modelUsed ? { modelUsed: row.modelUsed } : {}),
      createdAt: row.createdAt,
    }));
  }

  async listScoresForRun(runId: string): Promise<ScoreRecord[]> {
    const rows = this.db
      .select()
      .from(schema.scores)
      .where(eq(schema.scores.runId, runId))
      .orderBy(asc(schema.scores.createdAt))
      .all();

    return rows.map((row) => ({
      id: row.id,
      ...(row.taskId ? { taskId: row.taskId } : {}),
      ...(row.runId ? { runId: row.runId } : {}),
      ...(row.stageName ? { stageName: row.stageName } : {}),
      scorerName: row.scorerName,
      label: row.label,
      score: row.score,
      passed: row.passed === 1,
      rationale: row.rationale,
      ...(row.modelUsed ? { modelUsed: row.modelUsed } : {}),
      createdAt: row.createdAt,
    }));
  }

  async postMailboxMessage(msg: Omit<RunMailboxMessage, "id">): Promise<RunMailboxMessage> {
    const id = `mbx-${randomUUID().slice(0, 8)}`;
    this.db
      .insert(schema.runMailbox)
      .values({
        id,
        fromRunId: msg.fromRunId,
        toRunId: msg.toRunId,
        kind: msg.kind,
        body: msg.body,
        readAt: msg.readAt ?? null,
        createdAt: msg.createdAt,
      })
      .run();
    return { id, ...msg };
  }

  async listMailboxMessages(runId: string): Promise<RunMailboxMessage[]> {
    const rows = this.db
      .select()
      .from(schema.runMailbox)
      .where(or(eq(schema.runMailbox.toRunId, runId), eq(schema.runMailbox.fromRunId, runId)))
      .orderBy(asc(schema.runMailbox.createdAt))
      .all();

    return rows.map((row) => ({
      id: row.id,
      fromRunId: row.fromRunId,
      toRunId: row.toRunId,
      kind: row.kind as RunMailboxKind,
      body: row.body,
      ...(row.readAt ? { readAt: row.readAt } : {}),
      createdAt: row.createdAt,
    }));
  }

  async markMailboxRead(id: string, readAt: string): Promise<void> {
    this.db
      .update(schema.runMailbox)
      .set({ readAt })
      .where(eq(schema.runMailbox.id, id))
      .run();
  }

  async createBenchmarkRun(run: BenchmarkRunRecord): Promise<void> {
    this.db
      .insert(schema.benchmarkRuns)
      .values({
        id: run.id,
        suiteSlug: run.suiteSlug,
        suiteName: run.suiteName,
        factoryName: run.factoryName,
        status: run.status,
        createdAt: run.createdAt,
        finishedAt: run.finishedAt ?? null,
      })
      .run();
  }

  async updateBenchmarkRun(id: string, patch: Partial<BenchmarkRunRecord>): Promise<void> {
    const values: Partial<typeof schema.benchmarkRuns.$inferInsert> = {};
    if (patch.status !== undefined) values.status = patch.status;
    if (patch.finishedAt !== undefined) values.finishedAt = patch.finishedAt;
    if (Object.keys(values).length === 0) return;
    this.db
      .update(schema.benchmarkRuns)
      .set(values)
      .where(eq(schema.benchmarkRuns.id, id))
      .run();
  }

  async getBenchmarkRun(id: string): Promise<BenchmarkRunRecord | null> {
    const row = this.db
      .select()
      .from(schema.benchmarkRuns)
      .where(eq(schema.benchmarkRuns.id, id))
      .get();
    if (!row) return null;
    return {
      id: row.id,
      suiteSlug: row.suiteSlug,
      suiteName: row.suiteName,
      factoryName: row.factoryName,
      status: row.status as BenchmarkRunStatus,
      createdAt: row.createdAt,
      ...(row.finishedAt ? { finishedAt: row.finishedAt } : {}),
    };
  }

  async listBenchmarkRuns(limit = 50): Promise<BenchmarkRunRecord[]> {
    const rows = this.db
      .select()
      .from(schema.benchmarkRuns)
      .orderBy(desc(schema.benchmarkRuns.createdAt))
      .limit(limit)
      .all();
    return rows.map((row) => ({
      id: row.id,
      suiteSlug: row.suiteSlug,
      suiteName: row.suiteName,
      factoryName: row.factoryName,
      status: row.status as BenchmarkRunStatus,
      createdAt: row.createdAt,
      ...(row.finishedAt ? { finishedAt: row.finishedAt } : {}),
    }));
  }

  async saveBenchmarkTrial(trial: BenchmarkTrialRecord): Promise<void> {
    this.db
      .insert(schema.benchmarkTrials)
      .values({
        id: trial.id,
        benchmarkRunId: trial.benchmarkRunId,
        suiteSlug: trial.suiteSlug,
        configName: trial.configName,
        taskSlug: trial.taskSlug,
        runId: trial.runId ?? null,
        status: trial.status,
        score: trial.score ?? 0,
        passed: trial.passed ? 1 : 0,
        isScored: trial.score === null ? 0 : 1,
        rationale: trial.rationale,
        durationMs: trial.durationMs,
        usageJson: trial.usage ? JSON.stringify(trial.usage) : null,
        createdAt: trial.createdAt,
      })
      .run();
  }

  async listBenchmarkTrials(benchmarkRunId: string): Promise<BenchmarkTrialRecord[]> {
    const rows = this.db
      .select()
      .from(schema.benchmarkTrials)
      .where(eq(schema.benchmarkTrials.benchmarkRunId, benchmarkRunId))
      .orderBy(asc(schema.benchmarkTrials.createdAt))
      .all();

    return rows.map((row) => ({
      id: row.id,
      benchmarkRunId: row.benchmarkRunId,
      suiteSlug: row.suiteSlug,
      configName: row.configName,
      taskSlug: row.taskSlug,
      ...(row.runId ? { runId: row.runId } : {}),
      status: row.status as "succeeded" | "failed",
      score: row.isScored ? row.score : null,
      passed: row.isScored ? row.passed === 1 : null,
      rationale: row.rationale,
      durationMs: row.durationMs,
      ...(row.usageJson ? { usage: JSON.parse(row.usageJson) as UsageMetrics } : {}),
      createdAt: row.createdAt,
    }));
  }

  async recordWebhookDelivery(webhookName: string, deliveryId: string): Promise<boolean> {
    const res = this.sqlite
      .query(
        `INSERT OR IGNORE INTO webhook_deliveries (webhook_name, delivery_id, received_at) VALUES (?, ?, ?)`,
      )
      .run(webhookName, deliveryId, new Date().toISOString());
    return res.changes > 0;
  }

  async getSetting(name: string): Promise<string | null> {
    const [row] = await this.db
      .select()
      .from(schema.settings)
      .where(eq(schema.settings.name, name));
    return row?.value ?? null;
  }

  async saveSettingOnce(name: string, value: string): Promise<string> {
    await this.db.insert(schema.settings).values({ name, value }).onConflictDoNothing();
    return (await this.getSetting(name))!;
  }

  async addRepoSpending(repo: string, day: string, costUsd: number): Promise<number> {
    const row = this.sqlite
      .query<{ cost_usd: number }, [string, string, number]>(
        `INSERT INTO repo_spending (repo, day, cost_usd) VALUES (?, ?, ?)
         ON CONFLICT (repo, day) DO UPDATE SET cost_usd = cost_usd + excluded.cost_usd
         RETURNING cost_usd`,
      )
      .get(repo, day, costUsd);
    return row!.cost_usd;
  }

  async addServerModelUsage(
    workId: string,
    { tokens, costUsd }: { tokens: number; costUsd: number },
  ): Promise<{ tokens: number; costUsd: number }> {
    const row = this.sqlite
      .query<{ tokens: number; cost_usd: number }, [string, number, number]>(
        `INSERT INTO server_model_usage (work_id, tokens, cost_usd) VALUES (?, ?, ?)
         ON CONFLICT (work_id) DO UPDATE SET tokens = tokens + excluded.tokens, cost_usd = cost_usd + excluded.cost_usd
         RETURNING tokens, cost_usd`,
      )
      .get(workId, tokens, costUsd);
    return { tokens: row!.tokens, costUsd: row!.cost_usd };
  }

  async listWebhookDeliveries(limit = 50): Promise<WebhookDeliveryRecord[]> {
    const rows = this.db
      .select()
      .from(schema.webhookDeliveries)
      .orderBy(desc(schema.webhookDeliveries.receivedAt))
      .limit(limit)
      .all();
    return rows.map((row) => ({
      webhookName: row.webhookName,
      deliveryId: row.deliveryId,
      receivedAt: row.receivedAt,
    }));
  }

  async createWorkspace(
    workspace: Omit<WorkspaceRecord, "version" | "wakeCountWindow"> & { wakeCountWindow?: number },
  ): Promise<WorkspaceRecord> {
    const createdAt = normalizeIso(workspace.createdAt);
    const updatedAt = normalizeIso(workspace.updatedAt);
    this.db
      .insert(schema.workspaces)
      .values({
        id: workspace.id,
        name: workspace.name,
        goal: workspace.goal ?? null,
        instructions: workspace.instructions ?? null,
        factoryChoice: workspace.factoryChoice ?? "auto",
        factoryName: workspace.factoryName ?? null,
        factorySourceJson: workspace.factorySource ? JSON.stringify(workspace.factorySource) : null,
        reposJson: JSON.stringify(workspace.repos ?? []),
        status: workspace.status ?? "active",
        version: 0,
        leaseOwner: workspace.leaseOwner ?? null,
        leaseExpiresAt: workspace.leaseExpiresAt ? normalizeIso(workspace.leaseExpiresAt) : null,
        lastWakeAt: workspace.lastWakeAt ? normalizeIso(workspace.lastWakeAt) : null,
        wakeCountWindow: workspace.wakeCountWindow ?? 0,
        wakeWindowStartedAt: workspace.wakeWindowStartedAt
          ? normalizeIso(workspace.wakeWindowStartedAt)
          : null,
        sessionSummary: workspace.sessionSummary ?? null,
        createdAt,
        updatedAt,
      })
      .run();
    const saved = this.db
      .select()
      .from(schema.workspaces)
      .where(eq(schema.workspaces.id, workspace.id))
      .get();
    return mapWorkspaceRow(saved!);
  }

  async getWorkspace(id: string): Promise<WorkspaceRecord | null> {
    const row = this.db
      .select()
      .from(schema.workspaces)
      .where(eq(schema.workspaces.id, id))
      .get();
    return row ? mapWorkspaceRow(row) : null;
  }

  async listWorkspaces(filter: WorkspaceListFilter = {}): Promise<WorkspaceRecord[]> {
    const conditions = [];
    if (filter.status) {
      if (Array.isArray(filter.status)) {
        if (filter.status.length > 0) conditions.push(inArray(schema.workspaces.status, filter.status));
      } else {
        conditions.push(eq(schema.workspaces.status, filter.status));
      }
    }
    const query = this.db.select().from(schema.workspaces);
    const filtered = conditions.length > 0 ? query.where(and(...conditions)) : query;
    const rows = filtered
      .orderBy(desc(schema.workspaces.updatedAt), desc(schema.workspaces.createdAt))
      .limit(clampLimit(filter.limit, 50, 200))
      .all();
    return rows.map(mapWorkspaceRow);
  }

  async updateWorkspace(
    id: string,
    patch: WorkspaceUpdatePatch,
    expectedVersion?: number,
  ): Promise<WorkspaceRecord | null> {
    const nowIso = normalizeIso(patch.updatedAt ?? new Date().toISOString());
    const tx = this.sqlite.transaction((): WorkspaceRecord | null => {
      const sets: string[] = ["version = version + 1", "updated_at = ?"];
      const params: Array<string | number | null> = [nowIso];

      if (patch.name !== undefined) {
        sets.push("name = ?");
        params.push(patch.name);
      }
      if (patch.goal !== undefined) {
        sets.push("goal = ?");
        params.push(patch.goal);
      }
      if (patch.instructions !== undefined) {
        sets.push("instructions = ?");
        params.push(patch.instructions);
      }
      if (patch.factoryChoice !== undefined) {
        sets.push("factory_choice = ?");
        params.push(patch.factoryChoice);
      }
      if (patch.factoryName !== undefined) {
        sets.push("factory_name = ?");
        params.push(patch.factoryName);
      }
      if (patch.factorySource !== undefined) {
        sets.push("factory_source_json = ?");
        params.push(patch.factorySource ? JSON.stringify(patch.factorySource) : null);
      }
      if (patch.repos !== undefined) {
        sets.push("repos_json = ?");
        params.push(JSON.stringify(patch.repos));
      }
      if (patch.status !== undefined) {
        sets.push("status = ?");
        params.push(patch.status);
        if (patch.status !== "active") {
          sets.push("lease_owner = NULL", "lease_expires_at = NULL");
        }
      }
      if (patch.sessionSummary !== undefined) {
        sets.push("session_summary = ?");
        params.push(patch.sessionSummary);
      }
      if (patch.lastWakeAt !== undefined) {
        sets.push("last_wake_at = ?");
        params.push(patch.lastWakeAt ? normalizeIso(patch.lastWakeAt) : null);
      }
      if (patch.wakeCountWindow !== undefined) {
        sets.push("wake_count_window = ?");
        params.push(patch.wakeCountWindow);
      }
      if (patch.wakeWindowStartedAt !== undefined) {
        sets.push("wake_window_started_at = ?");
        params.push(patch.wakeWindowStartedAt ? normalizeIso(patch.wakeWindowStartedAt) : null);
      }

      const where = expectedVersion !== undefined ? "WHERE id = ? AND version = ?" : "WHERE id = ?";
      params.push(id);
      if (expectedVersion !== undefined) params.push(expectedVersion);

      const res = this.sqlite.query(`UPDATE workspaces SET ${sets.join(", ")} ${where}`).run(...params);
      if (res.changes === 0) return null;

      const row = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, id)).get();
      return row ? mapWorkspaceRow(row) : null;
    });
    return tx.immediate();
  }

  async appendWorkspaceMessage(
    msg: Omit<WorkspaceMessageRecord, "id" | "seq"> & { id?: string },
  ): Promise<WorkspaceMessageRecord> {
    const id = msg.id ?? `wmsg-${randomUUID().slice(0, 8)}`;
    const createdAt = normalizeIso(msg.createdAt);
    const tx = this.sqlite.transaction((): WorkspaceMessageRecord => {
      const latest = this.sqlite
        .query<{ max_seq: number | null }, [string]>(
          `SELECT MAX(seq) AS max_seq FROM workspace_messages WHERE workspace_id = ?`,
        )
        .get(msg.workspaceId);
      const seq = (latest?.max_seq ?? 0) + 1;

      this.db
        .insert(schema.workspaceMessages)
        .values({
          id,
          workspaceId: msg.workspaceId,
          seq,
          role: msg.role,
          content: msg.content,
          toolCallsJson: msg.toolCalls ? JSON.stringify(msg.toolCalls) : null,
          triggerEventIdsJson: msg.triggerEventIds ? JSON.stringify(msg.triggerEventIds) : null,
          usageJson: msg.usage ? JSON.stringify(msg.usage) : null,
          createdAt,
        })
        .run();

      return {
        id,
        workspaceId: msg.workspaceId,
        seq,
        role: msg.role,
        content: msg.content,
        ...(msg.toolCalls ? { toolCalls: msg.toolCalls } : {}),
        ...(msg.triggerEventIds ? { triggerEventIds: msg.triggerEventIds } : {}),
        ...(msg.usage ? { usage: msg.usage } : {}),
        createdAt,
      };
    });
    return tx.immediate();
  }

  async listWorkspaceMessages(
    workspaceId: string,
    options: { limit?: number; afterSeq?: number } = {},
  ): Promise<WorkspaceMessageRecord[]> {
    const limit = clampLimit(options.limit, 100, 200);
    if (options.afterSeq !== undefined) {
      const rows = this.db
        .select()
        .from(schema.workspaceMessages)
        .where(
          and(
            eq(schema.workspaceMessages.workspaceId, workspaceId),
            gt(schema.workspaceMessages.seq, options.afterSeq),
          ),
        )
        .orderBy(asc(schema.workspaceMessages.seq))
        .limit(limit)
        .all();
      return rows.map(mapWorkspaceMessageRow);
    }

    const rows = this.db
      .select()
      .from(schema.workspaceMessages)
      .where(eq(schema.workspaceMessages.workspaceId, workspaceId))
      .orderBy(desc(schema.workspaceMessages.seq))
      .limit(limit)
      .all();
    rows.reverse();
    return rows.map(mapWorkspaceMessageRow);
  }

  async enqueueCoordinatorEvent(
    event: Omit<
      CoordinatorEventRecord,
      "id" | "status" | "attempts" | "availableAt" | "processedAt"
    > & {
      id?: string;
      availableAt?: string;
    },
  ): Promise<CoordinatorEventRecord | null> {
    const id = event.id ?? `cev-${randomUUID().slice(0, 8)}`;
    const createdAt = normalizeIso(event.createdAt);
    const availableAt = normalizeIso(event.availableAt ?? createdAt);
    const dedupeKey = event.dedupeKey && event.dedupeKey.length > 0 ? event.dedupeKey : null;
    const payloadJson = JSON.stringify(event.payload ?? {});

    const res = this.sqlite
      .query(
        `INSERT INTO coordinator_events
           (id, workspace_id, kind, dedupe_key, payload_json, status, attempts, available_at, error_message, created_at, processed_at)
         VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, NULL)
         ON CONFLICT (workspace_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING`,
      )
      .run(
        id,
        event.workspaceId,
        event.kind,
        dedupeKey,
        payloadJson,
        availableAt,
        event.errorMessage ?? null,
        createdAt,
      );

    if (res.changes === 0) return null;

    return {
      id,
      workspaceId: event.workspaceId,
      kind: event.kind,
      ...(dedupeKey ? { dedupeKey } : {}),
      payload: event.payload ?? {},
      status: "pending",
      attempts: 0,
      availableAt,
      ...(event.errorMessage ? { errorMessage: event.errorMessage } : {}),
      createdAt,
    };
  }

  async listCoordinatorEvents(
    workspaceId: string,
    options: { status?: CoordinatorEventStatus | CoordinatorEventStatus[]; limit?: number } = {},
  ): Promise<CoordinatorEventRecord[]> {
    const conditions = [eq(schema.coordinatorEvents.workspaceId, workspaceId)];
    if (options.status) {
      if (Array.isArray(options.status)) {
        if (options.status.length > 0) {
          conditions.push(inArray(schema.coordinatorEvents.status, options.status));
        }
      } else {
        conditions.push(eq(schema.coordinatorEvents.status, options.status));
      }
    }
    const rows = this.db
      .select()
      .from(schema.coordinatorEvents)
      .where(and(...conditions))
      .orderBy(asc(schema.coordinatorEvents.availableAt), asc(schema.coordinatorEvents.createdAt))
      .limit(clampLimit(options.limit, 50, 200))
      .all();
    return rows.map(mapCoordinatorEventRow);
  }

  async claimNextCoordinatorBatch(
    leaseOwner: string,
    leaseTtlMs: number,
    options: { nowIso?: string; maxEvents?: number } = {},
  ): Promise<CoordinatorEventBatch | null> {
    const nowMs = options.nowIso ? Date.parse(options.nowIso) : Date.now();
    const nowIso = new Date(Number.isNaN(nowMs) ? Date.now() : nowMs).toISOString();
    const expiresIso = new Date((Number.isNaN(nowMs) ? Date.now() : nowMs) + leaseTtlMs).toISOString();
    const maxEvents = clampLimit(options.maxEvents, 100, 200);

    const tx = this.sqlite.transaction((): CoordinatorEventBatch | null => {
      const candidate = this.sqlite
        .query<{ id: string }, [string, string, string]>(
          `SELECT w.id FROM workspaces w
           WHERE w.status = 'active'
             AND (w.lease_expires_at IS NULL OR w.lease_expires_at <= ?)
             AND EXISTS (
               SELECT 1 FROM coordinator_events e
               WHERE e.workspace_id = w.id
                 AND (
                   (e.status = 'pending' AND e.available_at <= ?)
                   OR (e.status = 'processing' AND w.lease_expires_at IS NOT NULL AND w.lease_expires_at <= ?)
                 )
             )
           ORDER BY w.updated_at ASC
           LIMIT 1`,
        )
        .get(nowIso, nowIso, nowIso);

      if (!candidate) return null;

      const eventIds = this.sqlite
        .query<{ id: string }, [string, string, number]>(
          `SELECT id FROM coordinator_events
           WHERE workspace_id = ?
             AND ((status = 'pending' AND available_at <= ?) OR status = 'processing')
           ORDER BY available_at ASC, created_at ASC, id ASC
           LIMIT ?`,
        )
        .all(candidate.id, nowIso, maxEvents)
        .map((r) => r.id);

      if (eventIds.length === 0) return null;

      this.sqlite
        .query(
          `UPDATE workspaces
           SET lease_owner = ?, lease_expires_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(leaseOwner, expiresIso, nowIso, candidate.id);

      const placeholders = eventIds.map(() => "?").join(", ");
      this.sqlite
        .query(
          `UPDATE coordinator_events
           SET status = 'processing', attempts = attempts + 1
           WHERE id IN (${placeholders})`,
        )
        .run(...eventIds);

      const wsRow = this.db
        .select()
        .from(schema.workspaces)
        .where(eq(schema.workspaces.id, candidate.id))
        .get();
      if (!wsRow) return null;

      const eventRows = this.db
        .select()
        .from(schema.coordinatorEvents)
        .where(inArray(schema.coordinatorEvents.id, eventIds))
        .orderBy(
          asc(schema.coordinatorEvents.availableAt),
          asc(schema.coordinatorEvents.createdAt),
          asc(schema.coordinatorEvents.id),
        )
        .all();

      return {
        workspace: mapWorkspaceRow(wsRow),
        events: eventRows.map(mapCoordinatorEventRow),
      };
    });

    return tx.immediate();
  }

  async completeCoordinatorEvents(
    eventIds: string[],
    outcome:
      | { status: "done"; processedAt?: string }
      | { status: "failed"; errorMessage: string; retryAt?: string; processedAt?: string },
  ): Promise<void> {
    if (eventIds.length === 0) return;
    const nowIso = normalizeIso(outcome.processedAt ?? new Date().toISOString());
    const placeholders = eventIds.map(() => "?").join(", ");

    if (outcome.status === "done") {
      this.sqlite
        .query(
          `UPDATE coordinator_events
           SET status = 'done', error_message = NULL, processed_at = ?
           WHERE id IN (${placeholders})`,
        )
        .run(nowIso, ...eventIds);
      return;
    }

    if (outcome.retryAt) {
      this.sqlite
        .query(
          `UPDATE coordinator_events
           SET status = 'pending', error_message = ?, available_at = ?, processed_at = NULL
           WHERE id IN (${placeholders})`,
        )
        .run(outcome.errorMessage, normalizeIso(outcome.retryAt), ...eventIds);
      return;
    }

    this.sqlite
      .query(
        `UPDATE coordinator_events
         SET status = 'failed', error_message = ?, processed_at = ?
         WHERE id IN (${placeholders})`,
      )
      .run(outcome.errorMessage, nowIso, ...eventIds);
  }

  async renewWorkspaceLease(
    workspaceId: string,
    leaseOwner: string,
    leaseTtlMs: number,
  ): Promise<boolean> {
    const now = Date.now();
    const res = this.sqlite
      .query(
        `UPDATE workspaces
         SET lease_expires_at = ?, updated_at = ?
         WHERE id = ? AND status = 'active' AND lease_owner = ?`,
      )
      .run(new Date(now + leaseTtlMs).toISOString(), new Date(now).toISOString(), workspaceId, leaseOwner);
    return res.changes > 0;
  }

  async releaseWorkspaceLease(workspaceId: string, leaseOwner: string): Promise<boolean> {
    const res = this.sqlite
      .query(
        `UPDATE workspaces
         SET lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
         WHERE id = ? AND lease_owner = ?`,
      )
      .run(new Date().toISOString(), workspaceId, leaseOwner);
    return res.changes > 0;
  }

  async attachRunToWorkspace(runId: string, workspaceId: string | null): Promise<RunRecord | null> {
    const res = this.sqlite
      .query(`UPDATE runs SET workspace_id = ?, updated_at = ? WHERE id = ?`)
      .run(workspaceId, new Date().toISOString(), runId);
    if (res.changes === 0) return null;
    const row = this.db.select().from(schema.runs).where(eq(schema.runs.id, runId)).get();
    return row ? mapRunRow(row) : null;
  }

  async attachTaskToWorkspace(taskId: string, workspaceId: string | null): Promise<TaskRecord | null> {
    const res = this.sqlite
      .query(`UPDATE tasks SET workspace_id = ?, updated_at = ? WHERE id = ?`)
      .run(workspaceId, new Date().toISOString(), taskId);
    if (res.changes === 0) return null;
    const row = this.db.select().from(schema.tasks).where(eq(schema.tasks.id, taskId)).get();
    return row ? mapTaskRow(row) : null;
  }

  async listTasksForWorkspace(workspaceId: string, limit = 50): Promise<TaskRecord[]> {
    const rows = this.db
      .select()
      .from(schema.tasks)
      .where(eq(schema.tasks.workspaceId, workspaceId))
      .orderBy(desc(schema.tasks.updatedAt))
      .limit(clampLimit(limit, 50, 200))
      .all();
    return rows.map(mapTaskRow);
  }
}
