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

export const workspaces = sqliteTable(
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
    leaseExpiresAt: text("lease_expires_at"),
    lastWakeAt: text("last_wake_at"),
    wakeCountWindow: integer("wake_count_window").notNull().default(0),
    wakeWindowStartedAt: text("wake_window_started_at"),
    sessionSummary: text("session_summary"),
    nextTaskSeq: integer("next_task_seq").notNull().default(1),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [index("idx_workspaces_status_updated").on(t.status, t.updatedAt)],
);

export const projectTasks = sqliteTable(
  "project_tasks",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    taskKey: text("task_key").notNull(),
    parentTaskId: text("parent_task_id").references((): AnySQLiteColumn => projectTasks.id, {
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
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("idx_project_tasks_ws_key_uniq").on(t.workspaceId, t.taskKey),
    index("idx_project_tasks_ws_status_updated").on(t.workspaceId, t.status, t.updatedAt),
    index("idx_project_tasks_ws_parent").on(t.workspaceId, t.parentTaskId),
  ],
);

export const projectDocuments = sqliteTable(
  "project_documents",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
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
    uniqueIndex("idx_project_documents_ws_path_uniq").on(t.workspaceId, t.path),
    index("idx_project_documents_ws_path").on(t.workspaceId, t.path),
  ],
);

export const projectDocumentRevisions = sqliteTable(
  "project_document_revisions",
  {
    id: text("id").primaryKey(),
    documentId: text("document_id")
      .notNull()
      .references(() => projectDocuments.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    blobKey: text("blob_key").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    authorKind: text("author_kind").notNull(),
    authorRunId: text("author_run_id"),
    summary: text("summary"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("idx_project_doc_revisions_doc_ver_uniq").on(t.documentId, t.version),
    index("idx_project_doc_revisions_doc_ver").on(t.documentId, t.version),
  ],
);

export const workspaceMessages = sqliteTable(
  "workspace_messages",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    role: text("role").notNull(),
    content: text("content").notNull(),
    userId: text("user_id"),
    toolCallsJson: text("tool_calls_json"),
    triggerEventIdsJson: text("trigger_event_ids_json"),
    usageJson: text("usage_json"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("idx_workspace_messages_ws_seq_uniq").on(t.workspaceId, t.seq),
    index("idx_workspace_messages_ws_seq").on(t.workspaceId, t.seq),
  ],
);

export const coordinatorEvents = sqliteTable(
  "coordinator_events",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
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
    index("idx_coord_events_ws_status_avail").on(t.workspaceId, t.status, t.availableAt),
    uniqueIndex("idx_coord_events_dedupe")
      .on(t.workspaceId, t.dedupeKey)
      .where(sql`${t.dedupeKey} IS NOT NULL`),
  ],
);

export const workspaceUserContext = sqliteTable(
  "workspace_user_context",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    preferencesJson: text("preferences_json").notNull().default("{}"),
    sessionSummary: text("session_summary"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("idx_workspace_user_context_ws_user_uniq").on(t.workspaceId, t.userId),
    index("idx_workspace_user_context_ws_user").on(t.workspaceId, t.userId),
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

export const tasks = sqliteTable(
  "tasks",
  {
    id: text("id").primaryKey(),
    snapshotId: text("snapshot_id")
      .notNull()
      .references(() => factorySnapshots.id),
    workspaceId: text("workspace_id").references(() => workspaces.id, { onDelete: "set null" }),
    ownerUserId: text("owner_user_id"),
    triggerSource: text("trigger_source").notNull(),
    triggerPayloadJson: text("trigger_payload_json"),
    prompt: text("prompt").notNull(),
    status: text("status").notNull(),
    scopeStackJson: text("scope_stack_json").notNull(),
    errorMessage: text("error_message"),
    version: integer("version").notNull().default(0),
    budgetJson: text("budget_json"),
    factorySourceJson: text("factory_source_json"),
    factoryResolutionJson: text("factory_resolution_json"),
    retriedAt: text("retried_at"),
    leaseOwner: text("lease_owner"),
    leaseExpiresAt: text("lease_expires_at"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [
    index("idx_tasks_status_updated").on(t.status, t.updatedAt),
    index("idx_tasks_workspace").on(t.workspaceId, t.updatedAt),
  ],
);

export const taskSessions = sqliteTable(
  "task_sessions",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id),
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
  (t) => [index("idx_task_sessions_task").on(t.taskId), index("idx_task_sessions_worker").on(t.taskId, t.workerName)],
);

export const runs = sqliteTable(
  "runs",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id").references(() => tasks.id),
    workspaceId: text("workspace_id").references(() => workspaces.id, { onDelete: "set null" }),
    ownerUserId: text("owner_user_id"),
    parentRunId: text("parent_run_id"),
    sessionId: text("session_id"),
    scopePathJson: text("scope_path_json").notNull(),
    stageName: text("stage_name"),
    title: text("title"),
    triggerSource: text("trigger_source").notNull().default("blueprint"),
    externalRef: text("external_ref"),
    factoryName: text("factory_name"),
    factorySnapshotId: text("factory_snapshot_id"),
    factorySourceJson: text("factory_source_json"),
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
    index("idx_runs_task").on(t.taskId),
    index("idx_runs_status_updated").on(t.status, t.updatedAt),
    index("idx_runs_parent").on(t.parentRunId),
    index("idx_runs_session").on(t.sessionId),
    index("idx_runs_workspace").on(t.workspaceId, t.updatedAt),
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
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id),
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
  (t) => [index("idx_gates_status").on(t.status), index("idx_gates_task").on(t.taskId)],
);

export const userQuestions = sqliteTable(
  "user_questions",
  {
    id: text("id").primaryKey(),
    runId: text("run_id"),
    taskId: text("task_id"),
    workspaceId: text("workspace_id"),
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
    index("idx_user_questions_task").on(t.taskId),
    index("idx_user_questions_workspace").on(t.workspaceId),
  ],
);

export const events = sqliteTable(
  "events",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id").references(() => tasks.id),
    runId: text("run_id"),
    stageName: text("stage_name"),
    seq: integer("seq").notNull(),
    kind: text("kind").notNull(),
    payloadJson: text("payload_json").notNull(),
    ts: text("ts").notNull(),
  },
  (t) => [
    index("idx_events_task_seq").on(t.taskId, t.seq),
    index("idx_events_run_seq").on(t.runId, t.seq),
  ],
);

export const scores = sqliteTable(
  "scores",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id").references(() => tasks.id),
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
  (t) => [index("idx_scores_task").on(t.taskId), index("idx_scores_run").on(t.runId)],
);

export const missingScores = sqliteTable(
  "missing_scores",
  {
    /** The run, or the task if the scorer looks at the whole task. */
    targetId: text("target_id").notNull(),
    scorerName: text("scorer_name").notNull(),
    taskId: text("task_id").references(() => tasks.id),
    runId: text("run_id"),
    stageName: text("stage_name"),
    model: text("model"),
    reason: text("reason").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.targetId, t.scorerName] }), index("idx_missing_scores_task").on(t.taskId)],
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

export const webhookDeliveries = sqliteTable(
  "webhook_deliveries",
  {
    webhookName: text("webhook_name").notNull(),
    deliveryId: text("delivery_id").notNull(),
    receivedAt: text("received_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.webhookName, t.deliveryId] })],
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
    activeOrganizationId: text("active_organization_id"),
    activeTeamId: text("active_team_id"),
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

// ---------------------------------------------------------------------------
// Multi-tenant organizations, teams and memberships (Better Auth organization
// plugin tables plus DeepFactory workspace membership and settings)
// ---------------------------------------------------------------------------

export const organizations = sqliteTable(
  "organizations",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    slug: text("slug").notNull().unique(),
    logo: text("logo"),
    metadata: text("metadata"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }),
  },
  (t) => [index("idx_organizations_slug").on(t.slug)],
);

export const organizationSettings = sqliteTable("organization_settings", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organizations.id, { onDelete: "cascade" }),
  settingsJson: text("settings_json").notNull().default("{}"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const organizationFactorySettings = sqliteTable("organization_factory_settings", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organizations.id, { onDelete: "cascade" }),
  allowTeamFactoryOverride: integer("allow_team_factory_override").notNull().default(0),
  defaultFactoryJson: text("default_factory_json"),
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
  factoryJson: text("factory_json"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const organizationMembers = sqliteTable(
  "organization_members",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => authUsers.id, { onDelete: "cascade" }),
    role: text("role").notNull().default("member"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    index("idx_organization_members_org").on(t.organizationId),
    index("idx_organization_members_user").on(t.userId),
    uniqueIndex("idx_organization_members_org_user_uniq").on(t.organizationId, t.userId),
  ],
);

export const teams = sqliteTable(
  "teams",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    memberCount: integer("member_count").notNull().default(0),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }),
  },
  (t) => [index("idx_teams_org").on(t.organizationId)],
);

export const teamMembers = sqliteTable(
  "team_members",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => authUsers.id, { onDelete: "cascade" }),
    role: text("role").notNull().default("member"),
    membershipKey: text("membership_key").unique(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    index("idx_team_members_team").on(t.teamId),
    index("idx_team_members_user").on(t.userId),
    uniqueIndex("idx_team_members_team_user_uniq").on(t.teamId, t.userId),
  ],
);

export const organizationInvitations = sqliteTable(
  "organization_invitations",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    role: text("role"),
    teamId: text("team_id"),
    status: text("status").notNull().default("pending"),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    inviterId: text("inviter_id")
      .notNull()
      .references(() => authUsers.id, { onDelete: "cascade" }),
  },
  (t) => [index("idx_organization_invitations_org").on(t.organizationId)],
);

export const workspaceMembers = sqliteTable(
  "workspace_members",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => authUsers.id, { onDelete: "cascade" }),
    role: text("role").notNull().default("viewer"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [
    index("idx_workspace_members_ws").on(t.workspaceId),
    index("idx_workspace_members_user").on(t.userId),
    uniqueIndex("idx_workspace_members_ws_user_uniq").on(t.workspaceId, t.userId),
  ],
);

export const betterAuthSchema = {
  user: authUsers,
  session: authSessions,
  account: authAccounts,
  verification: authVerifications,
  organization: organizations,
  member: organizationMembers,
  invitation: organizationInvitations,
  team: teams,
  teamMember: teamMembers,
};
