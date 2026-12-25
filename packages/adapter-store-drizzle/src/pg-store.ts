import { randomUUID } from "node:crypto";
import type {
  BenchmarkRunRecord,
  BenchmarkRunStatus,
  BenchmarkTrialRecord,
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
} from "@deepagentsdk/factory-protocol";
import { getRepoKey } from "@deepagentsdk/factory-protocol";
import type { CompiledFactory } from "@deepagentsdk/factory-spec";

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
  /** Runs `use` in one transaction, which is undone if `use` throws. */
  transaction<T>(use: (pg: PgQueryExecutor) => Promise<T>): Promise<T>;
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
    ...(row.error_message ? { errorMessage: String(row.error_message) } : {}),
    ...(row.budget != null ? { budget: parseJson<TaskBudget>(row.budget) } : {}),
    ...(row.factory_source != null
      ? { factorySource: parseJson<FactorySource>(row.factory_source) }
      : {}),
    ...(row.retried_at != null ? { retriedAt: asIso(row.retried_at) } : {}),
    version: Number(row.version ?? 0),
    createdAt: asIso(row.created_at),
    updatedAt: asIso(row.updated_at),
  };
}

function mapRunRow(row: Record<string, unknown>): RunRecord {
  return {
    id: String(row.id),
    ...(row.task_id ? { taskId: String(row.task_id) } : {}),
    ...(row.parent_run_id ? { parentRunId: String(row.parent_run_id) } : {}),
    scopePath: row.scope_path != null ? parseJson<string[]>(row.scope_path) : [],
    ...(row.stage_name ? { stageName: String(row.stage_name) } : {}),
    ...(row.title ? { title: String(row.title) } : {}),
    ...(row.trigger_source ? { triggerSource: String(row.trigger_source) } : {}),
    ...(row.external_ref ? { externalRef: String(row.external_ref) } : {}),
    ...(row.factory_name ? { factoryName: String(row.factory_name) } : {}),
    ...(row.factory_snapshot_id ? { factorySnapshotId: String(row.factory_snapshot_id) } : {}),
    ...(row.factory_source != null
      ? { factorySource: parseJson<FactorySource>(row.factory_source) }
      : {}),
    workerName: String(row.worker_name),
    harnessType: String(row.harness_type),
    ...(row.model ? { model: String(row.model) } : {}),
    ...(row.reported_model ? { reportedModel: String(row.reported_model) } : {}),
    ...(row.reasoning_level ? { reasoningLevel: String(row.reasoning_level) } : {}),
    ...(row.runner_name ? { runnerName: String(row.runner_name) } : {}),
    ...(row.harness_session_id ? { harnessSessionId: String(row.harness_session_id) } : {}),
    ...(row.sandbox_target ? { sandboxTarget: String(row.sandbox_target) } : {}),
    ...(row.repo_spec != null ? { repoSpec: parseJson<RunRepoSpec>(row.repo_spec) } : {}),
    ...(row.workspace_snapshot_key ? { workspaceSnapshotKey: String(row.workspace_snapshot_key) } : {}),
    ...(row.git_outcome != null ? { gitOutcome: parseJson<RunGitOutcome>(row.git_outcome) } : {}),
    status: String(row.status) as RunStatus,
    ...(row.inputs != null ? { inputs: parseJson<Record<string, unknown>>(row.inputs) } : {}),
    ...(row.outputs != null ? { outputs: parseJson<Record<string, unknown>>(row.outputs) } : {}),
    ...(row.usage != null ? { usage: parseJson<UsageMetrics>(row.usage) } : {}),
    ...(row.lease_owner ? { leaseOwner: String(row.lease_owner) } : {}),
    ...(row.lease_expires_at ? { leaseExpiresAt: asIso(row.lease_expires_at) } : {}),
    ...(row.cancel_requested_at ? { cancelRequestedAt: asIso(row.cancel_requested_at) } : {}),
    ...(row.restarted_message_id ? { restartedMessageId: String(row.restarted_message_id) } : {}),
    ...(row.error_code ? { errorCode: String(row.error_code) } : {}),
    ...(row.error_message ? { errorMessage: String(row.error_message) } : {}),
    ...(row.created_at ? { createdAt: asIso(row.created_at) } : {}),
    startedAt: asIso(row.started_at),
    ...(row.finished_at ? { finishedAt: asIso(row.finished_at) } : {}),
    ...(row.updated_at ? { updatedAt: asIso(row.updated_at) } : {}),
  };
}

function mapRunMessageRow(row: Record<string, unknown>): RunMessageRecord {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    seq: Number(row.seq),
    role: String(row.role) as RunMessageRecord["role"],
    ...(row.author ? { author: String(row.author) } : {}),
    content: String(row.content),
    status: String(row.status) as RunMessageRecord["status"],
    ...(row.snapshot_key ? { snapshotKey: String(row.snapshot_key) } : {}),
    createdAt: asIso(row.created_at),
    ...(row.started_at ? { startedAt: asIso(row.started_at) } : {}),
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

/** Whether no unfinished Blueprint task takes care of the run. */
const RUN_IS_FREE = `(task_id IS NULL OR EXISTS (
  SELECT 1 FROM tasks
  WHERE tasks.id = runs.task_id AND tasks.status IN ('completed', 'failed', 'cancelled')
))`;

/** `halfLease` is the parameter that holds the time half a lease from now. */
const parentMayBeCutOff = (halfLease: string) => `EXISTS (
  SELECT 1 FROM runs AS parent
  WHERE parent.id = runs.parent_run_id
    AND parent.status IN ('running', 'cancelling')
    AND parent.lease_expires_at <= ${halfLease}::timestamptz
)`;

/** `$1` is the task's id. */
const RUN_TREE = `WITH RECURSIVE tree(id) AS (
  SELECT id FROM runs WHERE task_id = $1
  UNION
  SELECT runs.id FROM runs JOIN tree ON runs.parent_run_id = tree.id
)`;

/** Runs of a task that someone has answered an approval of, and that wait for no other. */
const ANSWERED_RUNS = `SELECT id FROM runs
  WHERE task_id = $1 AND status = 'paused_on_gate' AND NOT EXISTS (
    SELECT 1 FROM gates WHERE gates.run_id = runs.id AND gates.status = 'open'
  )`;

/**
 * Multi-replica PostgreSQL StateStore supporting self-hosted Postgres & Azure PostgreSQL Flexible Server.
 * Uses `FOR UPDATE SKIP LOCKED` for contention-free task/run leases and optional `NOTIFY` fan-out.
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
      `INSERT INTO factory_snapshots (id, factory_name, git_sha, compiled_ir, files, created_at)
       VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::timestamptz)
       ON CONFLICT (id) DO NOTHING`,
      [
        snapshot.id,
        snapshot.factoryName,
        snapshot.gitSha ?? null,
        JSON.stringify(snapshot.compiledIr),
        snapshot.files ? JSON.stringify(snapshot.files) : null,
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
      ...(row.files ? { files: parseJson<FactorySourceFile[]>(row.files) } : {}),
      createdAt: asIso(row.created_at),
    };
  }

  async createTask(task: Omit<TaskRecord, "version">): Promise<void> {
    await this.pg.query(
      `INSERT INTO tasks
       (id, snapshot_id, trigger_source, trigger_payload, prompt, status, scope_stack, error_message, budget, created_at, updated_at, factory_source)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7::jsonb, $8, $9::jsonb, $10::timestamptz, $11::timestamptz, $12::jsonb)`,
      [
        task.id,
        task.snapshotId,
        task.triggerSource,
        task.triggerPayload ? JSON.stringify(task.triggerPayload) : null,
        task.prompt,
        task.status,
        JSON.stringify(task.scopeStack),
        task.errorMessage ?? null,
        task.budget ? JSON.stringify(task.budget) : null,
        task.createdAt,
        task.updatedAt,
        task.factorySource ? JSON.stringify(task.factorySource) : null,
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
    patch: Partial<Pick<TaskRecord, "status" | "scopeStack" | "errorMessage" | "updatedAt">>,
  ): Promise<void> {
    const sets: string[] = [];
    const params: unknown[] = [];
    let idx = 1;

    if (patch.status !== undefined) {
      sets.push(`status = $${idx++}`);
      params.push(patch.status);
      if (patch.status !== "running") sets.push("lease_owner = NULL", "lease_expires_at = NULL");
    }
    if (patch.scopeStack !== undefined) {
      sets.push(`scope_stack = $${idx++}::jsonb`);
      params.push(JSON.stringify(patch.scopeStack));
    }
    if (patch.errorMessage !== undefined) {
      sets.push(`error_message = $${idx++}`);
      params.push(patch.errorMessage);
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
    const idleSinceIso = new Date(now.getTime() - leaseTtlMs).toISOString();

    const res = await this.pg.query(
      `UPDATE tasks
       SET lease_owner = $1, lease_expires_at = $2::timestamptz, status = 'running', updated_at = $3::timestamptz
       WHERE id = (
         SELECT id FROM tasks
         WHERE (
             status IN ('queued', 'running')
             OR (status = 'waiting_on_gate' AND NOT EXISTS (
               SELECT 1 FROM gates
               WHERE gates.task_id = tasks.id
                 AND (gates.status = 'open' OR gates.answered_at > $4::timestamptz)
             ))
           )
           AND (
             lease_expires_at <= $3::timestamptz
             OR (lease_expires_at IS NULL AND updated_at <= $4::timestamptz AND NOT EXISTS (
               SELECT 1 FROM runs
               WHERE runs.task_id = tasks.id AND runs.lease_expires_at > $3::timestamptz
             ))
           )
         ORDER BY updated_at ASC
         LIMIT 1
         FOR UPDATE SKIP LOCKED
       )
       RETURNING *`,
      [leaseOwner, expiresIso, nowIso, idleSinceIso],
    );
    return res.rows[0] ? mapTaskRow(res.rows[0]) : null;
  }

  async leaseTask(id: string, leaseOwner: string, leaseTtlMs: number): Promise<boolean> {
    const now = new Date();
    const res = await this.pg.query(
      `UPDATE tasks
       SET lease_owner = $1, lease_expires_at = $2::timestamptz, status = 'running', updated_at = $4::timestamptz
       WHERE id = $3 AND status IN ('queued', 'running')
         AND (lease_expires_at IS NULL OR lease_expires_at <= $4::timestamptz)
       RETURNING id`,
      [leaseOwner, new Date(now.getTime() + leaseTtlMs).toISOString(), id, now.toISOString()],
    );
    return res.rows.length > 0;
  }

  async renewTaskLease(id: string, leaseOwner: string, leaseTtlMs: number): Promise<boolean> {
    const res = await this.pg.query(
      `UPDATE tasks SET lease_expires_at = $1::timestamptz
       WHERE id = $2 AND lease_owner = $3 AND status = 'running'
       RETURNING id`,
      [new Date(Date.now() + leaseTtlMs).toISOString(), id, leaseOwner],
    );
    return res.rows.length > 0;
  }

  async commitTaskStep({ taskId, leaseOwner, version, task, run, gate }: TaskStep): Promise<boolean> {
    return this.pg.transaction(async (pg) => {
      const moved = await pg.query(
        `UPDATE tasks SET version = version + 1
         WHERE id = $1 AND version = $2 AND lease_owner = $3
         RETURNING id`,
        [taskId, version, leaseOwner],
      );
      if (moved.rows.length === 0) return false;
      const store = new PgStateStore(pg);
      if (run) {
        await store.createRun(run.record);
        await store.insertRunMessage(run.message);
      }
      if (gate) {
        await store.updateRun(gate.runId, { status: "paused_on_gate" });
        await store.createGate(gate);
      }
      const answered = task.status === "waiting_on_gate" && (await pg.query(ANSWERED_RUNS, [taskId]));
      await store.updateTask(taskId, answered && answered.rows.length > 0 ? { ...task, status: undefined } : task);
      return true;
    });
  }

  async stopTask(id: string, stoppedAt: string): Promise<RunRecord[] | null> {
    return this.pg.transaction(async (pg) => {
      const task = await pg.query(
        `SELECT id FROM tasks
         WHERE id = $1 AND status IN ('queued', 'running', 'waiting_on_gate')
         FOR UPDATE`,
        [id],
      );
      if (task.rows.length === 0) return null;
      // Locked as well, so that a push either shows up here or finds out that it must not start.
      const latestRun = await pg.query(
        `SELECT * FROM runs WHERE task_id = $1 ORDER BY started_at DESC LIMIT 1 FOR UPDATE`,
        [id],
      );
      const outcome = latestRun.rows[0] && mapRunRow(latestRun.rows[0]).gitOutcome;
      if (outcome?.pushStarted && !outcome.pushed) return null;

      await pg.query(
        `UPDATE tasks
         SET status = 'cancelled', version = version + 1, lease_owner = NULL, lease_expires_at = NULL, updated_at = $2::timestamptz
         WHERE id = $1`,
        [id, stoppedAt],
      );
      await pg.query(`UPDATE gates SET status = 'expired' WHERE task_id = $1 AND status = 'open'`, [id]);
      // Its agent had finished, and only the approval was missing.
      await pg.query(
        `UPDATE runs SET status = 'succeeded', finished_at = $2::timestamptz, updated_at = $2::timestamptz
         WHERE task_id = $1 AND status = 'paused_on_gate'`,
        [id, stoppedAt],
      );
      const stopped = await pg.query(
        `${RUN_TREE}
         UPDATE runs
         SET status = CASE status WHEN 'queued' THEN 'cancelled' ELSE 'cancelling' END,
             finished_at = CASE status WHEN 'queued' THEN $2::timestamptz ELSE finished_at END,
             cancel_requested_at = $2::timestamptz, updated_at = $2::timestamptz
         WHERE id IN (SELECT id FROM tree) AND status IN ('queued', 'running')
         RETURNING *`,
        [id, stoppedAt],
      );
      const runs = stopped.rows.map(mapRunRow);
      for (const run of runs) {
        if (run.status !== "cancelled") continue;
        await pg.query(
          `UPDATE run_messages SET status = 'cancelled', finished_at = $2::timestamptz
           WHERE run_id = $1 AND status = 'queued'`,
          [run.id, stoppedAt],
        );
      }
      return runs;
    });
  }

  async retryTask({ taskId, version, scopeStack, budget, retriedAt, reopen = [], waits, push }: TaskRetry): Promise<boolean> {
    return this.pg.transaction(async (pg) => {
      const moved = await pg.query(
        `UPDATE tasks
         SET status = $1, scope_stack = $2::jsonb, budget = $3::jsonb, retried_at = $4::timestamptz, error_message = NULL,
             version = version + 1, lease_owner = NULL, lease_expires_at = $5::timestamptz, updated_at = $4::timestamptz
         WHERE id = $6 AND version = $7 AND status IN ('failed', 'cancelled', 'waiting_on_gate') AND NOT EXISTS (
           SELECT 1 FROM runs
           WHERE runs.task_id = tasks.id AND runs.status IN ('queued', 'running', 'cancelling')
         )
         RETURNING id`,
        [
          waits ? "waiting_on_gate" : "running",
          JSON.stringify(scopeStack),
          budget ? JSON.stringify(budget) : null,
          retriedAt,
          waits ? null : retriedAt,
          taskId,
          version,
        ],
      );
      if (moved.rows.length === 0) return false;
      const store = new PgStateStore(pg);
      for (const { gateId, runId } of reopen) {
        await pg.query(`UPDATE gates SET status = 'open' WHERE id = $1`, [gateId]);
        await store.updateRun(runId, { status: "paused_on_gate" });
      }
      if (push) {
        await store.updateRun(push.runId, { gitOutcome: push.gitOutcome });
        if (push.requeue) await store.requeueRun(push.runId);
      }
      return true;
    });
  }

  async createRun(run: RunRecord): Promise<void> {
    const now = new Date().toISOString();
    await this.pg.query(
      `INSERT INTO runs
       (id, task_id, parent_run_id, scope_path, stage_name, title, trigger_source, external_ref, factory_name, worker_name, harness_type, model, reasoning_level, runner_name, harness_session_id, sandbox_target, repo_spec, workspace_snapshot_key, git_outcome, status, inputs, outputs, usage, lease_owner, lease_expires_at, cancel_requested_at, error_code, error_message, created_at, started_at, finished_at, updated_at, factory_snapshot_id, reported_model, factory_source)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::jsonb, $18, $19::jsonb, $20, $21::jsonb, $22::jsonb, $23::jsonb, $24, $25::timestamptz, $26::timestamptz, $27, $28, $29::timestamptz, $30::timestamptz, $31::timestamptz, $32::timestamptz, $33, $34, $35::jsonb)`,
      [
        run.id,
        run.taskId ?? null,
        run.parentRunId ?? null,
        JSON.stringify(run.scopePath ?? []),
        run.stageName ?? null,
        run.title ?? null,
        run.triggerSource ?? (run.taskId ? "blueprint" : "api"),
        run.externalRef ?? null,
        run.factoryName ?? null,
        run.workerName,
        run.harnessType,
        run.model ?? null,
        run.reasoningLevel ?? null,
        run.runnerName ?? null,
        run.harnessSessionId ?? null,
        run.sandboxTarget ?? null,
        run.repoSpec ? JSON.stringify(run.repoSpec) : null,
        run.workspaceSnapshotKey ?? null,
        run.gitOutcome ? JSON.stringify(run.gitOutcome) : null,
        run.status,
        run.inputs ? JSON.stringify(run.inputs) : null,
        run.outputs ? JSON.stringify(run.outputs) : null,
        run.usage ? JSON.stringify(run.usage) : null,
        run.leaseOwner ?? null,
        run.leaseExpiresAt ?? null,
        run.cancelRequestedAt ?? null,
        run.errorCode ?? null,
        run.errorMessage ?? null,
        run.createdAt ?? run.startedAt ?? now,
        run.startedAt ?? now,
        run.finishedAt ?? null,
        run.updatedAt ?? run.startedAt ?? now,
        run.factorySnapshotId ?? null,
        run.reportedModel ?? null,
        run.factorySource ? JSON.stringify(run.factorySource) : null,
      ],
    );
  }

  async getRun(id: string): Promise<RunRecord | null> {
    const res = await this.pg.query(`SELECT * FROM runs WHERE id = $1 LIMIT 1`, [id]);
    return res.rows[0] ? mapRunRow(res.rows[0]) : null;
  }

  async listRuns(filter: RunListFilter = {}): Promise<RunRecord[]> {
    const conds: string[] = [];
    const params: unknown[] = [];
    let idx = 1;

    if (filter.status) {
      if (Array.isArray(filter.status)) {
        if (filter.status.length > 0) {
          const placeholders = filter.status.map(() => `$${idx++}`).join(", ");
          conds.push(`status IN (${placeholders})`);
          params.push(...filter.status);
        }
      } else {
        conds.push(`status = $${idx++}`);
        params.push(filter.status);
      }
    }
    if (filter.harnessType) {
      conds.push(`harness_type = $${idx++}`);
      params.push(filter.harnessType);
    }
    if (filter.standaloneOnly) {
      conds.push(`task_id IS NULL`);
    }
    if (filter.parentRunId) {
      conds.push(`parent_run_id = $${idx++}`);
      params.push(filter.parentRunId);
    }
    if (filter.externalRef) {
      conds.push(`external_ref = $${idx++}`);
      params.push(filter.externalRef);
    }

    const whereClause = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    params.push(filter.limit ?? 50);
    const res = await this.pg.query(
      `SELECT * FROM runs ${whereClause} ORDER BY updated_at DESC, started_at DESC LIMIT $${idx}`,
      params,
    );
    return res.rows.map(mapRunRow);
  }

  async updateRun(id: string, patch: Partial<RunRecord>): Promise<void> {
    const sets: string[] = [];
    const params: unknown[] = [];
    let idx = 1;

    if (patch.title !== undefined) {
      sets.push(`title = $${idx++}`);
      params.push(patch.title);
    }
    if (patch.factorySnapshotId !== undefined) {
      sets.push(`factory_snapshot_id = $${idx++}`);
      params.push(patch.factorySnapshotId);
    }
    if (patch.model !== undefined) {
      sets.push(`model = $${idx++}`);
      params.push(patch.model);
    }
    if (patch.reportedModel !== undefined) {
      sets.push(`reported_model = $${idx++}`);
      params.push(patch.reportedModel);
    }
    if (patch.reasoningLevel !== undefined) {
      sets.push(`reasoning_level = $${idx++}`);
      params.push(patch.reasoningLevel);
    }
    if (patch.runnerName !== undefined) {
      sets.push(`runner_name = $${idx++}`);
      params.push(patch.runnerName);
    }
    if (patch.harnessSessionId !== undefined) {
      sets.push(`harness_session_id = $${idx++}`);
      params.push(patch.harnessSessionId);
    }
    if (patch.sandboxTarget !== undefined) {
      sets.push(`sandbox_target = $${idx++}`);
      params.push(patch.sandboxTarget);
    }
    if (patch.repoSpec !== undefined) {
      sets.push(`repo_spec = $${idx++}::jsonb`);
      params.push(JSON.stringify(patch.repoSpec));
    }
    if (patch.workspaceSnapshotKey !== undefined) {
      sets.push(`workspace_snapshot_key = $${idx++}`);
      params.push(patch.workspaceSnapshotKey);
    }
    if (patch.gitOutcome !== undefined) {
      sets.push(`git_outcome = $${idx++}::jsonb`);
      params.push(JSON.stringify(patch.gitOutcome));
    }
    if (patch.status !== undefined) {
      sets.push(`status = $${idx++}`);
      params.push(patch.status);
    }
    if (patch.inputs !== undefined) {
      sets.push(`inputs = $${idx++}::jsonb`);
      params.push(JSON.stringify(patch.inputs));
    }
    if (patch.outputs !== undefined) {
      sets.push(`outputs = $${idx++}::jsonb`);
      params.push(JSON.stringify(patch.outputs));
    }
    if (patch.usage !== undefined) {
      sets.push(`usage = $${idx++}::jsonb`);
      params.push(JSON.stringify(patch.usage));
    }
    if (patch.errorCode !== undefined) {
      sets.push(`error_code = $${idx++}`);
      params.push(patch.errorCode);
    }
    if (patch.errorMessage !== undefined) {
      sets.push(`error_message = $${idx++}`);
      params.push(patch.errorMessage);
    }
    if (patch.cancelRequestedAt !== undefined) {
      sets.push(`cancel_requested_at = $${idx++}::timestamptz`);
      params.push(patch.cancelRequestedAt);
    }
    if (patch.startedAt !== undefined) {
      sets.push(`started_at = $${idx++}::timestamptz`);
      params.push(patch.startedAt);
    }
    if (patch.finishedAt !== undefined) {
      sets.push(`finished_at = $${idx++}::timestamptz`);
      params.push(patch.finishedAt);
    }
    if (patch.status && patch.status !== "running" && patch.status !== "cancelling") {
      sets.push(`lease_owner = NULL, lease_expires_at = NULL`);
    }

    sets.push(`updated_at = $${idx++}::timestamptz`);
    params.push(patch.updatedAt ?? new Date().toISOString());
    params.push(id);
    await this.pg.query(`UPDATE runs SET ${sets.join(", ")} WHERE id = $${idx}`, params);
  }

  async listRunTree(taskId: string): Promise<RunRecord[]> {
    const res = await this.pg.query(
      `${RUN_TREE} SELECT * FROM runs WHERE id IN (SELECT id FROM tree)`,
      [taskId],
    );
    return res.rows.map(mapRunRow);
  }

  async listRunsForTask(taskId: string): Promise<RunRecord[]> {
    const res = await this.pg.query(
      `SELECT * FROM runs WHERE task_id = $1 ORDER BY started_at ASC`,
      [taskId],
    );
    return res.rows.map(mapRunRow);
  }

  async claimNextRunnableRun(
    leaseOwner: string,
    leaseTtlMs: number,
    { parentRunIds, exceptRepos = [] }: { parentRunIds?: string[]; exceptRepos?: string[] } = {},
  ): Promise<RunRecord | null> {
    const now = new Date();
    const nowIso = now.toISOString();
    const expiresIso = new Date(now.getTime() + leaseTtlMs).toISOString();

    // Compared here, because how Postgres lowers the case of a name depends on the database's locale.
    const queued =
      exceptRepos.length > 0
        ? await this.pg.query<{ source: string }>(
            "SELECT DISTINCT factory_source::text AS source FROM runs WHERE status = 'queued' AND factory_source IS NOT NULL",
          )
        : { rows: [] };
    const except = queued.rows
      .map(({ source }) => source)
      .filter((source) => {
        // Some clients save the object as text, so it may have to be read twice.
        const saved: unknown = JSON.parse(source);
        return exceptRepos.includes(getRepoKey(parseJson<FactorySource>(saved)));
      });

    const res = await this.pg.query(
      `UPDATE runs
       SET status = 'running', lease_owner = $1, lease_expires_at = $2::timestamptz, updated_at = $3::timestamptz
       WHERE id = (
         SELECT id FROM runs
         WHERE ${RUN_IS_FREE}
           AND status = 'queued'
           AND cancel_requested_at IS NULL
           AND (lease_expires_at IS NULL OR lease_expires_at <= $3::timestamptz)
           AND NOT ${parentMayBeCutOff("$4")}
           AND (factory_source IS NULL OR factory_source::text <> ALL($5::text[]))
           ${parentRunIds ? `AND parent_run_id IN (${parentRunIds.map((_, i) => `$${i + 6}`).join(", ")})` : ""}
         ORDER BY updated_at ASC
         LIMIT 1
         FOR UPDATE SKIP LOCKED
       )
       RETURNING *`,
      [
        leaseOwner,
        expiresIso,
        nowIso,
        new Date(now.getTime() + leaseTtlMs / 2).toISOString(),
        except,
        ...(parentRunIds ?? []),
      ],
    );
    return res.rows[0] ? mapRunRow(res.rows[0]) : null;
  }

  async claimRun(id: string, leaseOwner: string, leaseTtlMs: number): Promise<boolean> {
    const now = Date.now();
    const res = await this.pg.query(
      `UPDATE runs
       SET status = 'running', lease_owner = $1, lease_expires_at = $2::timestamptz, updated_at = $3::timestamptz
       WHERE id = $4 AND status = 'queued' AND cancel_requested_at IS NULL
       RETURNING id`,
      [leaseOwner, new Date(now + leaseTtlMs).toISOString(), new Date(now).toISOString(), id],
    );
    return res.rows.length > 0;
  }

  async requeueRun(id: string): Promise<void> {
    await this.pg.query(
      `UPDATE runs
       SET status = 'queued', lease_owner = NULL, lease_expires_at = NULL, cancel_requested_at = NULL,
           error_code = NULL, error_message = NULL, updated_at = $1::timestamptz
       WHERE id = $2`,
      [new Date().toISOString(), id],
    );
  }

  async claimCutOffRun(leaseOwner: string, leaseTtlMs: number, runId?: string): Promise<RunRecord | null> {
    const now = Date.now();
    const res = await this.pg.query(
      `UPDATE runs
       SET lease_owner = $1, lease_expires_at = $2::timestamptz,
           finished_at = $3::timestamptz, updated_at = $3::timestamptz
       WHERE id = (
         SELECT id FROM runs
         WHERE ${RUN_IS_FREE}
           AND status IN ('running', 'cancelling')
           AND (lease_expires_at <= $3::timestamptz OR (
             lease_expires_at IS NULL AND updated_at <= $4::timestamptz
             ${runId ? "" : "AND status = 'cancelling'"}
           ))
           AND (status = 'cancelling' OR NOT ${parentMayBeCutOff("$2")})
           ${runId ? "AND id = $5" : ""}
         ORDER BY updated_at ASC
         LIMIT 1
         FOR UPDATE SKIP LOCKED
       )
       RETURNING *`,
      [
        leaseOwner,
        new Date(now + leaseTtlMs / 2).toISOString(),
        new Date(now).toISOString(),
        new Date(now - leaseTtlMs).toISOString(),
        ...(runId ? [runId] : []),
      ],
    );
    return res.rows[0] ? mapRunRow(res.rows[0]) : null;
  }

  async restartRun(id: string, leaseOwner: string, restartedMessageId?: string): Promise<boolean> {
    const res = await this.pg.query(
      `UPDATE runs
       SET status = 'queued', lease_owner = NULL, lease_expires_at = NULL,
           restarted_message_id = COALESCE($1, restarted_message_id), updated_at = $2::timestamptz
       WHERE id = $3 AND lease_owner = $4 AND status = 'running' AND cancel_requested_at IS NULL
       RETURNING id`,
      [restartedMessageId ?? null, new Date().toISOString(), id, leaseOwner],
    );
    return res.rows.length > 0;
  }

  async renewRunLease(runId: string, leaseOwner: string, leaseTtlMs: number): Promise<boolean> {
    const now = new Date();
    const nowIso = now.toISOString();
    const expiresIso = new Date(now.getTime() + leaseTtlMs).toISOString();
    const res = await this.pg.query(
      `UPDATE runs
       SET lease_expires_at = $1::timestamptz, updated_at = $2::timestamptz
       WHERE id = $3 AND lease_owner = $4 AND status IN ('running', 'cancelling')
       RETURNING id`,
      [expiresIso, nowIso, runId, leaseOwner],
    );
    return res.rows.length > 0;
  }

  async requestRunCancel(runId: string, requestedAt: string): Promise<RunRecord | null> {
    const res = await this.pg.query(
      `UPDATE runs
       SET
         cancel_requested_at = COALESCE(cancel_requested_at, $1::timestamptz),
         status = CASE
           WHEN status = 'queued' THEN 'cancelled'
           WHEN status = 'running' THEN 'cancelling'
           ELSE status
         END,
         finished_at = CASE WHEN status = 'queued' THEN $1::timestamptz ELSE finished_at END,
         lease_owner = CASE WHEN status = 'queued' THEN NULL ELSE lease_owner END,
         lease_expires_at = CASE WHEN status = 'queued' THEN NULL ELSE lease_expires_at END,
         updated_at = $1::timestamptz
       WHERE id = $2
       RETURNING *`,
      [requestedAt, runId],
    );
    return res.rows[0] ? mapRunRow(res.rows[0]) : null;
  }

  async appendRunMessage(msg: Omit<RunMessageRecord, "id" | "seq">): Promise<RunMessageRecord> {
    const id = `msg-${randomUUID().slice(0, 8)}`;
    const res = await this.pg.query<{ seq: number }>(
      `INSERT INTO run_messages (id, run_id, seq, role, author, content, status, snapshot_key, created_at, started_at, finished_at)
       VALUES (
         $1, $2,
         COALESCE((SELECT MAX(seq) FROM run_messages WHERE run_id = $2), 0) + 1,
         $3, $4, $5, $6, $7, $8::timestamptz, $9::timestamptz, $10::timestamptz
       )
       RETURNING seq`,
      [
        id,
        msg.runId,
        msg.role,
        msg.author ?? null,
        msg.content,
        msg.status,
        msg.snapshotKey ?? null,
        msg.createdAt,
        msg.startedAt ?? null,
        msg.finishedAt ?? null,
      ],
    );
    const seq = Number(res.rows[0]?.seq ?? 1);
    return { id, seq, ...msg };
  }

  private async insertRunMessage(msg: RunMessageRecord): Promise<void> {
    await this.pg.query(
      `INSERT INTO run_messages (id, run_id, seq, role, author, content, status, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz)`,
      [msg.id, msg.runId, msg.seq, msg.role, msg.author ?? null, msg.content, msg.status, msg.createdAt],
    );
  }

  async listRunMessages(runId: string): Promise<RunMessageRecord[]> {
    const res = await this.pg.query(
      `SELECT * FROM run_messages WHERE run_id = $1 ORDER BY seq ASC`,
      [runId],
    );
    return res.rows.map(mapRunMessageRow);
  }

  async updateRunMessage(id: string, patch: Partial<RunMessageRecord>): Promise<void> {
    const sets: string[] = [];
    const params: unknown[] = [];
    let idx = 1;

    if (patch.status !== undefined) {
      sets.push(`status = $${idx++}`);
      params.push(patch.status);
    }
    if (patch.snapshotKey !== undefined) {
      sets.push(`snapshot_key = $${idx++}`);
      params.push(patch.snapshotKey);
    }
    if (patch.startedAt !== undefined) {
      sets.push(`started_at = $${idx++}::timestamptz`);
      params.push(patch.startedAt);
    }
    if (patch.finishedAt !== undefined) {
      sets.push(`finished_at = $${idx++}::timestamptz`);
      params.push(patch.finishedAt);
    }
    if (sets.length === 0) return;

    params.push(id);
    await this.pg.query(`UPDATE run_messages SET ${sets.join(", ")} WHERE id = $${idx}`, params);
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
  ): Promise<boolean> {
    return this.pg.transaction(async (pg) => {
      // Locked first, as everywhere else that changes both.
      await pg.query(
        `SELECT id FROM tasks WHERE id = (SELECT task_id FROM gates WHERE id = $1) FOR UPDATE`,
        [id],
      );
      const gate = await pg.query(
        `UPDATE gates
         SET status = 'answered', response_answer = $1, response_note = $2, answered_by = $3, answered_at = $4::timestamptz
         WHERE id = $5 AND status = 'open'
         RETURNING task_id`,
        [
          answer.responseAnswer,
          answer.responseNote ?? null,
          answer.answeredBy ?? null,
          answer.answeredAt,
          id,
        ],
      );
      if (gate.rows.length === 0) return false;
      await pg.query(
        `UPDATE tasks SET status = 'running', updated_at = $1::timestamptz
         WHERE id = $2 AND status = 'waiting_on_gate'`,
        [answer.answeredAt, gate.rows[0]!.task_id],
      );
      return true;
    });
  }

  async appendEvent(event: Omit<EventRecord, "id" | "seq">): Promise<EventRecord> {
    const id = randomUUID();
    const seqExpr = event.taskId
      ? `COALESCE((SELECT MAX(seq) FROM events WHERE task_id = $2), 0) + 1`
      : `COALESCE((SELECT MAX(seq) FROM events WHERE run_id = $3), 0) + 1`;

    const res = await this.pg.query<{ seq: number }>(
      `INSERT INTO events (id, task_id, run_id, stage_name, seq, kind, payload, ts)
       VALUES ($1, $2, $3, $4, ${seqExpr}, $5, $6::jsonb, $7::timestamptz)
       RETURNING seq`,
      [
        id,
        event.taskId ?? null,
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
        JSON.stringify({
          ...(event.taskId ? { taskId: event.taskId } : {}),
          ...(event.runId ? { runId: event.runId } : {}),
          seq,
          kind: event.event.kind,
        }),
      ]);
    }
    return record;
  }

  async listEvents(filter: {
    taskId?: string;
    runId?: string;
    stageName?: string;
    afterSeq?: number;
  }): Promise<EventRecord[]> {
    const conds: string[] = [];
    const params: unknown[] = [];
    let idx = 1;

    if (filter.taskId) {
      conds.push(`task_id = $${idx++}`);
      params.push(filter.taskId);
    }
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

    const whereClause = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    const res = await this.pg.query(
      `SELECT * FROM events ${whereClause} ORDER BY seq ASC`,
      params,
    );

    return res.rows.map((row) => ({
      id: String(row.id),
      ...(row.task_id ? { taskId: String(row.task_id) } : {}),
      ...(row.run_id ? { runId: String(row.run_id) } : {}),
      ...(row.stage_name ? { stageName: String(row.stage_name) } : {}),
      seq: Number(row.seq),
      event: parseJson<NormalizedEvent>(row.payload),
      ts: asIso(row.ts),
    }));
  }

  async saveScore(score: ScoreRecord): Promise<void> {
    await this.pg.query(
      `WITH answered AS (DELETE FROM missing_scores WHERE target_id = COALESCE($3, $2) AND scorer_name = $5)
       INSERT INTO scores (id, task_id, run_id, stage_name, scorer_name, label, score, passed, rationale, model_used, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::timestamptz)`,
      [
        score.id,
        score.taskId ?? null,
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

  async saveMissingScore(missing: MissingScoreRecord): Promise<void> {
    await this.pg.query(
      `INSERT INTO missing_scores (target_id, scorer_name, task_id, run_id, stage_name, model, reason, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz)
       ON CONFLICT (target_id, scorer_name) DO UPDATE SET
         task_id = excluded.task_id, stage_name = excluded.stage_name, model = excluded.model,
         reason = excluded.reason, created_at = excluded.created_at`,
      [
        missing.runId ?? missing.taskId ?? "",
        missing.scorerName,
        missing.taskId ?? null,
        missing.runId ?? null,
        missing.stageName ?? null,
        missing.model ?? null,
        missing.reason,
        missing.createdAt,
      ],
    );
  }

  async listMissingScores(filter: { taskId: string } | { runId: string }): Promise<MissingScoreRecord[]> {
    const [column, id] = "taskId" in filter ? ["task_id", filter.taskId] : ["run_id", filter.runId];
    const res = await this.pg.query(`SELECT * FROM missing_scores WHERE ${column} = $1 ORDER BY created_at ASC`, [id]);
    return res.rows.map((row) => ({
      ...(row.task_id ? { taskId: String(row.task_id) } : {}),
      ...(row.run_id ? { runId: String(row.run_id) } : {}),
      ...(row.stage_name ? { stageName: String(row.stage_name) } : {}),
      scorerName: String(row.scorer_name),
      ...(row.model ? { model: String(row.model) } : {}),
      reason: String(row.reason),
      createdAt: asIso(row.created_at),
    }));
  }

  async listScoresForTask(taskId: string): Promise<ScoreRecord[]> {
    const res = await this.pg.query(
      `SELECT * FROM scores WHERE task_id = $1 ORDER BY created_at ASC`,
      [taskId],
    );
    return res.rows.map((row) => ({
      id: String(row.id),
      ...(row.task_id ? { taskId: String(row.task_id) } : {}),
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

  async listScoresForRun(runId: string): Promise<ScoreRecord[]> {
    const res = await this.pg.query(
      `SELECT * FROM scores WHERE run_id = $1 ORDER BY created_at ASC`,
      [runId],
    );
    return res.rows.map((row) => ({
      id: String(row.id),
      ...(row.task_id ? { taskId: String(row.task_id) } : {}),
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

  async postMailboxMessage(msg: Omit<RunMailboxMessage, "id">): Promise<RunMailboxMessage> {
    const id = `mbx-${randomUUID().slice(0, 8)}`;
    await this.pg.query(
      `INSERT INTO run_mailbox (id, from_run_id, to_run_id, kind, body, read_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7::timestamptz)`,
      [id, msg.fromRunId, msg.toRunId, msg.kind, msg.body, msg.readAt ?? null, msg.createdAt],
    );
    return { id, ...msg };
  }

  async listMailboxMessages(runId: string): Promise<RunMailboxMessage[]> {
    const res = await this.pg.query(
      `SELECT * FROM run_mailbox WHERE to_run_id = $1 OR from_run_id = $1 ORDER BY created_at ASC`,
      [runId],
    );
    return res.rows.map((row) => ({
      id: String(row.id),
      fromRunId: String(row.from_run_id),
      toRunId: String(row.to_run_id),
      kind: String(row.kind) as RunMailboxKind,
      body: String(row.body),
      ...(row.read_at ? { readAt: asIso(row.read_at) } : {}),
      createdAt: asIso(row.created_at),
    }));
  }

  async markMailboxRead(id: string, readAt: string): Promise<void> {
    await this.pg.query(
      `UPDATE run_mailbox SET read_at = $1::timestamptz WHERE id = $2`,
      [readAt, id],
    );
  }

  async createBenchmarkRun(run: BenchmarkRunRecord): Promise<void> {
    await this.pg.query(
      `INSERT INTO benchmark_runs (id, suite_slug, suite_name, factory_name, status, created_at, finished_at)
       VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7::timestamptz)`,
      [
        run.id,
        run.suiteSlug,
        run.suiteName,
        run.factoryName,
        run.status,
        run.createdAt,
        run.finishedAt ?? null,
      ],
    );
  }

  async updateBenchmarkRun(id: string, patch: Partial<BenchmarkRunRecord>): Promise<void> {
    const sets: string[] = [];
    const params: unknown[] = [];
    let idx = 1;
    if (patch.status !== undefined) {
      sets.push(`status = $${idx++}`);
      params.push(patch.status);
    }
    if (patch.finishedAt !== undefined) {
      sets.push(`finished_at = $${idx++}::timestamptz`);
      params.push(patch.finishedAt);
    }
    if (sets.length === 0) return;
    params.push(id);
    await this.pg.query(`UPDATE benchmark_runs SET ${sets.join(", ")} WHERE id = $${idx}`, params);
  }

  async getBenchmarkRun(id: string): Promise<BenchmarkRunRecord | null> {
    const res = await this.pg.query(`SELECT * FROM benchmark_runs WHERE id = $1 LIMIT 1`, [id]);
    const row = res.rows[0];
    if (!row) return null;
    return {
      id: String(row.id),
      suiteSlug: String(row.suite_slug),
      suiteName: String(row.suite_name),
      factoryName: String(row.factory_name),
      status: String(row.status) as BenchmarkRunStatus,
      createdAt: asIso(row.created_at),
      ...(row.finished_at ? { finishedAt: asIso(row.finished_at) } : {}),
    };
  }

  async listBenchmarkRuns(limit = 50): Promise<BenchmarkRunRecord[]> {
    const res = await this.pg.query(
      `SELECT * FROM benchmark_runs ORDER BY created_at DESC LIMIT $1`,
      [limit],
    );
    return res.rows.map((row) => ({
      id: String(row.id),
      suiteSlug: String(row.suite_slug),
      suiteName: String(row.suite_name),
      factoryName: String(row.factory_name),
      status: String(row.status) as BenchmarkRunStatus,
      createdAt: asIso(row.created_at),
      ...(row.finished_at ? { finishedAt: asIso(row.finished_at) } : {}),
    }));
  }

  async saveBenchmarkTrial(trial: BenchmarkTrialRecord): Promise<void> {
    await this.pg.query(
      `INSERT INTO benchmark_trials
       (id, benchmark_run_id, suite_slug, config_name, task_slug, run_id, status, score, passed, is_scored, rationale, duration_ms, usage, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14::timestamptz)`,
      [
        trial.id,
        trial.benchmarkRunId,
        trial.suiteSlug,
        trial.configName,
        trial.taskSlug,
        trial.runId ?? null,
        trial.status,
        trial.score ?? 0,
        trial.passed ?? false,
        trial.score !== null,
        trial.rationale,
        trial.durationMs,
        trial.usage ? JSON.stringify(trial.usage) : null,
        trial.createdAt,
      ],
    );
  }

  async listBenchmarkTrials(benchmarkRunId: string): Promise<BenchmarkTrialRecord[]> {
    const res = await this.pg.query(
      `SELECT * FROM benchmark_trials WHERE benchmark_run_id = $1 ORDER BY created_at ASC`,
      [benchmarkRunId],
    );
    return res.rows.map((row) => ({
      id: String(row.id),
      benchmarkRunId: String(row.benchmark_run_id),
      suiteSlug: String(row.suite_slug),
      configName: String(row.config_name),
      taskSlug: String(row.task_slug),
      ...(row.run_id ? { runId: String(row.run_id) } : {}),
      status: String(row.status) as "succeeded" | "failed",
      score: row.is_scored ? Number(row.score) : null,
      passed: row.is_scored ? Boolean(row.passed) : null,
      rationale: String(row.rationale),
      durationMs: Number(row.duration_ms),
      ...(row.usage ? { usage: parseJson<UsageMetrics>(row.usage) } : {}),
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

  async getSetting(name: string): Promise<string | null> {
    const res = await this.pg.query(`SELECT value FROM settings WHERE name = $1`, [name]);
    return res.rows[0] ? String(res.rows[0].value) : null;
  }

  async saveSettingOnce(name: string, value: string): Promise<string> {
    await this.pg.query(
      `INSERT INTO settings (name, value) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING`,
      [name, value],
    );
    return (await this.getSetting(name))!;
  }

  async addRepoSpending(repo: string, day: string, costUsd: number): Promise<number> {
    const res = await this.pg.query(
      `INSERT INTO repo_spending (repo, day, cost_usd) VALUES ($1, $2, $3)
       ON CONFLICT (repo, day) DO UPDATE SET cost_usd = repo_spending.cost_usd + excluded.cost_usd
       RETURNING cost_usd`,
      [repo, day, costUsd],
    );
    return Number(res.rows[0]!.cost_usd);
  }

  async addServerModelUsage(
    workId: string,
    { tokens, costUsd }: { tokens: number; costUsd: number },
  ): Promise<{ tokens: number; costUsd: number }> {
    const res = await this.pg.query(
      `INSERT INTO server_model_usage (work_id, tokens, cost_usd) VALUES ($1, $2, $3)
       ON CONFLICT (work_id) DO UPDATE SET
         tokens = server_model_usage.tokens + excluded.tokens,
         cost_usd = server_model_usage.cost_usd + excluded.cost_usd
       RETURNING tokens, cost_usd`,
      [workId, tokens, costUsd],
    );
    const row = res.rows[0]!;
    return { tokens: Number(row.tokens), costUsd: Number(row.cost_usd) };
  }

  async listWebhookDeliveries(limit = 50): Promise<WebhookDeliveryRecord[]> {
    const res = await this.pg.query(
      `SELECT webhook_name, delivery_id, received_at
       FROM webhook_deliveries
       ORDER BY received_at DESC
       LIMIT $1`,
      [limit],
    );
    return res.rows.map((row) => ({
      webhookName: String(row.webhook_name),
      deliveryId: String(row.delivery_id),
      receivedAt: asIso(row.received_at),
    }));
  }

  async close(): Promise<void> {
    await this.pg.close?.();
  }
}
