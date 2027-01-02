import {
  type AnyPgColumn,
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

/**
 * PostgreSQL Drizzle schema matching schema-sqlite.ts for cloud deployments
 * (e.g. Azure Database for PostgreSQL + multi-replica Azure Container Apps).
 */
export const pgFactories = pgTable(
  "factories",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    goal: text("goal"),
    instructions: text("instructions"),
    definitionMode: text("definition_mode").notNull().default("auto"),
    definitionName: text("definition_name"),
    definitionSourceJson: text("definition_source_json"),
    organizationId: text("organization_id"),
    teamId: text("team_id"),
    ownerUserId: text("owner_user_id"),
    kind: text("kind").notNull().default("shared"),
    reposJson: text("repos_json").notNull().default("[]"),
    status: text("status").notNull().default("active"),
    version: integer("version").notNull().default(0),
    leaseOwner: text("lease_owner"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    lastWakeAt: timestamp("last_wake_at", { withTimezone: true }),
    wakeCountWindow: integer("wake_count_window").notNull().default(0),
    wakeWindowStartedAt: timestamp("wake_window_started_at", { withTimezone: true }),
    sessionSummary: text("session_summary"),
    nextTaskSeq: integer("next_task_seq").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("idx_factories_status_updated").on(t.status, t.updatedAt)],
);

export const pgTasks = pgTable(
  "tasks",
  {
    id: text("id").primaryKey(),
    factoryId: text("factory_id")
      .notNull()
      .references(() => pgFactories.id, { onDelete: "cascade" }),
    taskKey: text("task_key").notNull(),
    parentTaskId: text("parent_task_id").references((): AnyPgColumn => pgTasks.id, {
      onDelete: "set null",
    }),
    title: text("title").notNull(),
    description: text("description"),
    status: text("status").notNull().default("queued"),
    priority: text("priority").notNull().default("medium"),
    tagsJson: text("tags_json").notNull().default("[]"),
    notes: text("notes"),
    attachmentsJson: text("attachments_json").notNull().default("[]"),
    linkedRunIdsJson: text("linked_run_ids_json").notNull().default("[]"),
    prRefsJson: text("pr_refs_json").notNull().default("[]"),
    factoryResolution: jsonb("factory_resolution"),
    version: integer("version").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("idx_tasks_factory_key_uniq").on(t.factoryId, t.taskKey),
    index("idx_tasks_factory_status_updated").on(t.factoryId, t.status, t.updatedAt),
    index("idx_tasks_factory_parent").on(t.factoryId, t.parentTaskId),
  ],
);

export const pgLibraryDocuments = pgTable(
  "library_documents",
  {
    id: text("id").primaryKey(),
    factoryId: text("factory_id")
      .notNull()
      .references(() => pgFactories.id, { onDelete: "cascade" }),
    path: text("path").notNull(),
    contentType: text("content_type").notNull(),
    blobKey: text("blob_key").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    version: integer("version").notNull().default(1),
    etag: text("etag").notNull(),
    authorKind: text("author_kind").notNull(),
    authorRunId: text("author_run_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("idx_library_documents_factory_path_uniq").on(t.factoryId, t.path),
    index("idx_library_documents_factory_path").on(t.factoryId, t.path),
  ],
);

export const pgLibraryDocumentRevisions = pgTable(
  "library_document_revisions",
  {
    id: text("id").primaryKey(),
    documentId: text("document_id")
      .notNull()
      .references(() => pgLibraryDocuments.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    blobKey: text("blob_key").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    authorKind: text("author_kind").notNull(),
    authorRunId: text("author_run_id"),
    summary: text("summary"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("idx_library_doc_revisions_doc_ver_uniq").on(t.documentId, t.version),
    index("idx_library_doc_revisions_doc_ver").on(t.documentId, t.version),
  ],
);

export const pgFactoryMessages = pgTable(
  "factory_messages",
  {
    id: text("id").primaryKey(),
    factoryId: text("factory_id")
      .notNull()
      .references(() => pgFactories.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    role: text("role").notNull(),
    content: text("content").notNull(),
    attachmentsJson: text("attachments_json").notNull().default("[]"),
    userId: text("user_id"),
    toolCallsJson: text("tool_calls_json"),
    triggerEventIdsJson: text("trigger_event_ids_json"),
    usageJson: text("usage_json"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("idx_factory_messages_factory_seq_uniq").on(t.factoryId, t.seq),
    index("idx_factory_messages_factory_seq").on(t.factoryId, t.seq),
  ],
);

export const pgCoordinatorEvents = pgTable(
  "coordinator_events",
  {
    id: text("id").primaryKey(),
    factoryId: text("factory_id")
      .notNull()
      .references(() => pgFactories.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    dedupeKey: text("dedupe_key"),
    userId: text("user_id"),
    payloadJson: text("payload_json").notNull(),
    status: text("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    availableAt: timestamp("available_at", { withTimezone: true }).notNull().defaultNow(),
    errorMessage: text("error_message"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    processedAt: timestamp("processed_at", { withTimezone: true }),
  },
  (t) => [
    index("idx_coord_events_factory_status_avail").on(t.factoryId, t.status, t.availableAt),
    uniqueIndex("idx_coord_events_dedupe")
      .on(t.factoryId, t.dedupeKey)
      .where(sql`${t.dedupeKey} IS NOT NULL`),
  ],
);

export const pgFactoryUserContext = pgTable(
  "factory_user_context",
  {
    factoryId: text("factory_id")
      .notNull()
      .references(() => pgFactories.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    preferencesJson: jsonb("preferences_json").notNull().default(sql`'{}'::jsonb`),
    sessionSummary: text("session_summary"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("idx_factory_user_context_factory_user_uniq").on(t.factoryId, t.userId),
    index("idx_factory_user_context_factory_user").on(t.factoryId, t.userId),
  ],
);

export const pgFactorySnapshots = pgTable("factory_snapshots", {
  id: text("id").primaryKey(),
  factoryName: text("factory_name").notNull(),
  gitSha: text("git_sha"),
  compiledIr: jsonb("compiled_ir").notNull(),
  files: jsonb("files"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const pgBlueprintRuns = pgTable(
  "blueprint_runs",
  {
    id: text("id").primaryKey(),
    snapshotId: text("snapshot_id")
      .notNull()
      .references(() => pgFactorySnapshots.id),
    factoryId: text("factory_id").references(() => pgFactories.id, { onDelete: "set null" }),
    triggerSource: text("trigger_source").notNull(),
    triggerPayload: jsonb("trigger_payload"),
    prompt: text("prompt").notNull(),
    attachmentsJson: text("attachments_json").notNull().default("[]"),
    status: text("status").notNull(),
    scopeStack: jsonb("scope_stack").notNull(),
    errorMessage: text("error_message"),
    version: integer("version").notNull().default(0),
    budget: jsonb("budget"),
    definitionSource: jsonb("definition_source"),
    factoryResolution: jsonb("factory_resolution"),
    retriedAt: timestamp("retried_at", { withTimezone: true }),
    taskCreationOwner: text("task_creation_owner"),
    leaseOwner: text("lease_owner"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("pg_idx_blueprint_runs_status_updated").on(t.status, t.updatedAt),
    index("idx_blueprint_runs_factory").on(t.factoryId, t.updatedAt),
  ],
);

export const pgBlueprintRunSessions = pgTable(
  "blueprint_run_sessions",
  {
    id: text("id").primaryKey(),
    blueprintRunId: text("blueprint_run_id")
      .notNull()
      .references(() => pgBlueprintRuns.id),
    workerName: text("worker_name").notNull(),
    isRoot: boolean("is_root").notNull().default(false),
    parentSessionId: text("parent_session_id"),
    scopePath: jsonb("scope_path").notNull().default([]),
    primaryRunId: text("primary_run_id"),
    harnessSessionId: text("harness_session_id"),
    latestSnapshotKey: text("latest_snapshot_key"),
    latestRunId: text("latest_run_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("idx_blueprint_run_sessions_run").on(t.blueprintRunId),
    index("idx_blueprint_run_sessions_worker").on(t.blueprintRunId, t.workerName),
  ],
);

export const pgRuns = pgTable(
  "runs",
  {
    id: text("id").primaryKey(),
    blueprintRunId: text("blueprint_run_id").references(() => pgBlueprintRuns.id),
    factoryId: text("factory_id").references(() => pgFactories.id, { onDelete: "set null" }),
    parentRunId: text("parent_run_id"),
    sessionId: text("session_id"),
    scopePath: jsonb("scope_path").notNull(),
    stageName: text("stage_name"),
    title: text("title"),
    triggerSource: text("trigger_source").notNull().default("blueprint"),
    externalRef: text("external_ref"),
    definitionName: text("definition_name"),
    factorySnapshotId: text("factory_snapshot_id"),
    definitionSource: jsonb("definition_source"),
    factoryResolution: jsonb("factory_resolution"),
    workerName: text("worker_name").notNull(),
    harnessType: text("harness_type").notNull(),
    model: text("model"),
    reportedModel: text("reported_model"),
    reasoningLevel: text("reasoning_level"),
    runnerName: text("runner_name"),
    harnessSessionId: text("harness_session_id"),
    sandboxTarget: text("sandbox_target"),
    repoSpec: jsonb("repo_spec"),
    workspaceSnapshotKey: text("workspace_snapshot_key"),
    gitOutcome: jsonb("git_outcome"),
    status: text("status").notNull(),
    inputs: jsonb("inputs"),
    outputs: jsonb("outputs"),
    usage: jsonb("usage"),
    leaseOwner: text("lease_owner"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    cancelRequestedAt: timestamp("cancel_requested_at", { withTimezone: true }),
    restartedMessageId: text("restarted_message_id"),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("pg_idx_runs_blueprint_run").on(t.blueprintRunId),
    index("pg_idx_runs_status_updated").on(t.status, t.updatedAt),
    index("pg_idx_runs_parent").on(t.parentRunId),
    index("idx_runs_session").on(t.sessionId),
    index("idx_runs_factory").on(t.factoryId, t.updatedAt),
  ],
);

export const pgRunMessages = pgTable(
  "run_messages",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => pgRuns.id),
    seq: integer("seq").notNull(),
    role: text("role").notNull(),
    author: text("author"),
    content: text("content").notNull(),
    attachmentsJson: text("attachments_json").notNull().default("[]"),
    status: text("status").notNull(),
    snapshotKey: text("snapshot_key"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [index("pg_idx_run_messages_run_seq").on(t.runId, t.seq)],
);

export const pgGates = pgTable(
  "gates",
  {
    id: text("id").primaryKey(),
    blueprintRunId: text("blueprint_run_id")
      .notNull()
      .references(() => pgBlueprintRuns.id),
    runId: text("run_id")
      .notNull()
      .references(() => pgRuns.id),
    stageName: text("stage_name").notNull(),
    gateName: text("gate_name").notNull(),
    kind: text("kind"),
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
  (t) => [
    index("pg_idx_gates_status").on(t.status),
    index("pg_idx_gates_blueprint_run").on(t.blueprintRunId),
  ],
);

export const pgUserQuestions = pgTable(
  "user_questions",
  {
    id: text("id").primaryKey(),
    runId: text("run_id"),
    blueprintRunId: text("blueprint_run_id"),
    factoryId: text("factory_id"),
    userId: text("user_id"),
    questionsJson: jsonb("questions_json").notNull(),
    status: text("status").notNull().default("open"),
    answersJson: jsonb("answers_json"),
    answeredBy: text("answered_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    answeredAt: timestamp("answered_at", { withTimezone: true }),
  },
  (t) => [
    index("pg_idx_user_questions_status").on(t.status),
    index("pg_idx_user_questions_run").on(t.runId),
    index("pg_idx_user_questions_blueprint_run").on(t.blueprintRunId),
    index("pg_idx_user_questions_factory").on(t.factoryId),
  ],
);

export const pgEvents = pgTable(
  "events",
  {
    id: text("id").primaryKey(),
    blueprintRunId: text("blueprint_run_id").references(() => pgBlueprintRuns.id),
    runId: text("run_id"),
    stageName: text("stage_name"),
    seq: integer("seq").notNull(),
    kind: text("kind").notNull(),
    payload: jsonb("payload").notNull(),
    ts: timestamp("ts", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("pg_idx_events_blueprint_run_seq").on(t.blueprintRunId, t.seq),
    index("pg_idx_events_run_seq").on(t.runId, t.seq),
  ],
);

export const pgScores = pgTable(
  "scores",
  {
    id: text("id").primaryKey(),
    blueprintRunId: text("blueprint_run_id").references(() => pgBlueprintRuns.id),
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
  (t) => [
    index("pg_idx_scores_blueprint_run").on(t.blueprintRunId),
    index("pg_idx_scores_run").on(t.runId),
  ],
);

export const pgMissingScores = pgTable(
  "missing_scores",
  {
    /** The run, or the Blueprint Run if the scorer looks at the whole Blueprint Run. */
    targetId: text("target_id").notNull(),
    scorerName: text("scorer_name").notNull(),
    blueprintRunId: text("blueprint_run_id").references(() => pgBlueprintRuns.id),
    runId: text("run_id"),
    stageName: text("stage_name"),
    model: text("model"),
    reason: text("reason").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.targetId, t.scorerName] }),
    index("pg_idx_missing_scores_blueprint_run").on(t.blueprintRunId),
  ],
);

export const pgRunMailbox = pgTable(
  "run_mailbox",
  {
    id: text("id").primaryKey(),
    fromRunId: text("from_run_id").notNull(),
    toRunId: text("to_run_id").notNull(),
    kind: text("kind").notNull(),
    body: text("body").notNull(),
    readAt: timestamp("read_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("pg_idx_run_mailbox_to").on(t.toRunId), index("pg_idx_run_mailbox_from").on(t.fromRunId)],
);

export const pgBenchmarkRuns = pgTable(
  "benchmark_runs",
  {
    id: text("id").primaryKey(),
    suiteSlug: text("suite_slug").notNull(),
    suiteName: text("suite_name").notNull(),
    factoryName: text("factory_name").notNull(),
    status: text("status").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [index("pg_idx_benchmark_runs_suite").on(t.suiteSlug, t.createdAt)],
);

export const pgBenchmarkTrials = pgTable(
  "benchmark_trials",
  {
    id: text("id").primaryKey(),
    benchmarkRunId: text("benchmark_run_id")
      .notNull()
      .references(() => pgBenchmarkRuns.id),
    suiteSlug: text("suite_slug").notNull(),
    configName: text("config_name").notNull(),
    taskSlug: text("task_slug").notNull(),
    runId: text("run_id"),
    status: text("status").notNull(),
    score: doublePrecision("score").notNull(),
    passed: boolean("passed").notNull(),
    /** False if the model gave no answer. `score` and `passed` mean nothing then. */
    isScored: boolean("is_scored").notNull().default(true),
    rationale: text("rationale").notNull(),
    durationMs: integer("duration_ms").notNull(),
    usage: jsonb("usage"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("pg_idx_benchmark_trials_run").on(t.benchmarkRunId)],
);

export const pgSettings = pgTable("settings", {
  name: text("name").primaryKey(),
  value: text("value").notNull(),
});

export const pgBudgetSettings = pgTable("budget_settings", {
  id: text("id").primaryKey(),
  payloadJson: jsonb("payload_json").notNull(),
  version: integer("version").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  updatedBy: text("updated_by"),
});

export const pgWebhookDeliveries = pgTable(
  "webhook_deliveries",
  {
    webhookName: text("webhook_name").notNull(),
    deliveryId: text("delivery_id").notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.webhookName, t.deliveryId] })],
);

export const pgIdempotencyKeys = pgTable(
  "idempotency_keys",
  {
    principal: text("principal").notNull(),
    keyHash: text("key_hash").notNull(),
    method: text("method").notNull(),
    path: text("path").notNull(),
    requestHash: text("request_hash").notNull(),
    responseStatus: integer("response_status").notNull(),
    responseBody: text("response_body").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.principal, t.keyHash] }),
    index("idx_idempotency_keys_expires").on(t.expiresAt),
  ],
);

// ---------------------------------------------------------------------------
// Better Auth accounts, invitations and personal API keys
// ---------------------------------------------------------------------------

export const pgAuthUsers = pgTable("auth_users", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").notNull().default(false),
  image: text("image"),
  role: text("role").notNull().default("member"),
  disabled: boolean("disabled").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const pgAuthSessions = pgTable(
  "auth_sessions",
  {
    id: text("id").primaryKey(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    token: text("token").notNull().unique(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => pgAuthUsers.id, { onDelete: "cascade" }),
  },
  (t) => [index("idx_auth_sessions_user").on(t.userId)],
);

export const pgAuthAccounts = pgTable(
  "auth_accounts",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => pgAuthUsers.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
    scope: text("scope"),
    password: text("password"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("idx_auth_accounts_user").on(t.userId)],
);

export const pgAuthVerifications = pgTable(
  "auth_verifications",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("idx_auth_verifications_identifier").on(t.identifier)],
);

export const pgAuthInvitations = pgTable(
  "auth_invitations",
  {
    id: text("id").primaryKey(),
    email: text("email").notNull(),
    role: text("role").notNull().default("member"),
    tokenHash: text("token_hash").notNull().unique(),
    invitedBy: text("invited_by"),
    expiresAt: text("expires_at"),
    acceptedAt: text("accepted_at"),
    acceptedBy: text("accepted_by"),
    revokedAt: text("revoked_at"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [index("idx_auth_invitations_email").on(t.email)],
);

export const pgPersonalApiKeys = pgTable(
  "personal_api_keys",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => pgAuthUsers.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    keyHash: text("key_hash").notNull().unique(),
    keyPrefix: text("key_prefix").notNull(),
    createdAt: text("created_at").notNull(),
    lastUsedAt: text("last_used_at"),
    revokedAt: text("revoked_at"),
    expiresAt: text("expires_at"),
  },
  (t) => [index("idx_personal_api_keys_user").on(t.userId)],
);

export const pgOrganizations = pgTable("organizations", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  slug: text("slug"),
  createdBy: text("created_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const pgOrganizationMembers = pgTable(
  "organization_members",
  {
    organizationId: text("organization_id")
      .notNull()
      .references(() => pgOrganizations.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    role: text("role").notNull().default("member"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.userId] }),
    index("idx_organization_members_user").on(t.userId),
  ],
);

export const pgTeams = pgTable(
  "teams",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => pgOrganizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("idx_teams_organization").on(t.organizationId)],
);

export const pgTeamMembers = pgTable(
  "team_members",
  {
    teamId: text("team_id")
      .notNull()
      .references(() => pgTeams.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    role: text("role").notNull().default("member"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.teamId, t.userId] }),
    index("idx_team_members_user").on(t.userId),
  ],
);

export const pgOrganizationFactorySettings = pgTable("organization_factory_settings", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => pgOrganizations.id, { onDelete: "cascade" }),
  allowTeamDefinitionOverride: boolean("allow_team_definition_override").notNull().default(false),
  defaultDefinition: jsonb("default_definition_json"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const pgTeamFactoryOverrides = pgTable("team_factory_overrides", {
  teamId: text("team_id")
    .primaryKey()
    .references(() => pgTeams.id, { onDelete: "cascade" }),
  organizationId: text("organization_id")
    .notNull()
    .references(() => pgOrganizations.id, { onDelete: "cascade" }),
  definition: jsonb("definition_json"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const pgFactoryMembers = pgTable(
  "factory_members",
  {
    factoryId: text("factory_id")
      .notNull()
      .references(() => pgFactories.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    role: text("role").notNull().default("viewer"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.factoryId, t.userId] }),
    index("idx_factory_members_user").on(t.userId),
  ],
);

export const pgScopedInvitations = pgTable(
  "scoped_invitations",
  {
    id: text("id").primaryKey(),
    tokenHash: text("token_hash").notNull().unique(),
    email: text("email").notNull(),
    targetType: text("target_type").notNull(),
    targetId: text("target_id").notNull(),
    role: text("role").notNull(),
    invitedBy: text("invited_by"),
    expiresAt: text("expires_at"),
    acceptedAt: text("accepted_at"),
    acceptedBy: text("accepted_by"),
    revokedAt: text("revoked_at"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    index("idx_scoped_invitations_target").on(t.targetType, t.targetId),
    index("idx_scoped_invitations_email").on(t.email),
  ],
);

export const pgNotificationSubscriptions = pgTable(
  "notification_subscriptions",
  {
    id: text("id").primaryKey(),
    factoryId: text("factory_id")
      .notNull()
      .references(() => pgFactories.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    name: text("name").notNull(),
    url: text("url").notNull(),
    secretCiphertext: text("secret_ciphertext"),
    secretLast4: text("secret_last4"),
    eventsJson: text("events_json").notNull(),
    format: text("format").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("idx_notification_subscriptions_factory").on(t.factoryId, t.createdAt)],
);

export const pgNotificationDeliveries = pgTable(
  "notification_deliveries",
  {
    id: text("id").primaryKey(),
    subscriptionId: text("subscription_id")
      .notNull()
      .references(() => pgNotificationSubscriptions.id, { onDelete: "cascade" }),
    factoryId: text("factory_id").notNull(),
    eventId: text("event_id").notNull(),
    eventType: text("event_type").notNull(),
    payloadJson: text("payload_json").notNull(),
    status: text("status").notNull().default("pending"),
    attempt: integer("attempt").notNull().default(0),
    httpStatus: integer("http_status"),
    error: text("error"),
    responseMs: integer("response_ms"),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("idx_notification_deliveries_sub_event").on(t.subscriptionId, t.eventId),
    index("idx_notification_deliveries_sub_created").on(t.subscriptionId, t.createdAt),
    index("idx_notification_deliveries_status_next").on(t.status, t.nextAttemptAt),
  ],
);

export const pgFactorySchedules = pgTable(
  "factory_schedules",
  {
    id: text("id").primaryKey(),
    factoryId: text("factory_id")
      .notNull()
      .references(() => pgFactories.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description"),
    cron: text("cron").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    kind: text("kind").notNull(),
    launchJson: text("launch_json").notNull(),
    lastRunAt: timestamp("last_run_at", { withTimezone: true }),
    lastRunId: text("last_run_id"),
    lastError: text("last_error"),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("idx_factory_schedules_factory").on(t.factoryId, t.createdAt),
    index("idx_factory_schedules_enabled").on(t.enabled),
  ],
);

export const pgWorkflowJobs = pgTable(
  "workflow_jobs",
  {
    id: text("id").primaryKey(),
    parentRunId: text("parent_run_id").notNull(),
    factoryId: text("factory_id"),
    planRevision: integer("plan_revision").notNull(),
    status: text("status").notNull(),
    script: text("script").notNull(),
    argsJson: text("args_json").notNull().default("{}"),
    limitsJson: text("limits_json").notNull().default("{}"),
    graphJson: text("graph_json"),
    resultJson: text("result_json"),
    error: text("error"),
    leaseOwner: text("lease_owner"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("idx_workflow_jobs_parent").on(t.parentRunId, t.createdAt),
    index("idx_workflow_jobs_status_lease").on(t.status, t.leaseExpiresAt),
  ],
);

export const pgWorkflowWorkers = pgTable(
  "workflow_workers",
  {
    id: text("id").primaryKey(),
    jobId: text("job_id").notNull(),
    parentRunId: text("parent_run_id").notNull(),
    name: text("name").notNull(),
    specJson: text("spec_json").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("idx_workflow_workers_job_name").on(t.jobId, t.name),
    index("idx_workflow_workers_job").on(t.jobId),
  ],
);

export const pgWorkflowSteps = pgTable(
  "workflow_steps",
  {
    id: text("id").primaryKey(),
    jobId: text("job_id").notNull(),
    parentRunId: text("parent_run_id").notNull(),
    ordinal: integer("ordinal").notNull(),
    callHash: text("call_hash").notNull(),
    workerName: text("worker_name").notNull(),
    title: text("title"),
    nodeId: text("node_id"),
    prompt: text("prompt").notNull(),
    schemaJson: text("schema_json"),
    changes: text("changes").notNull(),
    childRunId: text("child_run_id"),
    status: text("status").notNull(),
    resultJson: text("result_json"),
    error: text("error"),
    usageJson: text("usage_json"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("idx_workflow_steps_job_ordinal").on(t.jobId, t.ordinal),
    index("idx_workflow_steps_job").on(t.jobId),
  ],
);

export const pgAuditEvents = pgTable(
  "audit_events",
  {
    id: text("id").primaryKey(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    actorUserId: text("actor_user_id"),
    actorName: text("actor_name"),
    actorEmail: text("actor_email"),
    actorRole: text("actor_role"),
    action: text("action").notNull(),
    targetType: text("target_type").notNull(),
    targetId: text("target_id"),
    factoryId: text("factory_id"),
    organizationId: text("organization_id"),
    teamId: text("team_id"),
    metadataJson: text("metadata_json").notNull().default("{}"),
    userAgent: text("user_agent"),
  },
  (t) => [
    index("idx_audit_events_created").on(t.createdAt, t.id),
    index("idx_audit_events_factory").on(t.factoryId, t.createdAt),
    index("idx_audit_events_org").on(t.organizationId, t.createdAt),
    index("idx_audit_events_team").on(t.teamId, t.createdAt),
    index("idx_audit_events_action").on(t.action, t.createdAt),
    index("idx_audit_events_actor").on(t.actorUserId, t.createdAt),
    index("idx_audit_events_target").on(t.targetType, t.targetId, t.createdAt),
  ],
);

export const betterAuthSchemaPg = {
  user: pgAuthUsers,
  session: pgAuthSessions,
  account: pgAuthAccounts,
  verification: pgAuthVerifications,
};
