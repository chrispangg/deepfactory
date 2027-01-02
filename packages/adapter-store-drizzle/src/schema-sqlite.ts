import {
  type AnySQLiteColumn,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";

export const factories = sqliteTable(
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
    leaseExpiresAt: text("lease_expires_at"),
    lastWakeAt: text("last_wake_at"),
    wakeCountWindow: integer("wake_count_window").notNull().default(0),
    wakeWindowStartedAt: text("wake_window_started_at"),
    sessionSummary: text("session_summary"),
    nextTaskSeq: integer("next_task_seq").notNull().default(1),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [index("idx_factories_status_updated").on(t.status, t.updatedAt)],
);

export const tasks = sqliteTable(
  "tasks",
  {
    id: text("id").primaryKey(),
    factoryId: text("factory_id")
      .notNull()
      .references(() => factories.id, { onDelete: "cascade" }),
    taskKey: text("task_key").notNull(),
    parentTaskId: text("parent_task_id").references((): AnySQLiteColumn => tasks.id, {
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
    factoryResolutionJson: text("factory_resolution_json"),
    version: integer("version").notNull().default(0),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("idx_tasks_factory_key_uniq").on(t.factoryId, t.taskKey),
    index("idx_tasks_factory_status_updated").on(t.factoryId, t.status, t.updatedAt),
    index("idx_tasks_factory_parent").on(t.factoryId, t.parentTaskId),
  ],
);

export const libraryDocuments = sqliteTable(
  "library_documents",
  {
    id: text("id").primaryKey(),
    factoryId: text("factory_id")
      .notNull()
      .references(() => factories.id, { onDelete: "cascade" }),
    path: text("path").notNull(),
    contentType: text("content_type").notNull(),
    blobKey: text("blob_key").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    version: integer("version").notNull().default(1),
    etag: text("etag").notNull(),
    authorKind: text("author_kind").notNull(),
    authorRunId: text("author_run_id"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("idx_library_documents_factory_path_uniq").on(t.factoryId, t.path),
    index("idx_library_documents_factory_path").on(t.factoryId, t.path),
  ],
);

export const libraryDocumentRevisions = sqliteTable(
  "library_document_revisions",
  {
    id: text("id").primaryKey(),
    documentId: text("document_id")
      .notNull()
      .references(() => libraryDocuments.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    blobKey: text("blob_key").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    authorKind: text("author_kind").notNull(),
    authorRunId: text("author_run_id"),
    summary: text("summary"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("idx_library_doc_revisions_doc_ver_uniq").on(t.documentId, t.version),
    index("idx_library_doc_revisions_doc_ver").on(t.documentId, t.version),
  ],
);

export const factoryMessages = sqliteTable(
  "factory_messages",
  {
    id: text("id").primaryKey(),
    factoryId: text("factory_id")
      .notNull()
      .references(() => factories.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    role: text("role").notNull(),
    content: text("content").notNull(),
    attachmentsJson: text("attachments_json").notNull().default("[]"),
    userId: text("user_id"),
    toolCallsJson: text("tool_calls_json"),
    triggerEventIdsJson: text("trigger_event_ids_json"),
    usageJson: text("usage_json"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("idx_factory_messages_factory_seq_uniq").on(t.factoryId, t.seq),
    index("idx_factory_messages_factory_seq").on(t.factoryId, t.seq),
  ],
);

export const coordinatorEvents = sqliteTable(
  "coordinator_events",
  {
    id: text("id").primaryKey(),
    factoryId: text("factory_id")
      .notNull()
      .references(() => factories.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    dedupeKey: text("dedupe_key"),
    userId: text("user_id"),
    payloadJson: text("payload_json").notNull(),
    status: text("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    availableAt: text("available_at").notNull(),
    errorMessage: text("error_message"),
    createdAt: text("created_at").notNull(),
    processedAt: text("processed_at"),
  },
  (t) => [
    index("idx_coord_events_factory_status_avail").on(t.factoryId, t.status, t.availableAt),
    uniqueIndex("idx_coord_events_dedupe")
      .on(t.factoryId, t.dedupeKey)
      .where(sql`${t.dedupeKey} IS NOT NULL`),
  ],
);

export const factoryUserContext = sqliteTable(
  "factory_user_context",
  {
    factoryId: text("factory_id")
      .notNull()
      .references(() => factories.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    preferencesJson: text("preferences_json").notNull().default("{}"),
    sessionSummary: text("session_summary"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("idx_factory_user_context_factory_user_uniq").on(t.factoryId, t.userId),
    index("idx_factory_user_context_factory_user").on(t.factoryId, t.userId),
  ],
);

export const factorySnapshots = sqliteTable("factory_snapshots", {
  id: text("id").primaryKey(),
  factoryName: text("factory_name").notNull(),
  gitSha: text("git_sha"),
  compiledIrJson: text("compiled_ir_json").notNull(),
  filesJson: text("files_json"),
  createdAt: text("created_at").notNull(),
});

export const blueprintRuns = sqliteTable(
  "blueprint_runs",
  {
    id: text("id").primaryKey(),
    snapshotId: text("snapshot_id")
      .notNull()
      .references(() => factorySnapshots.id),
    factoryId: text("factory_id").references(() => factories.id, { onDelete: "set null" }),
    triggerSource: text("trigger_source").notNull(),
    triggerPayloadJson: text("trigger_payload_json"),
    prompt: text("prompt").notNull(),
    attachmentsJson: text("attachments_json").notNull().default("[]"),
    status: text("status").notNull(),
    scopeStackJson: text("scope_stack_json").notNull(),
    errorMessage: text("error_message"),
    version: integer("version").notNull().default(0),
    budgetJson: text("budget_json"),
    definitionSourceJson: text("definition_source_json"),
    factoryResolutionJson: text("factory_resolution_json"),
    retriedAt: text("retried_at"),
    taskCreationOwner: text("task_creation_owner"),
    leaseOwner: text("lease_owner"),
    leaseExpiresAt: text("lease_expires_at"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [
    index("idx_blueprint_runs_status_updated").on(t.status, t.updatedAt),
    index("idx_blueprint_runs_factory").on(t.factoryId, t.updatedAt),
  ],
);

export const blueprintRunSessions = sqliteTable(
  "blueprint_run_sessions",
  {
    id: text("id").primaryKey(),
    blueprintRunId: text("blueprint_run_id")
      .notNull()
      .references(() => blueprintRuns.id),
    workerName: text("worker_name").notNull(),
    isRoot: integer("is_root").notNull().default(0),
    parentSessionId: text("parent_session_id"),
    scopePathJson: text("scope_path_json").notNull().default("[]"),
    primaryRunId: text("primary_run_id"),
    harnessSessionId: text("harness_session_id"),
    latestSnapshotKey: text("latest_snapshot_key"),
    latestRunId: text("latest_run_id"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [
    index("idx_blueprint_run_sessions_run").on(t.blueprintRunId),
    index("idx_blueprint_run_sessions_worker").on(t.blueprintRunId, t.workerName),
  ],
);

export const runs = sqliteTable(
  "runs",
  {
    id: text("id").primaryKey(),
    blueprintRunId: text("blueprint_run_id").references(() => blueprintRuns.id),
    factoryId: text("factory_id").references(() => factories.id, { onDelete: "set null" }),
    parentRunId: text("parent_run_id"),
    sessionId: text("session_id"),
    scopePathJson: text("scope_path_json").notNull(),
    stageName: text("stage_name"),
    title: text("title"),
    triggerSource: text("trigger_source").notNull().default("blueprint"),
    externalRef: text("external_ref"),
    definitionName: text("definition_name"),
    factorySnapshotId: text("factory_snapshot_id"),
    definitionSourceJson: text("definition_source_json"),
    factoryResolutionJson: text("factory_resolution_json"),
    workerName: text("worker_name").notNull(),
    harnessType: text("harness_type").notNull(),
    model: text("model"),
    reportedModel: text("reported_model"),
    reasoningLevel: text("reasoning_level"),
    runnerName: text("runner_name"),
    harnessSessionId: text("harness_session_id"),
    sandboxTarget: text("sandbox_target"),
    repoSpecJson: text("repo_spec_json"),
    workspaceSnapshotKey: text("workspace_snapshot_key"),
    gitOutcomeJson: text("git_outcome_json"),
    status: text("status").notNull(),
    inputsJson: text("inputs_json"),
    outputsJson: text("outputs_json"),
    usageJson: text("usage_json"),
    leaseOwner: text("lease_owner"),
    leaseExpiresAt: text("lease_expires_at"),
    cancelRequestedAt: text("cancel_requested_at"),
    restartedMessageId: text("restarted_message_id"),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    createdAt: text("created_at").notNull(),
    startedAt: text("started_at").notNull(),
    finishedAt: text("finished_at"),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [
    index("idx_runs_blueprint_run").on(t.blueprintRunId),
    index("idx_runs_status_updated").on(t.status, t.updatedAt),
    index("idx_runs_parent").on(t.parentRunId),
    index("idx_runs_session").on(t.sessionId),
    index("idx_runs_factory").on(t.factoryId, t.updatedAt),
  ],
);

export const runMessages = sqliteTable(
  "run_messages",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id),
    seq: integer("seq").notNull(),
    role: text("role").notNull(),
    author: text("author"),
    content: text("content").notNull(),
    attachmentsJson: text("attachments_json").notNull().default("[]"),
    status: text("status").notNull(),
    snapshotKey: text("snapshot_key"),
    createdAt: text("created_at").notNull(),
    startedAt: text("started_at"),
    finishedAt: text("finished_at"),
  },
  (t) => [index("idx_run_messages_run_seq").on(t.runId, t.seq)],
);

export const gates = sqliteTable(
  "gates",
  {
    id: text("id").primaryKey(),
    blueprintRunId: text("blueprint_run_id")
      .notNull()
      .references(() => blueprintRuns.id),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id),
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
    createdAt: text("created_at").notNull(),
    answeredAt: text("answered_at"),
  },
  (t) => [index("idx_gates_status").on(t.status), index("idx_gates_blueprint_run").on(t.blueprintRunId)],
);

export const userQuestions = sqliteTable(
  "user_questions",
  {
    id: text("id").primaryKey(),
    runId: text("run_id"),
    blueprintRunId: text("blueprint_run_id"),
    factoryId: text("factory_id"),
    userId: text("user_id"),
    questionsJson: text("questions_json").notNull(),
    status: text("status").notNull().default("open"),
    answersJson: text("answers_json"),
    answeredBy: text("answered_by"),
    createdAt: text("created_at").notNull(),
    answeredAt: text("answered_at"),
  },
  (t) => [
    index("idx_user_questions_status").on(t.status),
    index("idx_user_questions_run").on(t.runId),
    index("idx_user_questions_blueprint_run").on(t.blueprintRunId),
    index("idx_user_questions_factory").on(t.factoryId),
  ],
);

export const events = sqliteTable(
  "events",
  {
    id: text("id").primaryKey(),
    blueprintRunId: text("blueprint_run_id").references(() => blueprintRuns.id),
    runId: text("run_id"),
    stageName: text("stage_name"),
    seq: integer("seq").notNull(),
    kind: text("kind").notNull(),
    payloadJson: text("payload_json").notNull(),
    ts: text("ts").notNull(),
  },
  (t) => [
    index("idx_events_blueprint_run_seq").on(t.blueprintRunId, t.seq),
    index("idx_events_run_seq").on(t.runId, t.seq),
  ],
);

export const scores = sqliteTable(
  "scores",
  {
    id: text("id").primaryKey(),
    blueprintRunId: text("blueprint_run_id").references(() => blueprintRuns.id),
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
  (t) => [index("idx_scores_blueprint_run").on(t.blueprintRunId), index("idx_scores_run").on(t.runId)],
);

export const missingScores = sqliteTable(
  "missing_scores",
  {
    /** The run, or the Blueprint Run if the scorer looks at the whole Blueprint Run. */
    targetId: text("target_id").notNull(),
    scorerName: text("scorer_name").notNull(),
    blueprintRunId: text("blueprint_run_id").references(() => blueprintRuns.id),
    runId: text("run_id"),
    stageName: text("stage_name"),
    model: text("model"),
    reason: text("reason").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.targetId, t.scorerName] }),
    index("idx_missing_scores_blueprint_run").on(t.blueprintRunId),
  ],
);

export const runMailbox = sqliteTable(
  "run_mailbox",
  {
    id: text("id").primaryKey(),
    fromRunId: text("from_run_id").notNull(),
    toRunId: text("to_run_id").notNull(),
    kind: text("kind").notNull(),
    body: text("body").notNull(),
    readAt: text("read_at"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [index("idx_run_mailbox_to").on(t.toRunId), index("idx_run_mailbox_from").on(t.fromRunId)],
);

export const benchmarkRuns = sqliteTable(
  "benchmark_runs",
  {
    id: text("id").primaryKey(),
    suiteSlug: text("suite_slug").notNull(),
    suiteName: text("suite_name").notNull(),
    factoryName: text("factory_name").notNull(),
    status: text("status").notNull(),
    createdAt: text("created_at").notNull(),
    finishedAt: text("finished_at"),
  },
  (t) => [index("idx_benchmark_runs_suite").on(t.suiteSlug, t.createdAt)],
);

export const benchmarkTrials = sqliteTable(
  "benchmark_trials",
  {
    id: text("id").primaryKey(),
    benchmarkRunId: text("benchmark_run_id")
      .notNull()
      .references(() => benchmarkRuns.id),
    suiteSlug: text("suite_slug").notNull(),
    configName: text("config_name").notNull(),
    taskSlug: text("task_slug").notNull(),
    runId: text("run_id"),
    status: text("status").notNull(),
    score: real("score").notNull(),
    passed: integer("passed").notNull(),
    /** 0 if the model gave no answer. `score` and `passed` mean nothing then. */
    isScored: integer("is_scored").notNull().default(1),
    rationale: text("rationale").notNull(),
    durationMs: integer("duration_ms").notNull(),
    usageJson: text("usage_json"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [index("idx_benchmark_trials_run").on(t.benchmarkRunId)],
);

export const settings = sqliteTable("settings", {
  name: text("name").primaryKey(),
  value: text("value").notNull(),
});

export const budgetSettings = sqliteTable("budget_settings", {
  id: text("id").primaryKey(),
  payloadJson: text("payload_json").notNull(),
  version: integer("version").notNull(),
  updatedAt: text("updated_at").notNull(),
  updatedBy: text("updated_by"),
});

export const webhookDeliveries = sqliteTable(
  "webhook_deliveries",
  {
    webhookName: text("webhook_name").notNull(),
    deliveryId: text("delivery_id").notNull(),
    receivedAt: text("received_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.webhookName, t.deliveryId] })],
);

export const idempotencyKeys = sqliteTable(
  "idempotency_keys",
  {
    principal: text("principal").notNull(),
    keyHash: text("key_hash").notNull(),
    method: text("method").notNull(),
    path: text("path").notNull(),
    requestHash: text("request_hash").notNull(),
    responseStatus: integer("response_status").notNull(),
    responseBody: text("response_body").notNull(),
    createdAt: text("created_at").notNull(),
    expiresAt: text("expires_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.principal, t.keyHash] }),
    index("idx_idempotency_keys_expires")
      .on(t.expiresAt)
      .where(sql`${t.expiresAt} IS NOT NULL`),
  ],
);

// ---------------------------------------------------------------------------
// Better Auth accounts, invitations and personal API keys
// ---------------------------------------------------------------------------

export const authUsers = sqliteTable("auth_users", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: integer("email_verified", { mode: "boolean" }).notNull().default(false),
  image: text("image"),
  role: text("role").notNull().default("member"),
  disabled: integer("disabled", { mode: "boolean" }).notNull().default(false),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

export const authSessions = sqliteTable(
  "auth_sessions",
  {
    id: text("id").primaryKey(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    token: text("token").notNull().unique(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => authUsers.id, { onDelete: "cascade" }),
  },
  (t) => [index("idx_auth_sessions_user").on(t.userId)],
);

export const authAccounts = sqliteTable(
  "auth_accounts",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => authUsers.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: integer("access_token_expires_at", { mode: "timestamp_ms" }),
    refreshTokenExpiresAt: integer("refresh_token_expires_at", { mode: "timestamp_ms" }),
    scope: text("scope"),
    password: text("password"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [index("idx_auth_accounts_user").on(t.userId)],
);

export const authVerifications = sqliteTable(
  "auth_verifications",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [index("idx_auth_verifications_identifier").on(t.identifier)],
);

export const authInvitations = sqliteTable(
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

export const personalApiKeys = sqliteTable(
  "personal_api_keys",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => authUsers.id, { onDelete: "cascade" }),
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

export const organizations = sqliteTable("organizations", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  slug: text("slug"),
  createdBy: text("created_by"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const organizationMembers = sqliteTable(
  "organization_members",
  {
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    role: text("role").notNull().default("member"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.userId] }),
    index("idx_organization_members_user").on(t.userId),
  ],
);

export const teams = sqliteTable(
  "teams",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [index("idx_teams_organization").on(t.organizationId)],
);

export const teamMembers = sqliteTable(
  "team_members",
  {
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    role: text("role").notNull().default("member"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.teamId, t.userId] }),
    index("idx_team_members_user").on(t.userId),
  ],
);

export const organizationFactorySettings = sqliteTable("organization_factory_settings", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organizations.id, { onDelete: "cascade" }),
  allowTeamDefinitionOverride: integer("allow_team_definition_override").notNull().default(0),
  defaultDefinitionJson: text("default_definition_json"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const teamFactoryOverrides = sqliteTable("team_factory_overrides", {
  teamId: text("team_id")
    .primaryKey()
    .references(() => teams.id, { onDelete: "cascade" }),
  organizationId: text("organization_id")
    .notNull()
    .references(() => organizations.id, { onDelete: "cascade" }),
  definitionJson: text("definition_json"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const factoryMembers = sqliteTable(
  "factory_members",
  {
    factoryId: text("factory_id")
      .notNull()
      .references(() => factories.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    role: text("role").notNull().default("viewer"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.factoryId, t.userId] }),
    index("idx_factory_members_user").on(t.userId),
  ],
);

export const scopedInvitations = sqliteTable(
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

export const notificationSubscriptions = sqliteTable(
  "notification_subscriptions",
  {
    id: text("id").primaryKey(),
    factoryId: text("factory_id")
      .notNull()
      .references(() => factories.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    name: text("name").notNull(),
    url: text("url").notNull(),
    secretCiphertext: text("secret_ciphertext"),
    secretLast4: text("secret_last4"),
    eventsJson: text("events_json").notNull(),
    format: text("format").notNull(),
    enabled: integer("enabled").notNull().default(1),
    createdBy: text("created_by"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [index("idx_notification_subscriptions_factory").on(t.factoryId, t.createdAt)],
);

export const notificationDeliveries = sqliteTable(
  "notification_deliveries",
  {
    id: text("id").primaryKey(),
    subscriptionId: text("subscription_id")
      .notNull()
      .references(() => notificationSubscriptions.id, { onDelete: "cascade" }),
    factoryId: text("factory_id").notNull(),
    eventId: text("event_id").notNull(),
    eventType: text("event_type").notNull(),
    payloadJson: text("payload_json").notNull(),
    status: text("status").notNull().default("pending"),
    attempt: integer("attempt").notNull().default(0),
    httpStatus: integer("http_status"),
    error: text("error"),
    responseMs: integer("response_ms"),
    nextAttemptAt: text("next_attempt_at"),
    createdAt: text("created_at").notNull(),
    deliveredAt: text("delivered_at"),
  },
  (t) => [
    uniqueIndex("idx_notification_deliveries_sub_event").on(t.subscriptionId, t.eventId),
    index("idx_notification_deliveries_sub_created").on(t.subscriptionId, t.createdAt),
    index("idx_notification_deliveries_status_next").on(t.status, t.nextAttemptAt),
  ],
);

export const factorySchedules = sqliteTable(
  "factory_schedules",
  {
    id: text("id").primaryKey(),
    factoryId: text("factory_id")
      .notNull()
      .references(() => factories.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description"),
    cron: text("cron").notNull(),
    enabled: integer("enabled").notNull().default(1),
    kind: text("kind").notNull(),
    launchJson: text("launch_json").notNull(),
    lastRunAt: text("last_run_at"),
    lastRunId: text("last_run_id"),
    lastError: text("last_error"),
    createdBy: text("created_by"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [
    index("idx_factory_schedules_factory").on(t.factoryId, t.createdAt),
    index("idx_factory_schedules_enabled").on(t.enabled),
  ],
);

export const workflowJobs = sqliteTable(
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
    leaseExpiresAt: text("lease_expires_at"),
    createdAt: text("created_at").notNull(),
    startedAt: text("started_at"),
    finishedAt: text("finished_at"),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [
    index("idx_workflow_jobs_parent").on(t.parentRunId, t.createdAt),
    index("idx_workflow_jobs_status_lease").on(t.status, t.leaseExpiresAt),
  ],
);

export const workflowWorkers = sqliteTable(
  "workflow_workers",
  {
    id: text("id").primaryKey(),
    jobId: text("job_id").notNull(),
    parentRunId: text("parent_run_id").notNull(),
    name: text("name").notNull(),
    specJson: text("spec_json").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("idx_workflow_workers_job_name").on(t.jobId, t.name),
    index("idx_workflow_workers_job").on(t.jobId),
  ],
);

export const workflowSteps = sqliteTable(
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
    createdAt: text("created_at").notNull(),
    startedAt: text("started_at"),
    finishedAt: text("finished_at"),
  },
  (t) => [
    uniqueIndex("idx_workflow_steps_job_ordinal").on(t.jobId, t.ordinal),
    index("idx_workflow_steps_job").on(t.jobId),
  ],
);

export const auditEvents = sqliteTable(
  "audit_events",
  {
    id: text("id").primaryKey(),
    createdAt: text("created_at").notNull(),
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

export const betterAuthSchema = {
  user: authUsers,
  session: authSessions,
  account: authAccounts,
  verification: authVerifications,
};
