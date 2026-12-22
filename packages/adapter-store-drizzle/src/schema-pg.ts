import {
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

/**
 * PostgreSQL Drizzle schema matching schema-sqlite.ts for cloud deployments
 * (e.g. Azure Database for PostgreSQL + multi-replica Azure Container Apps).
 */
export const pgFactorySnapshots = pgTable("factory_snapshots", {
  id: text("id").primaryKey(),
  factoryName: text("factory_name").notNull(),
  gitSha: text("git_sha"),
  compiledIr: jsonb("compiled_ir").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const pgTasks = pgTable(
  "tasks",
  {
    id: text("id").primaryKey(),
    snapshotId: text("snapshot_id")
      .notNull()
      .references(() => pgFactorySnapshots.id),
    triggerSource: text("trigger_source").notNull(),
    triggerPayload: jsonb("trigger_payload"),
    prompt: text("prompt").notNull(),
    status: text("status").notNull(),
    scopeStack: jsonb("scope_stack").notNull(),
    leaseOwner: text("lease_owner"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("pg_idx_tasks_status_updated").on(t.status, t.updatedAt)],
);

export const pgRuns = pgTable(
  "runs",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => pgTasks.id),
    parentRunId: text("parent_run_id"),
    scopePath: jsonb("scope_path").notNull(),
    stageName: text("stage_name"),
    workerName: text("worker_name").notNull(),
    harnessType: text("harness_type").notNull(),
    harnessSessionId: text("harness_session_id"),
    sandboxTarget: text("sandbox_target"),
    status: text("status").notNull(),
    inputs: jsonb("inputs"),
    outputs: jsonb("outputs"),
    usage: jsonb("usage"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [index("pg_idx_runs_task").on(t.taskId)],
);

export const pgGates = pgTable(
  "gates",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => pgTasks.id),
    runId: text("run_id")
      .notNull()
      .references(() => pgRuns.id),
    stageName: text("stage_name").notNull(),
    gateName: text("gate_name").notNull(),
    prompt: text("prompt").notNull(),
    expectedOutputs: text("expected_outputs").notNull(),
    status: text("status").notNull(),
    responseAnswer: text("response_answer"),
    responseNote: text("response_note"),
    answeredBy: text("answered_by"),
    checkpointKey: text("checkpoint_key"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    answeredAt: timestamp("answered_at", { withTimezone: true }),
  },
  (t) => [index("pg_idx_gates_status").on(t.status), index("pg_idx_gates_task").on(t.taskId)],
);

export const pgEvents = pgTable(
  "events",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => pgTasks.id),
    runId: text("run_id"),
    stageName: text("stage_name"),
    seq: integer("seq").notNull(),
    kind: text("kind").notNull(),
    payload: jsonb("payload").notNull(),
    ts: timestamp("ts", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("pg_idx_events_task_seq").on(t.taskId, t.seq)],
);

export const pgScores = pgTable(
  "scores",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => pgTasks.id),
    runId: text("run_id"),
    stageName: text("stage_name"),
    scorerName: text("scorer_name").notNull(),
    label: text("label").notNull(),
    score: doublePrecision("score").notNull(),
    passed: boolean("passed").notNull(),
    rationale: text("rationale").notNull(),
    modelUsed: text("model_used"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("pg_idx_scores_task").on(t.taskId)],
);

export const pgWebhookDeliveries = pgTable(
  "webhook_deliveries",
  {
    webhookName: text("webhook_name").notNull(),
    deliveryId: text("delivery_id").notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.webhookName, t.deliveryId] })],
);
