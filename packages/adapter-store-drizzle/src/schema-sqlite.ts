import { index, integer, primaryKey, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const factorySnapshots = sqliteTable("factory_snapshots", {
  id: text("id").primaryKey(),
  factoryName: text("factory_name").notNull(),
  gitSha: text("git_sha"),
  compiledIrJson: text("compiled_ir_json").notNull(),
  createdAt: text("created_at").notNull(),
});

export const tasks = sqliteTable(
  "tasks",
  {
    id: text("id").primaryKey(),
    snapshotId: text("snapshot_id")
      .notNull()
      .references(() => factorySnapshots.id),
    triggerSource: text("trigger_source").notNull(),
    triggerPayloadJson: text("trigger_payload_json"),
    prompt: text("prompt").notNull(),
    status: text("status").notNull(),
    scopeStackJson: text("scope_stack_json").notNull(),
    leaseOwner: text("lease_owner"),
    leaseExpiresAt: text("lease_expires_at"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [index("idx_tasks_status_updated").on(t.status, t.updatedAt)],
);

export const runs = sqliteTable(
  "runs",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id),
    parentRunId: text("parent_run_id"),
    scopePathJson: text("scope_path_json").notNull(),
    stageName: text("stage_name"),
    workerName: text("worker_name").notNull(),
    harnessType: text("harness_type").notNull(),
    harnessSessionId: text("harness_session_id"),
    sandboxTarget: text("sandbox_target"),
    status: text("status").notNull(),
    inputsJson: text("inputs_json"),
    outputsJson: text("outputs_json"),
    usageJson: text("usage_json"),
    startedAt: text("started_at").notNull(),
    finishedAt: text("finished_at"),
  },
  (t) => [index("idx_runs_task").on(t.taskId)],
);

export const gates = sqliteTable(
  "gates",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id),
    stageName: text("stage_name").notNull(),
    gateName: text("gate_name").notNull(),
    prompt: text("prompt").notNull(),
    expectedOutputs: text("expected_outputs").notNull(),
    status: text("status").notNull(),
    responseAnswer: text("response_answer"),
    responseNote: text("response_note"),
    answeredBy: text("answered_by"),
    checkpointKey: text("checkpoint_key"),
    createdAt: text("created_at").notNull(),
    answeredAt: text("answered_at"),
  },
  (t) => [index("idx_gates_status").on(t.status), index("idx_gates_task").on(t.taskId)],
);

export const events = sqliteTable(
  "events",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id),
    runId: text("run_id"),
    stageName: text("stage_name"),
    seq: integer("seq").notNull(),
    kind: text("kind").notNull(),
    payloadJson: text("payload_json").notNull(),
    ts: text("ts").notNull(),
  },
  (t) => [index("idx_events_task_seq").on(t.taskId, t.seq)],
);

export const scores = sqliteTable(
  "scores",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id),
    runId: text("run_id"),
    stageName: text("stage_name"),
    scorerName: text("scorer_name").notNull(),
    label: text("label").notNull(),
    score: real("score").notNull(),
    passed: integer("passed").notNull(),
    rationale: text("rationale").notNull(),
    modelUsed: text("model_used"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [index("idx_scores_task").on(t.taskId)],
);

export const webhookDeliveries = sqliteTable(
  "webhook_deliveries",
  {
    webhookName: text("webhook_name").notNull(),
    deliveryId: text("delivery_id").notNull(),
    receivedAt: text("received_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.webhookName, t.deliveryId] })],
);
