import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { and, asc, desc, eq, gt, max } from "drizzle-orm";
import { drizzle, type BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import type {
  EventRecord,
  FactorySnapshotRecord,
  GateRecord,
  NormalizedEvent,
  RunRecord,
  ScopeFrame,
  ScoreRecord,
  StateStore,
  TaskRecord,
  TaskStatus,
  UsageMetrics,
} from "@specfoundry/protocol";
import type { CompiledFactory } from "@specfoundry/spec";
import * as schema from "./schema-sqlite.ts";

const SQLITE_DDL = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS factory_snapshots (
  id TEXT PRIMARY KEY,
  factory_name TEXT NOT NULL,
  git_sha TEXT,
  compiled_ir_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  snapshot_id TEXT NOT NULL REFERENCES factory_snapshots(id),
  trigger_source TEXT NOT NULL,
  trigger_payload_json TEXT,
  prompt TEXT NOT NULL,
  status TEXT NOT NULL,
  scope_stack_json TEXT NOT NULL,
  lease_owner TEXT,
  lease_expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tasks_status_updated ON tasks (status, updated_at);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  parent_run_id TEXT,
  scope_path_json TEXT NOT NULL,
  stage_name TEXT,
  worker_name TEXT NOT NULL,
  harness_type TEXT NOT NULL,
  harness_session_id TEXT,
  sandbox_target TEXT,
  status TEXT NOT NULL,
  inputs_json TEXT,
  outputs_json TEXT,
  usage_json TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_runs_task ON runs (task_id);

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
  task_id TEXT NOT NULL REFERENCES tasks(id),
  run_id TEXT,
  stage_name TEXT,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  ts TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_task_seq ON events (task_id, seq);

CREATE TABLE IF NOT EXISTS scores (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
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

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  webhook_name TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  received_at TEXT NOT NULL,
  PRIMARY KEY (webhook_name, delivery_id)
);
`;

function mapTaskRow(row: typeof schema.tasks.$inferSelect): TaskRecord {
  return {
    id: row.id,
    snapshotId: row.snapshotId,
    triggerSource: row.triggerSource,
    ...(row.triggerPayloadJson
      ? { triggerPayload: JSON.parse(row.triggerPayloadJson) as Record<string, unknown> }
      : {}),
    prompt: row.prompt,
    status: row.status as TaskStatus,
    scopeStack: JSON.parse(row.scopeStackJson) as ScopeFrame[],
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapRunRow(row: typeof schema.runs.$inferSelect): RunRecord {
  return {
    id: row.id,
    taskId: row.taskId,
    ...(row.parentRunId ? { parentRunId: row.parentRunId } : {}),
    scopePath: JSON.parse(row.scopePathJson) as string[],
    ...(row.stageName ? { stageName: row.stageName } : {}),
    workerName: row.workerName,
    harnessType: row.harnessType,
    ...(row.harnessSessionId ? { harnessSessionId: row.harnessSessionId } : {}),
    ...(row.sandboxTarget ? { sandboxTarget: row.sandboxTarget } : {}),
    status: row.status as RunRecord["status"],
    ...(row.inputsJson ? { inputs: JSON.parse(row.inputsJson) as Record<string, unknown> } : {}),
    ...(row.outputsJson ? { outputs: JSON.parse(row.outputsJson) as Record<string, unknown> } : {}),
    ...(row.usageJson ? { usage: JSON.parse(row.usageJson) as UsageMetrics } : {}),
    startedAt: row.startedAt,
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
    this.db = drizzle(this.sqlite, { schema });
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
        createdAt: snapshot.createdAt,
      })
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
      createdAt: row.createdAt,
    };
  }

  async createTask(task: TaskRecord): Promise<void> {
    this.db
      .insert(schema.tasks)
      .values({
        id: task.id,
        snapshotId: task.snapshotId,
        triggerSource: task.triggerSource,
        triggerPayloadJson: task.triggerPayload ? JSON.stringify(task.triggerPayload) : null,
        prompt: task.prompt,
        status: task.status,
        scopeStackJson: JSON.stringify(task.scopeStack),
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
    patch: Partial<Pick<TaskRecord, "status" | "scopeStack" | "updatedAt">>,
  ): Promise<void> {
    const values: Partial<typeof schema.tasks.$inferInsert> = {
      updatedAt: patch.updatedAt ?? new Date().toISOString(),
    };
    if (patch.status !== undefined) values.status = patch.status;
    if (patch.scopeStack !== undefined) values.scopeStackJson = JSON.stringify(patch.scopeStack);
    if (patch.status && patch.status !== "running") {
      values.leaseOwner = null;
      values.leaseExpiresAt = null;
    }

    this.db.update(schema.tasks).set(values).where(eq(schema.tasks.id, id)).run();
  }

  async claimNextRunnableTask(leaseOwner: string, leaseTtlMs: number): Promise<TaskRecord | null> {
    const nowIso = new Date().toISOString();
    const expiresIso = new Date(Date.now() + leaseTtlMs).toISOString();

    const claimTx = this.sqlite.transaction((): TaskRecord | null => {
      const candidate = this.sqlite
        .query<
          { id: string },
          [string]
        >(
          `SELECT id FROM tasks
           WHERE status IN ('queued', 'running')
             AND (lease_expires_at IS NULL OR lease_expires_at < ?)
           ORDER BY updated_at ASC
           LIMIT 1`,
        )
        .get(nowIso);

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

    return claimTx();
  }

  async createRun(run: RunRecord): Promise<void> {
    this.db
      .insert(schema.runs)
      .values({
        id: run.id,
        taskId: run.taskId,
        parentRunId: run.parentRunId ?? null,
        scopePathJson: JSON.stringify(run.scopePath),
        stageName: run.stageName ?? null,
        workerName: run.workerName,
        harnessType: run.harnessType,
        harnessSessionId: run.harnessSessionId ?? null,
        sandboxTarget: run.sandboxTarget ?? null,
        status: run.status,
        inputsJson: run.inputs ? JSON.stringify(run.inputs) : null,
        outputsJson: run.outputs ? JSON.stringify(run.outputs) : null,
        usageJson: run.usage ? JSON.stringify(run.usage) : null,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt ?? null,
      })
      .run();
  }

  async updateRun(id: string, patch: Partial<RunRecord>): Promise<void> {
    const values: Partial<typeof schema.runs.$inferInsert> = {};
    if (patch.harnessSessionId !== undefined) values.harnessSessionId = patch.harnessSessionId;
    if (patch.sandboxTarget !== undefined) values.sandboxTarget = patch.sandboxTarget;
    if (patch.status !== undefined) values.status = patch.status;
    if (patch.inputs !== undefined) values.inputsJson = JSON.stringify(patch.inputs);
    if (patch.outputs !== undefined) values.outputsJson = JSON.stringify(patch.outputs);
    if (patch.usage !== undefined) values.usageJson = JSON.stringify(patch.usage);
    if (patch.finishedAt !== undefined) values.finishedAt = patch.finishedAt;

    if (Object.keys(values).length === 0) return;
    this.db.update(schema.runs).set(values).where(eq(schema.runs.id, id)).run();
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

  async createGate(gate: GateRecord): Promise<void> {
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
  ): Promise<void> {
    this.db
      .update(schema.gates)
      .set({
        status: "answered",
        responseAnswer: answer.responseAnswer,
        responseNote: answer.responseNote ?? null,
        answeredBy: answer.answeredBy ?? null,
        answeredAt: answer.answeredAt,
      })
      .where(eq(schema.gates.id, id))
      .run();
  }

  async appendEvent(input: Omit<EventRecord, "id" | "seq">): Promise<EventRecord> {
    const row = this.db
      .select({ maxSeq: max(schema.events.seq) })
      .from(schema.events)
      .where(eq(schema.events.taskId, input.taskId))
      .get();
    const seq = (row?.maxSeq ?? 0) + 1;
    const id = randomUUID();

    this.db
      .insert(schema.events)
      .values({
        id,
        taskId: input.taskId,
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
    taskId: string;
    runId?: string;
    stageName?: string;
    afterSeq?: number;
  }): Promise<EventRecord[]> {
    const conditions = [eq(schema.events.taskId, filter.taskId)];
    if (filter.runId) conditions.push(eq(schema.events.runId, filter.runId));
    if (filter.stageName) conditions.push(eq(schema.events.stageName, filter.stageName));
    if (filter.afterSeq !== undefined) conditions.push(gt(schema.events.seq, filter.afterSeq));

    const rows = this.db
      .select()
      .from(schema.events)
      .where(and(...conditions))
      .orderBy(asc(schema.events.seq))
      .all();

    return rows.map((row) => ({
      id: row.id,
      taskId: row.taskId,
      ...(row.runId ? { runId: row.runId } : {}),
      ...(row.stageName ? { stageName: row.stageName } : {}),
      seq: row.seq,
      event: JSON.parse(row.payloadJson) as NormalizedEvent,
      ts: row.ts,
    }));
  }

  async saveScore(score: ScoreRecord): Promise<void> {
    this.db
      .insert(schema.scores)
      .values({
        id: score.id,
        taskId: score.taskId,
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
      taskId: row.taskId,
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

  async recordWebhookDelivery(webhookName: string, deliveryId: string): Promise<boolean> {
    const res = this.sqlite
      .query(
        `INSERT OR IGNORE INTO webhook_deliveries (webhook_name, delivery_id, received_at) VALUES (?, ?, ?)`,
      )
      .run(webhookName, deliveryId, new Date().toISOString());
    return res.changes > 0;
  }
}
