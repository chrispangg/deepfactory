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
export const pgWorkspaces = pgTable(
  "workspaces",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    organizationId: text("organization_id"),
    teamId: text("team_id"),
    ownerUserId: text("owner_user_id"),
    kind: text("kind").notNull().default("shared"),
    goal: text("goal"),
    instructions: text("instructions"),
    factoryChoice: text("factory_choice").notNull().default("auto"),
    factoryName: text("factory_name"),
    factorySourceJson: text("factory_source_json"),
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
  (t) => [index("idx_workspaces_status_updated").on(t.status, t.updatedAt)],
);

export const pgProjectTasks = pgTable(
  "project_tasks",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => pgWorkspaces.id, { onDelete: "cascade" }),
    taskKey: text("task_key").notNull(),
    parentTaskId: text("parent_task_id").references((): AnyPgColumn => pgProjectTasks.id, {
      onDelete: "set null",
    }),
    title: text("title").notNull(),
    description: text("description"),
    status: text("status").notNull().default("queued"),
    priority: text("priority").notNull().default("medium"),
    tagsJson: text("tags_json").notNull().default("[]"),
    notes: text("notes"),
    linkedRunIdsJson: text("linked_run_ids_json").notNull().default("[]"),
    linkedTaskIdsJson: text("linked_task_ids_json").notNull().default("[]"),
    prRefsJson: text("pr_refs_json").notNull().default("[]"),
    version: integer("version").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("idx_project_tasks_ws_key_uniq").on(t.workspaceId, t.taskKey),
    index("idx_project_tasks_ws_status_updated").on(t.workspaceId, t.status, t.updatedAt),
    index("idx_project_tasks_ws_parent").on(t.workspaceId, t.parentTaskId),
  ],
);

export const pgProjectDocuments = pgTable(
  "project_documents",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => pgWorkspaces.id, { onDelete: "cascade" }),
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
    uniqueIndex("idx_project_documents_ws_path_uniq").on(t.workspaceId, t.path),
    index("idx_project_documents_ws_path").on(t.workspaceId, t.path),
  ],
);

export const pgProjectDocumentRevisions = pgTable(
  "project_document_revisions",
  {
    id: text("id").primaryKey(),
    documentId: text("document_id")
      .notNull()
      .references(() => pgProjectDocuments.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    blobKey: text("blob_key").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    authorKind: text("author_kind").notNull(),
    authorRunId: text("author_run_id"),
    summary: text("summary"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("idx_project_doc_revisions_doc_ver_uniq").on(t.documentId, t.version),
    index("idx_project_doc_revisions_doc_ver").on(t.documentId, t.version),
  ],
);

export const pgWorkspaceMessages = pgTable(
  "workspace_messages",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => pgWorkspaces.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    role: text("role").notNull(),
    content: text("content").notNull(),
    userId: text("user_id"),
    toolCallsJson: text("tool_calls_json"),
    triggerEventIdsJson: text("trigger_event_ids_json"),
    usageJson: text("usage_json"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("idx_workspace_messages_ws_seq_uniq").on(t.workspaceId, t.seq),
    index("idx_workspace_messages_ws_seq").on(t.workspaceId, t.seq),
  ],
);

export const pgCoordinatorEvents = pgTable(
  "coordinator_events",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => pgWorkspaces.id, { onDelete: "cascade" }),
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
    index("idx_coord_events_ws_status_avail").on(t.workspaceId, t.status, t.availableAt),
    uniqueIndex("idx_coord_events_dedupe")
      .on(t.workspaceId, t.dedupeKey)
      .where(sql`${t.dedupeKey} IS NOT NULL`),
  ],
);

export const pgWorkspaceUserContext = pgTable(
  "workspace_user_context",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => pgWorkspaces.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    preferencesJson: jsonb("preferences_json").notNull().default(sql`'{}'::jsonb`),
    sessionSummary: text("session_summary"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("idx_workspace_user_context_ws_user_uniq").on(t.workspaceId, t.userId),
    index("idx_workspace_user_context_ws_user").on(t.workspaceId, t.userId),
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

export const pgTasks = pgTable(
  "tasks",
  {
    id: text("id").primaryKey(),
    snapshotId: text("snapshot_id")
      .notNull()
      .references(() => pgFactorySnapshots.id),
    workspaceId: text("workspace_id").references(() => pgWorkspaces.id, { onDelete: "set null" }),
    ownerUserId: text("owner_user_id"),
    triggerSource: text("trigger_source").notNull(),
    triggerPayload: jsonb("trigger_payload"),
    prompt: text("prompt").notNull(),
    status: text("status").notNull(),
    scopeStack: jsonb("scope_stack").notNull(),
    errorMessage: text("error_message"),
    version: integer("version").notNull().default(0),
    budget: jsonb("budget"),
    factorySource: jsonb("factory_source"),
    factoryResolution: jsonb("factory_resolution"),
    retriedAt: timestamp("retried_at", { withTimezone: true }),
    leaseOwner: text("lease_owner"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("pg_idx_tasks_status_updated").on(t.status, t.updatedAt),
    index("idx_tasks_workspace").on(t.workspaceId, t.updatedAt),
  ],
);

export const pgTaskSessions = pgTable(
  "task_sessions",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => pgTasks.id),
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
    index("idx_task_sessions_task").on(t.taskId),
    index("idx_task_sessions_worker").on(t.taskId, t.workerName),
  ],
);

export const pgRuns = pgTable(
  "runs",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id").references(() => pgTasks.id),
    workspaceId: text("workspace_id").references(() => pgWorkspaces.id, { onDelete: "set null" }),
    ownerUserId: text("owner_user_id"),
    parentRunId: text("parent_run_id"),
    sessionId: text("session_id"),
    scopePath: jsonb("scope_path").notNull(),
    stageName: text("stage_name"),
    title: text("title"),
    triggerSource: text("trigger_source").notNull().default("blueprint"),
    externalRef: text("external_ref"),
    factoryName: text("factory_name"),
    factorySnapshotId: text("factory_snapshot_id"),
    factorySource: jsonb("factory_source"),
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
    index("pg_idx_runs_task").on(t.taskId),
    index("pg_idx_runs_status_updated").on(t.status, t.updatedAt),
    index("pg_idx_runs_parent").on(t.parentRunId),
    index("idx_runs_session").on(t.sessionId),
    index("idx_runs_workspace").on(t.workspaceId, t.updatedAt),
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
    taskId: text("task_id")
      .notNull()
      .references(() => pgTasks.id),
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
  (t) => [index("pg_idx_gates_status").on(t.status), index("pg_idx_gates_task").on(t.taskId)],
);

export const pgUserQuestions = pgTable(
  "user_questions",
  {
    id: text("id").primaryKey(),
    runId: text("run_id"),
    taskId: text("task_id"),
    workspaceId: text("workspace_id"),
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
    index("pg_idx_user_questions_task").on(t.taskId),
    index("pg_idx_user_questions_workspace").on(t.workspaceId),
  ],
);

export const pgEvents = pgTable(
  "events",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id").references(() => pgTasks.id),
    runId: text("run_id"),
    stageName: text("stage_name"),
    seq: integer("seq").notNull(),
    kind: text("kind").notNull(),
    payload: jsonb("payload").notNull(),
    ts: timestamp("ts", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("pg_idx_events_task_seq").on(t.taskId, t.seq),
    index("pg_idx_events_run_seq").on(t.runId, t.seq),
  ],
);

export const pgScores = pgTable(
  "scores",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id").references(() => pgTasks.id),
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
  (t) => [index("pg_idx_scores_task").on(t.taskId), index("pg_idx_scores_run").on(t.runId)],
);

export const pgMissingScores = pgTable(
  "missing_scores",
  {
    /** The run, or the task if the scorer looks at the whole task. */
    targetId: text("target_id").notNull(),
    scorerName: text("scorer_name").notNull(),
    taskId: text("task_id").references(() => pgTasks.id),
    runId: text("run_id"),
    stageName: text("stage_name"),
    model: text("model"),
    reason: text("reason").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.targetId, t.scorerName] }), index("pg_idx_missing_scores_task").on(t.taskId)],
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

export const pgWebhookDeliveries = pgTable(
  "webhook_deliveries",
  {
    webhookName: text("webhook_name").notNull(),
    deliveryId: text("delivery_id").notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.webhookName, t.deliveryId] })],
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
    activeOrganizationId: text("active_organization_id"),
    activeTeamId: text("active_team_id"),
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
    scope: text("scope").notNull().default("instance"),
    organizationId: text("organization_id"),
    teamId: text("team_id"),
    workspaceId: text("workspace_id"),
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

export const pgOrganizations = pgTable(
  "organizations",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    slug: text("slug").notNull().unique(),
    logo: text("logo"),
    metadata: text("metadata"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }),
  },
  (t) => [index("idx_organizations_slug").on(t.slug)],
);

export const pgOrganizationSettings = pgTable("organization_settings", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => pgOrganizations.id, { onDelete: "cascade" }),
  settingsJson: jsonb("settings_json").notNull().default(sql`'{}'::jsonb`),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const pgOrganizationFactorySettings = pgTable("organization_factory_settings", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => pgOrganizations.id, { onDelete: "cascade" }),
  allowTeamFactoryOverride: boolean("allow_team_factory_override").notNull().default(false),
  defaultFactoryJson: jsonb("default_factory_json"),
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
  factoryJson: jsonb("factory_json"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const pgOrganizationMembers = pgTable(
  "organization_members",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => pgOrganizations.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => pgAuthUsers.id, { onDelete: "cascade" }),
    role: text("role").notNull().default("member"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("idx_organization_members_org").on(t.organizationId),
    index("idx_organization_members_user").on(t.userId),
    uniqueIndex("idx_organization_members_org_user_uniq").on(t.organizationId, t.userId),
  ],
);

export const pgTeams = pgTable(
  "teams",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => pgOrganizations.id, { onDelete: "cascade" }),
    memberCount: integer("member_count").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }),
  },
  (t) => [index("idx_teams_org").on(t.organizationId)],
);

export const pgTeamMembers = pgTable(
  "team_members",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => pgTeams.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => pgAuthUsers.id, { onDelete: "cascade" }),
    role: text("role").notNull().default("member"),
    membershipKey: text("membership_key").unique(),
    createdAt: timestamp("created_at", { withTimezone: true }),
  },
  (t) => [
    index("idx_team_members_team").on(t.teamId),
    index("idx_team_members_user").on(t.userId),
    uniqueIndex("idx_team_members_team_user_uniq").on(t.teamId, t.userId),
  ],
);

export const pgOrganizationInvitations = pgTable(
  "organization_invitations",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => pgOrganizations.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    role: text("role"),
    teamId: text("team_id"),
    status: text("status").notNull().default("pending"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    inviterId: text("inviter_id")
      .notNull()
      .references(() => pgAuthUsers.id, { onDelete: "cascade" }),
  },
  (t) => [index("idx_organization_invitations_org").on(t.organizationId)],
);

export const pgWorkspaceMembers = pgTable(
  "workspace_members",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => pgWorkspaces.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => pgAuthUsers.id, { onDelete: "cascade" }),
    role: text("role").notNull().default("viewer"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("idx_workspace_members_ws").on(t.workspaceId),
    index("idx_workspace_members_user").on(t.userId),
    uniqueIndex("idx_workspace_members_ws_user_uniq").on(t.workspaceId, t.userId),
  ],
);

export const betterAuthSchemaPg = {
  user: pgAuthUsers,
  session: pgAuthSessions,
  account: pgAuthAccounts,
  verification: pgAuthVerifications,
  organization: pgOrganizations,
  member: pgOrganizationMembers,
  invitation: pgOrganizationInvitations,
  team: pgTeams,
  teamMember: pgTeamMembers,
};
