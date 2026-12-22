import { randomUUID } from "node:crypto";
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

export interface PgQueryResult<T = Record<string, unknown>> {
  rows: T[];
  rowCount?: number;
}

/**
 * Minimal Postgres query interface compatible with `pg.Pool`, `pg.Client`,
 * Bun's native Postgres client, or an in-memory/mock test driver.
 */
export interface PgQueryExecutor {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<PgQueryResult<T>>;
  close?(): Promise<void> | void;
}

export interface PgStateStoreOptions {
  /** Optional PostgreSQL LISTEN/NOTIFY channel for multi-replica SSE fan-out. */
  notifyChannel?: string;
}

function asIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function parseJson<T>(value: unknown): T {
  if (typeof value === "string") return JSON.parse(value) as T;
  return value as T;
}

function mapTaskRow(row: Record<string, unknown>): TaskRecord {
  return {
    id: String(row.id),
    snapshotId: String(row.snapshot_id),
    triggerSource: String(row.trigger_source),
    ...(row.trigger_payload != null
      ? { triggerPayload: parseJson<Record<string, unknown>>(row.trigger_payload) }
      : {}),
    prompt: String(row.prompt),
    status: String(row.status) as TaskStatus,
    scopeStack: parseJson<ScopeFrame[]>(row.scope_stack),
    createdAt: asIso(row.created_at),
    updatedAt: asIso(row.updated_at),
  };
}

function mapRunRow(row: Record<string, unknown>): RunRecord {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    ...(row.parent_run_id ? { parentRunId: String(row.parent_run_id) } : {}),
    scopePath: parseJson<string[]>(row.scope_path),
    ...(row.stage_name ? { stageName: String(row.stage_name) } : {}),
    workerName: String(row.worker_name),
    harnessType: String(row.harness_type),
    ...(row.harness_session_id ? { harnessSessionId: String(row.harness_session_id) } : {}),
    ...(row.sandbox_target ? { sandboxTarget: String(row.sandbox_target) } : {}),
    status: String(row.status) as RunRecord["status"],
    ...(row.inputs != null ? { inputs: parseJson<Record<string, unknown>>(row.inputs) } : {}),
    ...(row.outputs != null ? { outputs: parseJson<Record<string, unknown>>(row.outputs) } : {}),
    ...(row.usage != null ? { usage: parseJson<UsageMetrics>(row.usage) } : {}),
    startedAt: asIso(row.started_at),
    ...(row.finished_at ? { finishedAt: asIso(row.finished_at) } : {}),
  };
}

function mapGateRow(row: Record<string, unknown>): GateRecord {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    runId: String(row.run_id),
    stageName: String(row.stage_name),
    gateName: String(row.gate_name),
    prompt: String(row.prompt),
    expectedOutputs: String(row.expected_outputs),
    status: String(row.status) as GateRecord["status"],
    ...(row.response_answer != null ? { responseAnswer: String(row.response_answer) } : {}),
    ...(row.response_note != null ? { responseNote: String(row.response_note) } : {}),
    ...(row.answered_by != null ? { answeredBy: String(row.answered_by) } : {}),
    ...(row.checkpoint_key != null ? { checkpointKey: String(row.checkpoint_key) } : {}),
    createdAt: asIso(row.created_at),
    ...(row.answered_at != null ? { answeredAt: asIso(row.answered_at) } : {}),
  };
}

/**
 * Multi-replica PostgreSQL StateStore supporting Azure Database for PostgreSQL Flexible Server.
 * Uses `FOR UPDATE SKIP LOCKED` for contention-free task leases and optional `NOTIFY` fan-out.
 */
export class PgStateStore implements StateStore {
  readonly id = "drizzle-postgres";
  private readonly notifyChannel?: string;

  constructor(
    private readonly pg: PgQueryExecutor,
    options: PgStateStoreOptions = {},
  ) {
    this.notifyChannel = options.notifyChannel;
  }

  async saveSnapshot(snapshot: FactorySnapshotRecord): Promise<void> {
    await this.pg.query(
      `INSERT INTO factory_snapshots (id, factory_name, git_sha, compiled_ir, created_at)
       VALUES ($1, $2, $3, $4::jsonb, $5::timestamptz)
       ON CONFLICT (id) DO NOTHING`,
      [
        snapshot.id,
        snapshot.factoryName,
        snapshot.gitSha ?? null,
        JSON.stringify(snapshot.compiledIr),
        snapshot.createdAt,
      ],
    );
  }

  async getSnapshot(id: string): Promise<FactorySnapshotRecord | null> {
    const res = await this.pg.query(`SELECT * FROM factory_snapshots WHERE id = $1 LIMIT 1`, [id]);
    const row = res.rows[0];
    if (!row) return null;
    return {
      id: String(row.id),
      factoryName: String(row.factory_name),
      ...(row.git_sha ? { gitSha: String(row.git_sha) } : {}),
      compiledIr: parseJson<CompiledFactory>(row.compiled_ir),
      createdAt: asIso(row.created_at),
    };
  }

  async createTask(task: TaskRecord): Promise<void> {
    await this.pg.query(
      `INSERT INTO tasks
       (id, snapshot_id, trigger_source, trigger_payload, prompt, status, scope_stack, lease_owner, lease_expires_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7::jsonb, $8, $9::timestamptz, $10::timestamptz, $11::timestamptz)`,
      [
        task.id,
        task.snapshotId,
        task.triggerSource,
        task.triggerPayload ? JSON.stringify(task.triggerPayload) : null,
        task.prompt,
        task.status,
        JSON.stringify(task.scopeStack),
        null,
        null,
        task.createdAt,
        task.updatedAt,
      ],
    );
  }

  async getTask(id: string): Promise<TaskRecord | null> {
    const res = await this.pg.query(`SELECT * FROM tasks WHERE id = $1 LIMIT 1`, [id]);
    return res.rows[0] ? mapTaskRow(res.rows[0]) : null;
  }

  async listTasks(limit = 50): Promise<TaskRecord[]> {
    const res = await this.pg.query(
      `SELECT * FROM tasks ORDER BY updated_at DESC LIMIT $1`,
      [limit],
    );
    return res.rows.map(mapTaskRow);
  }

  async updateTask(
    id: string,
    patch: Partial<Pick<TaskRecord, "status" | "scopeStack" | "updatedAt">>,
  ): Promise<void> {
    const sets: string[] = [];
    const params: unknown[] = [];
    let idx = 1;

    if (patch.status !== undefined) {
      sets.push(`status = $${idx++}`);
      params.push(patch.status);
    }
    if (patch.scopeStack !== undefined) {
      sets.push(`scope_stack = $${idx++}::jsonb`);
      params.push(JSON.stringify(patch.scopeStack));
    }
    sets.push(`updated_at = $${idx++}::timestamptz`);
    params.push(patch.updatedAt ?? new Date().toISOString());
    params.push(id);

    await this.pg.query(`UPDATE tasks SET ${sets.join(", ")} WHERE id = $${idx}`, params);
  }

  async claimNextRunnableTask(leaseOwner: string, leaseTtlMs: number): Promise<TaskRecord | null> {
    const now = new Date();
    const nowIso = now.toISOString();
    const expiresIso = new Date(now.getTime() + leaseTtlMs).toISOString();

    const res = await this.pg.query(
      `UPDATE tasks
       SET lease_owner = $1, lease_expires_at = $2::timestamptz, status = 'running', updated_at = $3::timestamptz
       WHERE id = (
         SELECT id FROM tasks
         WHERE status IN ('queued', 'running')
           AND (lease_expires_at IS NULL OR lease_expires_at <= $3::timestamptz)
         ORDER BY updated_at ASC
         LIMIT 1
         FOR UPDATE SKIP LOCKED
       )
       RETURNING *`,
      [leaseOwner, expiresIso, nowIso],
    );
    return res.rows[0] ? mapTaskRow(res.rows[0]) : null;
  }

  async createRun(run: RunRecord): Promise<void> {
    await this.pg.query(
      `INSERT INTO runs
       (id, task_id, parent_run_id, scope_path, stage_name, worker_name, harness_type, harness_session_id, sandbox_target, status, inputs, outputs, usage, started_at, finished_at)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10, $11::jsonb, $12::jsonb, $13::jsonb, $14::timestamptz, $15::timestamptz)`,
      [
        run.id,
        run.taskId,
        run.parentRunId ?? null,
        JSON.stringify(run.scopePath),
        run.stageName ?? null,
        run.workerName,
        run.harnessType,
        run.harnessSessionId ?? null,
        run.sandboxTarget ?? null,
        run.status,
        run.inputs ? JSON.stringify(run.inputs) : null,
        run.outputs ? JSON.stringify(run.outputs) : null,
        run.usage ? JSON.stringify(run.usage) : null,
        run.startedAt,
        run.finishedAt ?? null,
      ],
    );
  }

  async updateRun(id: string, patch: Partial<RunRecord>): Promise<void> {
    const sets: string[] = [];
    const params: unknown[] = [];
    let idx = 1;

    if (patch.harnessSessionId !== undefined) {
      sets.push(`harness_session_id = $${idx++}`);
      params.push(patch.harnessSessionId);
    }
    if (patch.sandboxTarget !== undefined) {
      sets.push(`sandbox_target = $${idx++}`);
      params.push(patch.sandboxTarget);
    }
    if (patch.status !== undefined) {
      sets.push(`status = $${idx++}`);
      params.push(patch.status);
    }
    if (patch.outputs !== undefined) {
      sets.push(`outputs = $${idx++}::jsonb`);
      params.push(JSON.stringify(patch.outputs));
    }
    if (patch.usage !== undefined) {
      sets.push(`usage = $${idx++}::jsonb`);
      params.push(JSON.stringify(patch.usage));
    }
    if (patch.finishedAt !== undefined) {
      sets.push(`finished_at = $${idx++}::timestamptz`);
      params.push(patch.finishedAt);
    }
    if (sets.length === 0) return;

    params.push(id);
    await this.pg.query(`UPDATE runs SET ${sets.join(", ")} WHERE id = $${idx}`, params);
  }

  async listRunsForTask(taskId: string): Promise<RunRecord[]> {
    const res = await this.pg.query(
      `SELECT * FROM runs WHERE task_id = $1 ORDER BY started_at ASC`,
      [taskId],
    );
    return res.rows.map(mapRunRow);
  }

  async createGate(gate: GateRecord): Promise<void> {
    await this.pg.query(
      `INSERT INTO gates
       (id, task_id, run_id, stage_name, gate_name, prompt, expected_outputs, status, response_answer, response_note, answered_by, checkpoint_key, created_at, answered_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::timestamptz, $14::timestamptz)`,
      [
        gate.id,
        gate.taskId,
        gate.runId,
        gate.stageName,
        gate.gateName,
        gate.prompt,
        gate.expectedOutputs,
        gate.status,
        gate.responseAnswer ?? null,
        gate.responseNote ?? null,
        gate.answeredBy ?? null,
        gate.checkpointKey ?? null,
        gate.createdAt,
        gate.answeredAt ?? null,
      ],
    );
  }

  async getGate(id: string): Promise<GateRecord | null> {
    const res = await this.pg.query(`SELECT * FROM gates WHERE id = $1 LIMIT 1`, [id]);
    return res.rows[0] ? mapGateRow(res.rows[0]) : null;
  }

  async listOpenGates(): Promise<GateRecord[]> {
    const res = await this.pg.query(
      `SELECT * FROM gates WHERE status = 'open' ORDER BY created_at ASC`,
    );
    return res.rows.map(mapGateRow);
  }

  async listGatesForTask(taskId: string): Promise<GateRecord[]> {
    const res = await this.pg.query(
      `SELECT * FROM gates WHERE task_id = $1 ORDER BY created_at ASC`,
      [taskId],
    );
    return res.rows.map(mapGateRow);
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
    await this.pg.query(
      `UPDATE gates
       SET status = 'answered', response_answer = $1, response_note = $2, answered_by = $3, answered_at = $4::timestamptz
       WHERE id = $5`,
      [
        answer.responseAnswer,
        answer.responseNote ?? null,
        answer.answeredBy ?? null,
        answer.answeredAt,
        id,
      ],
    );
  }

  async appendEvent(event: Omit<EventRecord, "id" | "seq">): Promise<EventRecord> {
    const id = randomUUID();
    const res = await this.pg.query<{ seq: number }>(
      `INSERT INTO events (id, task_id, run_id, stage_name, seq, kind, payload, ts)
       VALUES (
         $1, $2, $3, $4,
         COALESCE((SELECT MAX(seq) FROM events WHERE task_id = $2), 0) + 1,
         $5, $6::jsonb, $7::timestamptz
       )
       RETURNING seq`,
      [
        id,
        event.taskId,
        event.runId ?? null,
        event.stageName ?? null,
        event.event.kind,
        JSON.stringify(event.event),
        event.ts,
      ],
    );
    const seq = Number(res.rows[0]?.seq ?? 1);
    const record: EventRecord = { id, seq, ...event };

    if (this.notifyChannel) {
      await this.pg.query(`SELECT pg_notify($1, $2)`, [
        this.notifyChannel,
        JSON.stringify({ taskId: event.taskId, seq, kind: event.event.kind }),
      ]);
    }
    return record;
  }

  async listEvents(filter: {
    taskId: string;
    runId?: string;
    stageName?: string;
    afterSeq?: number;
  }): Promise<EventRecord[]> {
    const conds: string[] = ["task_id = $1"];
    const params: unknown[] = [filter.taskId];
    let idx = 2;

    if (filter.runId) {
      conds.push(`run_id = $${idx++}`);
      params.push(filter.runId);
    }
    if (filter.stageName) {
      conds.push(`stage_name = $${idx++}`);
      params.push(filter.stageName);
    }
    if (filter.afterSeq !== undefined) {
      conds.push(`seq > $${idx++}`);
      params.push(filter.afterSeq);
    }

    const res = await this.pg.query(
      `SELECT * FROM events WHERE ${conds.join(" AND ")} ORDER BY seq ASC`,
      params,
    );

    return res.rows.map((row) => ({
      id: String(row.id),
      taskId: String(row.task_id),
      ...(row.run_id ? { runId: String(row.run_id) } : {}),
      ...(row.stage_name ? { stageName: String(row.stage_name) } : {}),
      seq: Number(row.seq),
      event: parseJson<NormalizedEvent>(row.payload),
      ts: asIso(row.ts),
    }));
  }

  async saveScore(score: ScoreRecord): Promise<void> {
    await this.pg.query(
      `INSERT INTO scores (id, task_id, run_id, stage_name, scorer_name, label, score, passed, rationale, model_used, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::timestamptz)`,
      [
        score.id,
        score.taskId,
        score.runId ?? null,
        score.stageName ?? null,
        score.scorerName,
        score.label,
        score.score,
        score.passed,
        score.rationale,
        score.modelUsed ?? null,
        score.createdAt,
      ],
    );
  }

  async listScoresForTask(taskId: string): Promise<ScoreRecord[]> {
    const res = await this.pg.query(
      `SELECT * FROM scores WHERE task_id = $1 ORDER BY created_at ASC`,
      [taskId],
    );
    return res.rows.map((row) => ({
      id: String(row.id),
      taskId: String(row.task_id),
      ...(row.run_id ? { runId: String(row.run_id) } : {}),
      ...(row.stage_name ? { stageName: String(row.stage_name) } : {}),
      scorerName: String(row.scorer_name),
      label: String(row.label),
      score: Number(row.score),
      passed: Boolean(row.passed),
      rationale: String(row.rationale),
      ...(row.model_used ? { modelUsed: String(row.model_used) } : {}),
      createdAt: asIso(row.created_at),
    }));
  }

  async recordWebhookDelivery(webhookName: string, deliveryId: string): Promise<boolean> {
    const res = await this.pg.query(
      `INSERT INTO webhook_deliveries (webhook_name, delivery_id, received_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (webhook_name, delivery_id) DO NOTHING
       RETURNING delivery_id`,
      [webhookName, deliveryId],
    );
    return res.rows.length > 0;
  }

  async close(): Promise<void> {
    await this.pg.close?.();
  }
}
