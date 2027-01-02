import { randomUUID } from "node:crypto";
import { drizzle as drizzlePgProxy } from "drizzle-orm/pg-proxy";
import * as pgAuthSchema from "./schema-pg.ts";
import type {
  AttachmentRef,
  BenchmarkRunRecord,
  BenchmarkRunStatus,
  AuthInvitationInput,
  AuthInvitationRecord,
  AuthStore,
  AuthUserRecord,
  PersonalApiKeyInput,
  PersonalApiKeyRecord,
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
  LibraryDocumentAuthorKind,
  LibraryDocumentListFilter,
  LibraryDocumentRecord,
  LibraryDocumentRevisionRecord,
  LibraryDocumentRollbackInput,
  LibraryDocumentUpsertInput,
  TaskCreateInput,
  TaskListFilter,
  TaskPriority,
  TaskPrRef,
  TaskRecord,
  TaskStatus,
  TaskUpdatePatch,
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
  BlueprintRunRecord,
  BlueprintRunRetry,
  BlueprintRunSessionRecord,
  BlueprintRunStartHold,
  BlueprintRunStatus,
  BlueprintRunStep,
  UsageMetrics,
  UserQuestionAnswer,
  UserQuestionRecord,
  WebhookDeliveryRecord,
  IdempotencyKeyRecord,
  NotificationSubscriptionRecord,
  NotificationSubscriptionInput,
  NotificationSubscriptionPatch,
  NotificationDeliveryRecord,
  NotificationDeliveryInput,
  NotificationDeliveryFailure,
  NotificationDeliveryCompletion,
  FactoryScheduleRecord,
  FactoryScheduleInput,
  FactorySchedulePatch,
  WorkflowJobRecord,
  WorkflowJobInput,
  WorkflowJobPatch,
  WorkflowWorkerRecord,
  WorkflowStepRecord,
  WorkflowStepPatch,
  WorkflowJobLimits,
  WorkflowJobCompletion,
  WorkflowStepCompletion,
  AuditEventRecord,
  AuditEventInput,
  AuditEventListFilter,
  BudgetSettingsOverrides,
  BudgetSettingsSaveInput,
  SavedBudgetSettingsRecord,
  PageCursor,
  FactoryDefinitionMode,
  FactoryKind,
  FactoryListFilter,
  FactoryMemberRecord,
  FactoryMessageRecord,
  FactoryMessageRole,
  FactoryRecord,
  FactoryUserContextPatch,
  FactoryUserContextRecord,
  FactoryStatus,
  FactoryUpdatePatch,
  FactoryDefinitionConfig,
  FactoryResolution,
  OrganizationFactorySettingsRecord,
  OrganizationMemberRecord,
  OrganizationRecord,
  OrganizationRole,
  ScopedInvitationRecord,
  ScopedInvitationTargetType,
  TeamFactoryOverrideRecord,
  TeamMemberRecord,
  TeamRecord,
  TeamRole,
  TenancyStore,
} from "@deepagentsdk/factory-protocol";
import { jobCompletionAction, jobCompletionEvents, stepCompletionEvent, stepWinner } from "./workflow-completion.ts";
import { getRepoKey, VersionConflictError } from "@deepagentsdk/factory-protocol";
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

function parseBudgetSettingsPayload(raw: unknown): BudgetSettingsOverrides {
  const parsed = parseJson<unknown>(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  return parsed as BudgetSettingsOverrides;
}

function mapBlueprintRunRow(row: Record<string, unknown>): BlueprintRunRecord {
  return {
    id: String(row.id),
    snapshotId: String(row.snapshot_id),
    ...(row.factory_id ? { factoryId: String(row.factory_id) } : {}),
    triggerSource: String(row.trigger_source),
    ...(row.trigger_payload != null
      ? { triggerPayload: parseJson<Record<string, unknown>>(row.trigger_payload) }
      : {}),
    prompt: String(row.prompt),
    ...(row.attachments_json != null && row.attachments_json !== "[]"
      ? { attachments: parseJson<AttachmentRef[]>(row.attachments_json) }
      : {}),
    status: String(row.status) as BlueprintRunStatus,
    scopeStack: parseJson<ScopeFrame[]>(row.scope_stack),
    ...(row.error_message ? { errorMessage: String(row.error_message) } : {}),
    ...(row.budget != null ? { budget: parseJson<TaskBudget>(row.budget) } : {}),
    ...(row.definition_source != null
      ? { definitionSource: parseJson<FactorySource>(row.definition_source) }
      : {}),
    ...(row.factory_resolution != null
      ? { factoryResolution: parseJson<FactoryResolution>(row.factory_resolution) }
      : {}),
    ...(row.retried_at != null ? { retriedAt: asIso(row.retried_at) } : {}),
    ...(row.task_creation_owner != null ? { awaitingTaskCreation: true } : {}),
    version: Number(row.version ?? 0),
    createdAt: asIso(row.created_at),
    updatedAt: asIso(row.updated_at),
  };
}

function mapRunRow(row: Record<string, unknown>): RunRecord {
  return {
    id: String(row.id),
    ...(row.blueprint_run_id ? { blueprintRunId: String(row.blueprint_run_id) } : {}),
    ...(row.factory_id ? { factoryId: String(row.factory_id) } : {}),
    ...(row.parent_run_id ? { parentRunId: String(row.parent_run_id) } : {}),
    ...(row.session_id ? { sessionId: String(row.session_id) } : {}),
    scopePath: row.scope_path != null ? parseJson<string[]>(row.scope_path) : [],
    ...(row.stage_name ? { stageName: String(row.stage_name) } : {}),
    ...(row.title ? { title: String(row.title) } : {}),
    ...(row.trigger_source ? { triggerSource: String(row.trigger_source) } : {}),
    ...(row.external_ref ? { externalRef: String(row.external_ref) } : {}),
    ...(row.definition_name ? { definitionName: String(row.definition_name) } : {}),
    ...(row.factory_snapshot_id ? { factorySnapshotId: String(row.factory_snapshot_id) } : {}),
    ...(row.definition_source != null
      ? { definitionSource: parseJson<FactorySource>(row.definition_source) }
      : {}),
    ...(row.factory_resolution != null
      ? { factoryResolution: parseJson<FactoryResolution>(row.factory_resolution) }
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

function mapTaskSessionRow(row: Record<string, unknown>): BlueprintRunSessionRecord {
  return {
    id: String(row.id),
    blueprintRunId: String(row.blueprint_run_id),
    workerName: String(row.worker_name),
    ...(row.is_root ? { isRoot: true } : {}),
    ...(row.parent_session_id ? { parentSessionId: String(row.parent_session_id) } : {}),
    scopePath: row.scope_path != null ? parseJson<string[]>(row.scope_path) : [],
    ...(row.primary_run_id ? { primaryRunId: String(row.primary_run_id) } : {}),
    ...(row.harness_session_id ? { harnessSessionId: String(row.harness_session_id) } : {}),
    ...(row.latest_snapshot_key ? { latestSnapshotKey: String(row.latest_snapshot_key) } : {}),
    ...(row.latest_run_id ? { latestRunId: String(row.latest_run_id) } : {}),
    createdAt: asIso(row.created_at),
    updatedAt: asIso(row.updated_at),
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
    ...(row.attachments_json != null && row.attachments_json !== "[]"
      ? { attachments: parseJson<AttachmentRef[]>(row.attachments_json) }
      : {}),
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
    blueprintRunId: String(row.blueprint_run_id),
    runId: String(row.run_id),
    stageName: String(row.stage_name),
    gateName: String(row.gate_name),
    ...(row.kind ? { kind: String(row.kind) as GateRecord["kind"] } : {}),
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

function mapUserQuestionRow(row: Record<string, unknown>): UserQuestionRecord {
  return {
    id: String(row.id),
    ...(row.run_id != null ? { runId: String(row.run_id) } : {}),
    ...(row.blueprint_run_id != null ? { blueprintRunId: String(row.blueprint_run_id) } : {}),
    ...(row.factory_id != null ? { factoryId: String(row.factory_id) } : {}),
    ...(row.user_id != null ? { userId: String(row.user_id) } : {}),
    questions: parseJson<UserQuestionRecord["questions"]>(row.questions_json),
    status: String(row.status) as UserQuestionRecord["status"],
    ...(row.answers_json != null
      ? { answers: parseJson<UserQuestionRecord["answers"]>(row.answers_json) }
      : {}),
    ...(row.answered_by != null ? { answeredBy: String(row.answered_by) } : {}),
    createdAt: asIso(row.created_at),
    ...(row.answered_at != null ? { answeredAt: asIso(row.answered_at) } : {}),
  };
}

function clampLimit(limit: number | undefined, defaultLimit: number, maxLimit = 200): number {
  if (limit === undefined || !Number.isFinite(limit)) return defaultLimit;
  return Math.max(1, Math.min(Math.floor(limit), maxLimit));
}

function pushDescCursor(
  conds: string[],
  params: unknown[],
  nextIdx: () => number,
  columns: Array<{ column: string; value: string | undefined; cast?: string }>,
  idColumn: string,
  id: string,
): void {
  const placeholders = columns.map(({ value, cast }) => {
    const ph = `$${nextIdx()}${cast ? `::${cast}` : ""}`;
    params.push(value ?? "");
    return ph;
  });
  const idPh = `$${nextIdx()}`;
  params.push(id);
  const terms: string[] = [];
  for (let i = 0; i < columns.length; i++) {
    const parts = columns.slice(0, i).map((c, j) => `${c.column} = ${placeholders[j]}`);
    parts.push(`${columns[i]!.column} < ${placeholders[i]}`);
    terms.push(`(${parts.join(" AND ")})`);
  }
  const allEq = columns.map((c, j) => `${c.column} = ${placeholders[j]}`);
  allEq.push(`${idColumn} < ${idPh}`);
  terms.push(`(${allEq.join(" AND ")})`);
  conds.push(`(${terms.join(" OR ")})`);
}

function mapFactoryScheduleRow(row: Record<string, unknown>): FactoryScheduleRecord {
  return {
    id: String(row.id),
    factoryId: String(row.factory_id),
    name: String(row.name),
    ...(row.description != null ? { description: String(row.description) } : {}),
    cron: String(row.cron),
    enabled: row.enabled === true || row.enabled === 1 || row.enabled === "t",
    kind: (String(row.kind) === "blueprint" ? "blueprint" : "agent") as FactoryScheduleRecord["kind"],
    launch: parseJson<FactoryScheduleRecord["launch"]>(String(row.launch_json ?? "{}")),
    ...(row.last_run_at != null ? { lastRunAt: asIso(row.last_run_at) } : {}),
    ...(row.last_run_id != null ? { lastRunId: String(row.last_run_id) } : {}),
    ...(row.last_error != null ? { lastError: String(row.last_error) } : {}),
    ...(row.created_by != null ? { createdBy: String(row.created_by) } : {}),
    createdAt: asIso(row.created_at),
    updatedAt: asIso(row.updated_at),
  };
}

function mapWorkflowJobRow(row: Record<string, unknown>): WorkflowJobRecord {
  return {
    id: String(row.id),
    parentRunId: String(row.parent_run_id),
    ...(row.factory_id != null ? { factoryId: String(row.factory_id) } : {}),
    planRevision: Number(row.plan_revision),
    status: String(row.status) as WorkflowJobRecord["status"],
    script: String(row.script),
    args: parseJson<unknown>(row.args_json ?? "{}"),
    limits: parseJson<WorkflowJobLimits>(row.limits_json ?? "{}"),
    ...(row.graph_json != null ? { graph: parseJson<WorkflowJobRecord["graph"]>(row.graph_json) } : {}),
    ...(row.result_json != null ? { result: parseJson<unknown>(row.result_json) } : {}),
    ...(row.error != null ? { error: String(row.error) } : {}),
    ...(row.lease_owner != null ? { leaseOwner: String(row.lease_owner) } : {}),
    ...(row.lease_expires_at != null ? { leaseExpiresAt: asIso(row.lease_expires_at) } : {}),
    createdAt: asIso(row.created_at),
    ...(row.started_at != null ? { startedAt: asIso(row.started_at) } : {}),
    ...(row.finished_at != null ? { finishedAt: asIso(row.finished_at) } : {}),
    updatedAt: asIso(row.updated_at),
  };
}

function mapWorkflowWorkerRow(row: Record<string, unknown>): WorkflowWorkerRecord {
  return {
    id: String(row.id),
    jobId: String(row.job_id),
    parentRunId: String(row.parent_run_id),
    name: String(row.name),
    spec: parseJson<Record<string, unknown>>(row.spec_json ?? "{}"),
    createdAt: asIso(row.created_at),
  };
}

function mapWorkflowStepRow(row: Record<string, unknown>): WorkflowStepRecord {
  return {
    id: String(row.id),
    jobId: String(row.job_id),
    parentRunId: String(row.parent_run_id),
    ordinal: Number(row.ordinal),
    callHash: String(row.call_hash),
    workerName: String(row.worker_name),
    ...(row.title != null ? { title: String(row.title) } : {}),
    ...(row.node_id != null ? { nodeId: String(row.node_id) } : {}),
    prompt: String(row.prompt),
    ...(row.schema_json != null
      ? { schema: parseJson<Record<string, unknown>>(row.schema_json) }
      : {}),
    changes: String(row.changes) === "apply" ? "apply" : "none",
    ...(row.child_run_id != null ? { childRunId: String(row.child_run_id) } : {}),
    status: String(row.status) as WorkflowStepRecord["status"],
    ...(row.result_json != null ? { result: parseJson<unknown>(row.result_json) } : {}),
    ...(row.error != null ? { error: String(row.error) } : {}),
    ...(row.usage_json != null ? { usage: parseJson<WorkflowStepRecord["usage"]>(row.usage_json) } : {}),
    createdAt: asIso(row.created_at),
    ...(row.started_at != null ? { startedAt: asIso(row.started_at) } : {}),
    ...(row.finished_at != null ? { finishedAt: asIso(row.finished_at) } : {}),
  };
}

function mapFactoryRow(row: Record<string, unknown>): FactoryRecord {
  return {
    id: String(row.id),
    name: String(row.name),
    ...(row.goal != null ? { goal: String(row.goal) } : {}),
    ...(row.instructions != null ? { instructions: String(row.instructions) } : {}),
    definitionMode: String(row.definition_mode ?? "auto") as FactoryDefinitionMode,
    ...(row.definition_name != null ? { definitionName: String(row.definition_name) } : {}),
    ...(row.definition_source_json != null
      ? { definitionSource: parseJson<FactorySource>(row.definition_source_json) }
      : {}),
    ...(row.organization_id != null ? { organizationId: String(row.organization_id) } : {}),
    ...(row.team_id != null ? { teamId: String(row.team_id) } : {}),
    ...(row.owner_user_id != null ? { ownerUserId: String(row.owner_user_id) } : {}),
    kind: (row.kind === "private" ? "private" : "shared") as FactoryKind,
    repos: row.repos_json != null ? parseJson<RunRepoSpec[]>(row.repos_json) : [],
    status: String(row.status ?? "active") as FactoryStatus,
    version: Number(row.version ?? 0),
    ...(row.lease_owner != null ? { leaseOwner: String(row.lease_owner) } : {}),
    ...(row.lease_expires_at != null ? { leaseExpiresAt: asIso(row.lease_expires_at) } : {}),
    ...(row.last_wake_at != null ? { lastWakeAt: asIso(row.last_wake_at) } : {}),
    wakeCountWindow: Number(row.wake_count_window ?? 0),
    ...(row.wake_window_started_at != null
      ? { wakeWindowStartedAt: asIso(row.wake_window_started_at) }
      : {}),
    ...(row.session_summary != null ? { sessionSummary: String(row.session_summary) } : {}),
    createdAt: asIso(row.created_at),
    updatedAt: asIso(row.updated_at),
  };
}

function mapFactoryMessageRow(row: Record<string, unknown>): FactoryMessageRecord {
  return {
    id: String(row.id),
    factoryId: String(row.factory_id),
    seq: Number(row.seq),
    role: String(row.role) as FactoryMessageRole,
    content: String(row.content),
    ...(row.attachments_json != null && row.attachments_json !== "[]"
      ? { attachments: parseJson<AttachmentRef[]>(row.attachments_json) }
      : {}),
    ...(row.user_id != null ? { userId: String(row.user_id) } : {}),
    ...(row.tool_calls_json != null ? { toolCalls: parseJson<unknown[]>(row.tool_calls_json) } : {}),
    ...(row.trigger_event_ids_json != null
      ? { triggerEventIds: parseJson<string[]>(row.trigger_event_ids_json) }
      : {}),
    ...(row.usage_json != null ? { usage: parseJson<UsageMetrics>(row.usage_json) } : {}),
    createdAt: asIso(row.created_at),
  };
}

function mapCoordinatorEventRow(row: Record<string, unknown>): CoordinatorEventRecord {
  return {
    id: String(row.id),
    factoryId: String(row.factory_id),
    kind: String(row.kind) as CoordinatorEventKind,
    ...(row.dedupe_key != null ? { dedupeKey: String(row.dedupe_key) } : {}),
    ...(row.user_id != null ? { userId: String(row.user_id) } : {}),
    payload: parseJson<Record<string, unknown>>(row.payload_json),
    status: String(row.status) as CoordinatorEventStatus,
    attempts: Number(row.attempts ?? 0),
    availableAt: asIso(row.available_at),
    ...(row.error_message != null ? { errorMessage: String(row.error_message) } : {}),
    createdAt: asIso(row.created_at),
    ...(row.processed_at != null ? { processedAt: asIso(row.processed_at) } : {}),
  };
}

function mapFactoryUserContextRow(row: Record<string, unknown>): FactoryUserContextRecord {
  return {
    factoryId: String(row.factory_id),
    userId: String(row.user_id),
    preferences:
      typeof row.preferences_json === "string"
        ? parseJson<Record<string, unknown>>(row.preferences_json)
        : ((row.preferences_json as Record<string, unknown> | null) ?? {}),
    ...(row.session_summary != null ? { sessionSummary: String(row.session_summary) } : {}),
    createdAt: asIso(row.created_at),
    updatedAt: asIso(row.updated_at),
  };
}

function escapeLikePattern(prefix: string): string {
  return prefix.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function mergeTaskLinkIds(...lists: Array<string[] | undefined>): string[] {
  const out: string[] = [];
  for (const list of lists) {
    for (const id of list ?? []) {
      if (!out.includes(id)) out.push(id);
    }
  }
  return out;
}

function mapTaskRow(row: Record<string, unknown>): TaskRecord {
  return {
    id: String(row.id),
    factoryId: String(row.factory_id),
    taskKey: String(row.task_key),
    ...(row.parent_task_id != null ? { parentTaskId: String(row.parent_task_id) } : {}),
    title: String(row.title),
    ...(row.description != null ? { description: String(row.description) } : {}),
    status: String(row.status ?? "queued") as TaskStatus,
    priority: String(row.priority ?? "medium") as TaskPriority,
    tags: row.tags_json != null ? parseJson<string[]>(row.tags_json) : [],
    ...(row.notes != null ? { notes: String(row.notes) } : {}),
    ...(row.attachments_json != null && row.attachments_json !== "[]"
      ? { attachments: parseJson<AttachmentRef[]>(row.attachments_json) }
      : {}),
    linkedRunIds: row.linked_run_ids_json != null ? parseJson<string[]>(row.linked_run_ids_json) : [],
    prRefs: row.pr_refs_json != null ? parseJson<TaskPrRef[]>(row.pr_refs_json) : [],
    ...(row.factory_resolution != null
      ? { factoryResolution: parseJson<FactoryResolution>(row.factory_resolution) }
      : {}),
    version: Number(row.version ?? 0),
    createdAt: asIso(row.created_at),
    updatedAt: asIso(row.updated_at),
  };
}

function mapLibraryDocumentRow(row: Record<string, unknown>): LibraryDocumentRecord {
  return {
    id: String(row.id),
    factoryId: String(row.factory_id),
    path: String(row.path),
    contentType: String(row.content_type),
    blobKey: String(row.blob_key),
    sizeBytes: Number(row.size_bytes),
    version: Number(row.version ?? 1),
    etag: String(row.etag),
    authorKind: String(row.author_kind) as LibraryDocumentAuthorKind,
    ...(row.author_run_id != null ? { authorRunId: String(row.author_run_id) } : {}),
    createdAt: asIso(row.created_at),
    updatedAt: asIso(row.updated_at),
  };
}

function mapLibraryDocumentRevisionRow(
  row: Record<string, unknown>,
): LibraryDocumentRevisionRecord {
  return {
    id: String(row.id),
    documentId: String(row.document_id),
    version: Number(row.version),
    blobKey: String(row.blob_key),
    sizeBytes: Number(row.size_bytes),
    authorKind: String(row.author_kind) as LibraryDocumentAuthorKind,
    ...(row.author_run_id != null ? { authorRunId: String(row.author_run_id) } : {}),
    ...(row.summary != null ? { summary: String(row.summary) } : {}),
    createdAt: asIso(row.created_at),
  };
}

/** Whether no unfinished Blueprint task takes care of the run. */
const RUN_IS_FREE = `(blueprint_run_id IS NULL OR EXISTS (
  SELECT 1 FROM blueprint_runs
  WHERE blueprint_runs.id = runs.blueprint_run_id AND blueprint_runs.status IN ('completed', 'failed', 'cancelled')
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
  SELECT id FROM runs WHERE blueprint_run_id = $1
  UNION
  SELECT runs.id FROM runs JOIN tree ON runs.parent_run_id = tree.id
)`;

/** Runs of a task that someone has answered an approval of, and that wait for no other. */
const ANSWERED_RUNS = `SELECT id FROM runs
  WHERE blueprint_run_id = $1 AND status = 'paused_on_gate' AND NOT EXISTS (
    SELECT 1 FROM gates WHERE gates.run_id = runs.id AND gates.status = 'open'
  )`;

/**
 * Multi-replica PostgreSQL StateStore supporting self-hosted Postgres & Azure PostgreSQL Flexible Server.
 * Uses `FOR UPDATE SKIP LOCKED` for contention-free task/run leases and optional `NOTIFY` fan-out.
 */


function mapPgAuthUserRow(row: Record<string, unknown>): AuthUserRecord {
  return {
    id: String(row.id),
    name: String(row.name),
    email: String(row.email),
    emailVerified: Boolean(row.email_verified),
    ...(row.image != null ? { image: String(row.image) } : {}),
    role: row.role === "admin" || row.role === "viewer" || row.role === "operator" ? row.role : "member",
    disabled: Boolean(row.disabled),
    createdAt: asIso(row.created_at),
    updatedAt: asIso(row.updated_at),
  };
}

function mapPgInvitationRow(row: Record<string, unknown>): AuthInvitationRecord {
  return {
    id: String(row.id),
    email: String(row.email),
    role: row.role === "admin" ? "admin" : "member",
    tokenHash: String(row.token_hash),
    ...(row.invited_by != null ? { invitedBy: String(row.invited_by) } : {}),
    ...(row.expires_at != null ? { expiresAt: String(row.expires_at) } : {}),
    ...(row.accepted_at != null ? { acceptedAt: String(row.accepted_at) } : {}),
    ...(row.accepted_by != null ? { acceptedBy: String(row.accepted_by) } : {}),
    ...(row.revoked_at != null ? { revokedAt: String(row.revoked_at) } : {}),
    createdAt: String(row.created_at),
  };
}

function mapPgPersonalApiKeyRow(row: Record<string, unknown>): PersonalApiKeyRecord {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    name: String(row.name),
    keyHash: String(row.key_hash),
    keyPrefix: String(row.key_prefix),
    createdAt: String(row.created_at),
    ...(row.last_used_at != null ? { lastUsedAt: String(row.last_used_at) } : {}),
    ...(row.revoked_at != null ? { revokedAt: String(row.revoked_at) } : {}),
    ...(row.expires_at != null ? { expiresAt: String(row.expires_at) } : {}),
  };
}

function createPgAuthStore(pg: PgQueryExecutor): AuthStore {
  let betterAuthDb: ReturnType<typeof drizzlePgProxy> | null = null;
  return {
    getBetterAuthDatabase() {
      betterAuthDb ??= drizzlePgProxy(
        async (sql, params) => {
          const res = await pg.query(sql, params);
          // drizzle's pg-proxy mapper reads rows positionally, so hand it value arrays in column order.
          return { rows: res.rows.map((row) => Object.values(row as Record<string, unknown>)) };
        },
        { schema: pgAuthSchema },
      );
      return {
        provider: "pg",
        db: betterAuthDb,
        schema: pgAuthSchema.betterAuthSchemaPg as unknown as Record<string, unknown>,
      };
    },
    async countUsers() {
      const res = await pg.query(`SELECT COUNT(*)::int AS count FROM auth_users`);
      return Number(res.rows[0]?.count ?? 0);
    },
    async listUsers() {
      const res = await pg.query(`SELECT * FROM auth_users ORDER BY created_at ASC, id ASC`);
      return res.rows.map(mapPgAuthUserRow);
    },
    async getUser(id) {
      const res = await pg.query(`SELECT * FROM auth_users WHERE id = $1`, [id]);
      return res.rows[0] ? mapPgAuthUserRow(res.rows[0]!) : null;
    },
    async getUserByEmail(email) {
      const res = await pg.query(`SELECT * FROM auth_users WHERE lower(email) = lower($1)`, [email]);
      return res.rows[0] ? mapPgAuthUserRow(res.rows[0]!) : null;
    },
    async updateAuthUser(id, patch) {
      const sets: string[] = [];
      const params: unknown[] = [];
      let idx = 1;
      if (patch.name !== undefined) {
        sets.push(`name = $${idx++}`);
        params.push(patch.name);
      }
      if (patch.email !== undefined) {
        sets.push(`email = $${idx++}`);
        params.push(patch.email.toLowerCase());
      }
      if (patch.role !== undefined) {
        sets.push(`role = $${idx++}`);
        params.push(patch.role);
      }
      if (patch.disabled !== undefined) {
        sets.push(`disabled = $${idx++}`);
        params.push(patch.disabled);
      }
      sets.push(`updated_at = $${idx++}`);
      params.push(patch.updatedAt ?? new Date().toISOString());
      params.push(id);
      const res = await pg.query(
        `UPDATE auth_users SET ${sets.join(", ")} WHERE id = $${idx} RETURNING *`,
        params,
      );
      return res.rows[0] ? mapPgAuthUserRow(res.rows[0]!) : null;
    },
    async deleteAuthUser(id) {
      const res = await pg.query(`DELETE FROM auth_users WHERE id = $1`, [id]);
      return (res.rowCount ?? res.rows.length) > 0;
    },
    async createInvitation(input) {
      const id = input.id ?? `inv_${randomUUID().replaceAll("-", "")}`;
      const createdAt = input.createdAt ?? new Date().toISOString();
      const res = await pg.query(
        `INSERT INTO auth_invitations
         (id, email, role, token_hash, invited_by, expires_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        [
          id,
          input.email.toLowerCase(),
          input.role,
          input.tokenHash,
          input.invitedBy ?? null,
          input.expiresAt ?? null,
          createdAt,
        ],
      );
      return mapPgInvitationRow(res.rows[0]!);
    },
    async listInvitations() {
      const res = await pg.query(`SELECT * FROM auth_invitations ORDER BY created_at DESC, id DESC`);
      return res.rows.map(mapPgInvitationRow);
    },
    async getInvitation(id) {
      const res = await pg.query(`SELECT * FROM auth_invitations WHERE id = $1`, [id]);
      return res.rows[0] ? mapPgInvitationRow(res.rows[0]!) : null;
    },
    async getInvitationByTokenHash(tokenHash) {
      const res = await pg.query(`SELECT * FROM auth_invitations WHERE token_hash = $1`, [tokenHash]);
      return res.rows[0] ? mapPgInvitationRow(res.rows[0]!) : null;
    },
    async acceptInvitation(id, userId, acceptedAt) {
      const res = await pg.query(
        `UPDATE auth_invitations SET accepted_at = $1, accepted_by = $2
         WHERE id = $3 AND accepted_at IS NULL AND revoked_at IS NULL`,
        [acceptedAt, userId, id],
      );
      return (res.rowCount ?? res.rows.length) > 0;
    },
    async revokeInvitation(id, revokedAt) {
      const res = await pg.query(
        `UPDATE auth_invitations SET revoked_at = $1
         WHERE id = $2 AND accepted_at IS NULL AND revoked_at IS NULL`,
        [revokedAt, id],
      );
      return (res.rowCount ?? res.rows.length) > 0;
    },
    async updateInvitationToken(id, tokenHash, expiresAt) {
      const res = await pg.query(
        `UPDATE auth_invitations SET token_hash = $1, expires_at = $2
         WHERE id = $3 AND accepted_at IS NULL AND revoked_at IS NULL RETURNING *`,
        [tokenHash, expiresAt ?? null, id],
      );
      return res.rows[0] ? mapPgInvitationRow(res.rows[0]!) : null;
    },
    async createPersonalApiKey(input) {
      const id = input.id ?? `pak_${randomUUID().replaceAll("-", "")}`;
      const createdAt = input.createdAt ?? new Date().toISOString();
      const res = await pg.query(
        `INSERT INTO personal_api_keys (id, user_id, name, key_hash, key_prefix, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        [
          id,
          input.userId,
          input.name,
          input.keyHash,
          input.keyPrefix,
          createdAt,
          input.expiresAt ?? null,
        ],
      );
      return mapPgPersonalApiKeyRow(res.rows[0]!);
    },
    async listPersonalApiKeys(userId) {
      const res = await pg.query(
        `SELECT * FROM personal_api_keys WHERE user_id = $1 ORDER BY created_at DESC, id DESC`,
        [userId],
      );
      return res.rows.map(mapPgPersonalApiKeyRow);
    },
    async findPersonalApiKeyByHash(keyHash) {
      const res = await pg.query(`SELECT * FROM personal_api_keys WHERE key_hash = $1`, [keyHash]);
      return res.rows[0] ? mapPgPersonalApiKeyRow(res.rows[0]!) : null;
    },
    async touchPersonalApiKey(id, lastUsedAt) {
      await pg.query(`UPDATE personal_api_keys SET last_used_at = $1 WHERE id = $2`, [
        lastUsedAt,
        id,
      ]);
    },
    async revokePersonalApiKey(id, userId, revokedAt) {
      const res = await pg.query(
        `UPDATE personal_api_keys SET revoked_at = $1
         WHERE id = $2 AND user_id = $3 AND revoked_at IS NULL`,
        [revokedAt, id, userId],
      );
      return (res.rowCount ?? res.rows.length) > 0;
    },
  };
}


function mapPgOrganizationRow(row: Record<string, unknown>): OrganizationRecord {
  return {
    id: String(row.id),
    name: String(row.name),
    ...(row.slug != null ? { slug: String(row.slug) } : {}),
    ...(row.created_by != null ? { createdBy: String(row.created_by) } : {}),
    createdAt: asIso(row.created_at),
    updatedAt: asIso(row.updated_at),
  };
}

function mapPgOrganizationMemberRow(row: Record<string, unknown>): OrganizationMemberRecord {
  const role: OrganizationRole =
    row.role === "owner" || row.role === "admin" ? row.role : "member";
  return {
    organizationId: String(row.organization_id),
    userId: String(row.user_id),
    role,
    createdAt: asIso(row.created_at),
  };
}

function mapPgTeamRow(row: Record<string, unknown>): TeamRecord {
  return {
    id: String(row.id),
    organizationId: String(row.organization_id),
    name: String(row.name),
    createdAt: asIso(row.created_at),
    updatedAt: asIso(row.updated_at),
  };
}

function mapPgTeamMemberRow(row: Record<string, unknown>): TeamMemberRecord {
  return {
    teamId: String(row.team_id),
    userId: String(row.user_id),
    role: row.role === "admin" ? "admin" : "member",
    createdAt: asIso(row.created_at),
  };
}

function mapPgFactoryMemberRow(row: Record<string, unknown>): FactoryMemberRecord {
  const role =
    row.role === "owner" || row.role === "manager" || row.role === "approver" || row.role === "viewer"
      ? row.role
      : "viewer";
  return {
    factoryId: String(row.factory_id),
    userId: String(row.user_id),
    role,
    createdAt: asIso(row.created_at),
  };
}

function mapPgScopedInvitationRow(row: Record<string, unknown>): ScopedInvitationRecord {
  const targetType: ScopedInvitationTargetType =
    row.target_type === "organization" || row.target_type === "team" ? row.target_type : "factory";
  return {
    id: String(row.id),
    tokenHash: String(row.token_hash),
    email: String(row.email),
    targetType,
    targetId: String(row.target_id),
    role: String(row.role),
    ...(row.invited_by != null ? { invitedBy: String(row.invited_by) } : {}),
    ...(row.expires_at != null ? { expiresAt: String(row.expires_at) } : {}),
    ...(row.accepted_at != null ? { acceptedAt: String(row.accepted_at) } : {}),
    ...(row.accepted_by != null ? { acceptedBy: String(row.accepted_by) } : {}),
    ...(row.revoked_at != null ? { revokedAt: String(row.revoked_at) } : {}),
    createdAt: asIso(row.created_at),
  };
}

function createPgTenancyStore(pg: PgQueryExecutor): TenancyStore {
  const upsertFactoryMember = async (
    factoryId: string,
    userId: string,
    role: string,
    createdAt?: string,
  ): Promise<FactoryMemberRecord> => {
    const now = createdAt ?? new Date().toISOString();
    const res = await pg.query(
      `INSERT INTO factory_members (factory_id, user_id, role, created_at)
       VALUES ($1, $2, $3, $4::timestamptz)
       ON CONFLICT (factory_id, user_id) DO UPDATE SET role = EXCLUDED.role
       RETURNING *`,
      [factoryId, userId, role, now],
    );
    return mapPgFactoryMemberRow(res.rows[0]!);
  };

  return {
    async ensureDefaultOrganization(input) {
      const membership = await pg.query(
        `SELECT o.* FROM organizations o
         JOIN organization_members m ON m.organization_id = o.id
         WHERE m.user_id = $1 AND m.role IN ('owner', 'admin')
         ORDER BY o.created_at ASC, o.id ASC LIMIT 1`,
        [input.ownerUserId],
      );
      const now = new Date().toISOString();
      const unownedCountRes = await pg.query(
        `SELECT COUNT(*)::int AS count FROM factories
         WHERE organization_id IS NULL AND COALESCE(kind, 'shared') = 'shared'`,
      );
      const legacyMigration = Number(unownedCountRes.rows[0]?.count ?? 0) > 0;
      let org: OrganizationRecord;
      if (membership.rows[0]) {
        org = mapPgOrganizationRow(membership.rows[0]);
      } else {
        const orgId = legacyMigration ? "org-default" : `org-${randomUUID().slice(0, 8)}`;
        const orgName = legacyMigration
          ? "Default Organization"
          : input.ownerName?.trim()
            ? `${input.ownerName.trim()}'s Organization`
            : "Default Organization";
        await pg.query(
          `INSERT INTO organizations (id, name, slug, created_by, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5::timestamptz, $5::timestamptz)
           ON CONFLICT (id) DO NOTHING`,
          [orgId, orgName, legacyMigration ? "default" : null, input.ownerUserId, now],
        );
        await pg.query(
          `INSERT INTO organization_members (organization_id, user_id, role, created_at)
           VALUES ($1, $2, 'owner', $3::timestamptz)
           ON CONFLICT (organization_id, user_id) DO UPDATE SET role = 'owner'`,
          [orgId, input.ownerUserId, now],
        );
        const orgRes = await pg.query(`SELECT * FROM organizations WHERE id = $1`, [orgId]);
        org = mapPgOrganizationRow(orgRes.rows[0]!);
      }
      let teamRes = await pg.query(
        `SELECT * FROM teams WHERE organization_id = $1 ORDER BY created_at ASC, id ASC LIMIT 1`,
        [org.id],
      );
      if (!teamRes.rows[0]) {
        const teamId = legacyMigration ? "team-default" : `team-${randomUUID().slice(0, 8)}`;
        await pg.query(
          `INSERT INTO teams (id, organization_id, name, created_at, updated_at)
           VALUES ($1, $2, 'Default Team', $3::timestamptz, $3::timestamptz)
           ON CONFLICT (id) DO NOTHING`,
          [teamId, org.id, now],
        );
        teamRes = await pg.query(`SELECT * FROM teams WHERE id = $1`, [teamId]);
      }
      const team = mapPgTeamRow(teamRes.rows[0]!);
      await pg.query(
        `INSERT INTO team_members (team_id, user_id, role, created_at)
         VALUES ($1, $2, 'admin', $3::timestamptz)
         ON CONFLICT (team_id, user_id) DO NOTHING`,
        [team.id, input.ownerUserId, now],
      );
      const unowned = await pg.query(
        `SELECT * FROM factories WHERE organization_id IS NULL AND COALESCE(kind, 'shared') = 'shared'`,
      );
      for (const factory of unowned.rows) {
        const owner = factory.owner_user_id ? String(factory.owner_user_id) : input.ownerUserId;
        await pg.query(
          `UPDATE factories
           SET organization_id = $1, team_id = $2, owner_user_id = COALESCE(owner_user_id, $3),
               kind = COALESCE(kind, 'shared'), updated_at = $4::timestamptz
           WHERE id = $5`,
          [org.id, team.id, owner, now, String(factory.id)],
        );
        await upsertFactoryMember(String(factory.id), owner, "owner", now);
      }
      return { organization: org, team };
    },

    async listOrganizations() {
      const res = await pg.query(`SELECT * FROM organizations ORDER BY created_at ASC, id ASC`);
      return res.rows.map(mapPgOrganizationRow);
    },
    async getOrganization(id) {
      const res = await pg.query(`SELECT * FROM organizations WHERE id = $1`, [id]);
      return res.rows[0] ? mapPgOrganizationRow(res.rows[0]) : null;
    },
    async createOrganization(input) {
      const id = input.id ?? `org-${randomUUID().slice(0, 8)}`;
      const now = input.createdAt ?? new Date().toISOString();
      const res = await pg.query(
        `INSERT INTO organizations (id, name, slug, created_by, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5::timestamptz, $5::timestamptz) RETURNING *`,
        [id, input.name, input.slug ?? null, input.createdBy ?? null, now],
      );
      return mapPgOrganizationRow(res.rows[0]!);
    },
    async updateOrganization(id, patch) {
      const sets: string[] = ["updated_at = $1::timestamptz"];
      const params: unknown[] = [patch.updatedAt ?? new Date().toISOString()];
      let idx = 2;
      if (patch.name !== undefined) {
        sets.push(`name = $${idx++}`);
        params.push(patch.name);
      }
      if (patch.slug !== undefined) {
        sets.push(`slug = $${idx++}`);
        params.push(patch.slug);
      }
      params.push(id);
      const res = await pg.query(
        `UPDATE organizations SET ${sets.join(", ")} WHERE id = $${idx} RETURNING *`,
        params,
      );
      return res.rows[0] ? mapPgOrganizationRow(res.rows[0]) : null;
    },
    async deleteOrganization(id) {
      const res = await pg.query(`DELETE FROM organizations WHERE id = $1`, [id]);
      return (res.rowCount ?? res.rows.length) > 0;
    },

    async listOrganizationMembers(organizationId) {
      const res = await pg.query(
        `SELECT * FROM organization_members WHERE organization_id = $1 ORDER BY created_at ASC, user_id ASC`,
        [organizationId],
      );
      return res.rows.map(mapPgOrganizationMemberRow);
    },
    async getOrganizationMember(organizationId, userId) {
      const res = await pg.query(
        `SELECT * FROM organization_members WHERE organization_id = $1 AND user_id = $2`,
        [organizationId, userId],
      );
      return res.rows[0] ? mapPgOrganizationMemberRow(res.rows[0]) : null;
    },
    async upsertOrganizationMember(organizationId, userId, role, createdAt) {
      const now = createdAt ?? new Date().toISOString();
      const res = await pg.query(
        `INSERT INTO organization_members (organization_id, user_id, role, created_at)
         VALUES ($1, $2, $3, $4::timestamptz)
         ON CONFLICT (organization_id, user_id) DO UPDATE SET role = EXCLUDED.role
         RETURNING *`,
        [organizationId, userId, role, now],
      );
      return mapPgOrganizationMemberRow(res.rows[0]!);
    },
    async removeOrganizationMember(organizationId, userId) {
      const res = await pg.query(
        `DELETE FROM organization_members WHERE organization_id = $1 AND user_id = $2`,
        [organizationId, userId],
      );
      return (res.rowCount ?? res.rows.length) > 0;
    },
    async listOrganizationMembershipsForUser(userId) {
      const res = await pg.query(
        `SELECT * FROM organization_members WHERE user_id = $1 ORDER BY created_at ASC`,
        [userId],
      );
      return res.rows.map(mapPgOrganizationMemberRow);
    },

    async getOrganizationFactorySettings(organizationId) {
      const res = await pg.query(
        `SELECT * FROM organization_factory_settings WHERE organization_id = $1`,
        [organizationId],
      );
      const row = res.rows[0];
      if (!row) {
        const now = new Date().toISOString();
        return {
          organizationId,
          allowTeamDefinitionOverride: false,
          defaultFactoryDefinition: null,
          allowTeamFactoryOverride: false,
          defaultFactory: null,
          createdAt: now,
          updatedAt: now,
        };
      }
      const allow = Boolean(row.allow_team_definition_override);
      const definition =
        row.default_definition_json != null
          ? parseJson<FactoryDefinitionConfig>(row.default_definition_json)
          : null;
      return {
        organizationId,
        allowTeamDefinitionOverride: allow,
        defaultFactoryDefinition: definition,
        allowTeamFactoryOverride: allow,
        defaultFactory: definition,
        createdAt: asIso(row.created_at),
        updatedAt: asIso(row.updated_at),
      };
    },
    async saveOrganizationFactorySettings(organizationId, patch) {
      const current = await this.getOrganizationFactorySettings(organizationId);
      const allow =
        patch.allowTeamDefinitionOverride ??
        patch.allowTeamFactoryOverride ??
        current.allowTeamDefinitionOverride;
      const definition =
        patch.defaultFactoryDefinition !== undefined
          ? patch.defaultFactoryDefinition
          : patch.defaultFactory !== undefined
            ? patch.defaultFactory
            : current.defaultFactoryDefinition;
      const updatedAt = patch.updatedAt ?? new Date().toISOString();
      await pg.query(
        `INSERT INTO organization_factory_settings
           (organization_id, allow_team_definition_override, default_definition_json, created_at, updated_at)
         VALUES ($1, $2, $3::jsonb, $4::timestamptz, $5::timestamptz)
         ON CONFLICT (organization_id) DO UPDATE SET
           allow_team_definition_override = EXCLUDED.allow_team_definition_override,
           default_definition_json = EXCLUDED.default_definition_json,
           updated_at = EXCLUDED.updated_at`,
        [
          organizationId,
          allow,
          definition ? JSON.stringify(definition) : null,
          current.createdAt,
          updatedAt,
        ],
      );
      return this.getOrganizationFactorySettings(organizationId);
    },
    async getTeamFactoryOverride(teamId) {
      const res = await pg.query(
        `SELECT * FROM team_factory_overrides WHERE team_id = $1`,
        [teamId],
      );
      const row = res.rows[0];
      if (!row) return null;
      const definition =
        row.definition_json != null
          ? parseJson<FactoryDefinitionConfig>(row.definition_json)
          : null;
      return {
        teamId,
        organizationId: String(row.organization_id),
        factoryDefinition: definition,
        factory: definition,
        createdAt: asIso(row.created_at),
        updatedAt: asIso(row.updated_at),
      };
    },
    async saveTeamFactoryOverride(teamId, organizationId, patch) {
      const existing = await this.getTeamFactoryOverride(teamId);
      const definition =
        patch.factoryDefinition !== undefined
          ? patch.factoryDefinition
          : patch.factory !== undefined
            ? patch.factory
            : existing?.factoryDefinition ?? null;
      const updatedAt = patch.updatedAt ?? new Date().toISOString();
      await pg.query(
        `INSERT INTO team_factory_overrides
           (team_id, organization_id, definition_json, created_at, updated_at)
         VALUES ($1, $2, $3::jsonb, $4::timestamptz, $5::timestamptz)
         ON CONFLICT (team_id) DO UPDATE SET
           organization_id = EXCLUDED.organization_id,
           definition_json = EXCLUDED.definition_json,
           updated_at = EXCLUDED.updated_at`,
        [
          teamId,
          organizationId,
          definition ? JSON.stringify(definition) : null,
          existing?.createdAt ?? updatedAt,
          updatedAt,
        ],
      );
      return (await this.getTeamFactoryOverride(teamId))!;
    },
    async listTeams(organizationId) {
      const res = organizationId
        ? await pg.query(
            `SELECT * FROM teams WHERE organization_id = $1 ORDER BY created_at ASC, id ASC`,
            [organizationId],
          )
        : await pg.query(`SELECT * FROM teams ORDER BY created_at ASC, id ASC`);
      return res.rows.map(mapPgTeamRow);
    },
    async getTeam(id) {
      const res = await pg.query(`SELECT * FROM teams WHERE id = $1`, [id]);
      return res.rows[0] ? mapPgTeamRow(res.rows[0]) : null;
    },
    async createTeam(input) {
      const id = input.id ?? `team-${randomUUID().slice(0, 8)}`;
      const now = input.createdAt ?? new Date().toISOString();
      const res = await pg.query(
        `INSERT INTO teams (id, organization_id, name, created_at, updated_at)
         VALUES ($1, $2, $3, $4::timestamptz, $4::timestamptz) RETURNING *`,
        [id, input.organizationId, input.name, now],
      );
      return mapPgTeamRow(res.rows[0]!);
    },
    async updateTeam(id, patch) {
      const sets: string[] = ["updated_at = $1::timestamptz"];
      const params: unknown[] = [patch.updatedAt ?? new Date().toISOString()];
      let idx = 2;
      if (patch.name !== undefined) {
        sets.push(`name = $${idx++}`);
        params.push(patch.name);
      }
      params.push(id);
      const res = await pg.query(
        `UPDATE teams SET ${sets.join(", ")} WHERE id = $${idx} RETURNING *`,
        params,
      );
      return res.rows[0] ? mapPgTeamRow(res.rows[0]) : null;
    },
    async deleteTeam(id) {
      const res = await pg.query(`DELETE FROM teams WHERE id = $1`, [id]);
      return (res.rowCount ?? res.rows.length) > 0;
    },

    async listTeamMembers(teamId) {
      const res = await pg.query(
        `SELECT * FROM team_members WHERE team_id = $1 ORDER BY created_at ASC, user_id ASC`,
        [teamId],
      );
      return res.rows.map(mapPgTeamMemberRow);
    },
    async getTeamMember(teamId, userId) {
      const res = await pg.query(
        `SELECT * FROM team_members WHERE team_id = $1 AND user_id = $2`,
        [teamId, userId],
      );
      return res.rows[0] ? mapPgTeamMemberRow(res.rows[0]) : null;
    },
    async upsertTeamMember(teamId, userId, role, createdAt) {
      const now = createdAt ?? new Date().toISOString();
      const res = await pg.query(
        `INSERT INTO team_members (team_id, user_id, role, created_at)
         VALUES ($1, $2, $3, $4::timestamptz)
         ON CONFLICT (team_id, user_id) DO UPDATE SET role = EXCLUDED.role
         RETURNING *`,
        [teamId, userId, role, now],
      );
      return mapPgTeamMemberRow(res.rows[0]!);
    },
    async removeTeamMember(teamId, userId) {
      const res = await pg.query(
        `DELETE FROM team_members WHERE team_id = $1 AND user_id = $2`,
        [teamId, userId],
      );
      return (res.rowCount ?? res.rows.length) > 0;
    },
    async listTeamMembershipsForUser(userId) {
      const res = await pg.query(
        `SELECT * FROM team_members WHERE user_id = $1 ORDER BY created_at ASC`,
        [userId],
      );
      return res.rows.map(mapPgTeamMemberRow);
    },

    async listFactoryMembers(factoryId) {
      const res = await pg.query(
        `SELECT * FROM factory_members WHERE factory_id = $1 ORDER BY created_at ASC, user_id ASC`,
        [factoryId],
      );
      return res.rows.map(mapPgFactoryMemberRow);
    },
    async getFactoryMember(factoryId, userId) {
      const res = await pg.query(
        `SELECT * FROM factory_members WHERE factory_id = $1 AND user_id = $2`,
        [factoryId, userId],
      );
      return res.rows[0] ? mapPgFactoryMemberRow(res.rows[0]) : null;
    },
    async upsertFactoryMember(factoryId, userId, role, createdAt) {
      return upsertFactoryMember(factoryId, userId, role, createdAt);
    },
    async removeFactoryMember(factoryId, userId) {
      const res = await pg.query(
        `DELETE FROM factory_members WHERE factory_id = $1 AND user_id = $2`,
        [factoryId, userId],
      );
      return (res.rowCount ?? res.rows.length) > 0;
    },
    async listFactoryMembershipsForUser(userId) {
      const res = await pg.query(
        `SELECT * FROM factory_members WHERE user_id = $1 ORDER BY created_at ASC`,
        [userId],
      );
      const mapped = res.rows.map(mapPgFactoryMemberRow);
      const seen = new Set(mapped.map((row) => row.factoryId));
      const owned = await pg.query(
        `SELECT id, created_at FROM factories WHERE owner_user_id = $1`,
        [userId],
      );
      for (const factory of owned.rows) {
        const id = String(factory.id);
        if (seen.has(id)) continue;
        mapped.push({
          factoryId: id,
          userId,
          role: "owner",
          createdAt: asIso(factory.created_at),
        });
      }
      return mapped;
    },

    async createScopedInvitation(input) {
      const id = input.id ?? `sinv_${randomUUID().replaceAll("-", "")}`;
      const createdAt = input.createdAt ?? new Date().toISOString();
      const res = await pg.query(
        `INSERT INTO scoped_invitations
         (id, token_hash, email, target_type, target_id, role, invited_by, expires_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz) RETURNING *`,
        [
          id,
          input.tokenHash,
          input.email.toLowerCase(),
          input.targetType,
          input.targetId,
          input.role,
          input.invitedBy ?? null,
          input.expiresAt ?? null,
          createdAt,
        ],
      );
      return mapPgScopedInvitationRow(res.rows[0]!);
    },
    async listScopedInvitations(filter = {}) {
      const conds: string[] = [];
      const params: unknown[] = [];
      let idx = 1;
      if (filter.targetType) {
        conds.push(`target_type = $${idx++}`);
        params.push(filter.targetType);
      }
      if (filter.targetId) {
        conds.push(`target_id = $${idx++}`);
        params.push(filter.targetId);
      }
      if (filter.email) {
        conds.push(`lower(email) = lower($${idx++})`);
        params.push(filter.email);
      }
      const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
      const res = await pg.query(
        `SELECT * FROM scoped_invitations ${where} ORDER BY created_at DESC, id DESC`,
        params,
      );
      return res.rows.map(mapPgScopedInvitationRow);
    },
    async getScopedInvitation(id) {
      const res = await pg.query(`SELECT * FROM scoped_invitations WHERE id = $1`, [id]);
      return res.rows[0] ? mapPgScopedInvitationRow(res.rows[0]) : null;
    },
    async getScopedInvitationByTokenHash(tokenHash) {
      const res = await pg.query(`SELECT * FROM scoped_invitations WHERE token_hash = $1`, [tokenHash]);
      return res.rows[0] ? mapPgScopedInvitationRow(res.rows[0]) : null;
    },
    async acceptScopedInvitation(id, userId, acceptedAt) {
      const res = await pg.query(
        `UPDATE scoped_invitations SET accepted_at = $1, accepted_by = $2
         WHERE id = $3 AND accepted_at IS NULL AND revoked_at IS NULL`,
        [acceptedAt, userId, id],
      );
      return (res.rowCount ?? res.rows.length) > 0;
    },
    async revokeScopedInvitation(id, revokedAt) {
      const res = await pg.query(
        `UPDATE scoped_invitations SET revoked_at = $1
         WHERE id = $2 AND accepted_at IS NULL AND revoked_at IS NULL`,
        [revokedAt, id],
      );
      return (res.rowCount ?? res.rows.length) > 0;
    },
  };
}

export class PgStateStore implements StateStore {
  readonly id = "drizzle-postgres";
  readonly auth: AuthStore;
  readonly tenancy: TenancyStore;
  private readonly notifyChannel?: string;

  constructor(
    private readonly pg: PgQueryExecutor,
    options: PgStateStoreOptions = {},
  ) {
    this.notifyChannel = options.notifyChannel;
    this.auth = createPgAuthStore(pg);
    this.tenancy = createPgTenancyStore(pg);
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

  async createBlueprintRun(
    task: Omit<BlueprintRunRecord, "version" | "awaitingTaskCreation">,
    hold?: BlueprintRunStartHold,
  ): Promise<void> {
    await this.pg.query(
      `INSERT INTO blueprint_runs
       (id, snapshot_id, factory_id, trigger_source, trigger_payload, prompt, attachments_json, status, scope_stack, error_message, budget, created_at, updated_at, definition_source, factory_resolution, task_creation_owner, lease_owner, lease_expires_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9::jsonb, $10, $11::jsonb, $12::timestamptz, $13::timestamptz, $14::jsonb, $15::jsonb, $16, $16, $17::timestamptz)`,
      [
        task.id,
        task.snapshotId,
        task.factoryId ?? null,
        task.triggerSource,
        task.triggerPayload ? JSON.stringify(task.triggerPayload) : null,
        task.prompt,
        JSON.stringify(task.attachments ?? []),
        task.status,
        JSON.stringify(task.scopeStack),
        task.errorMessage ?? null,
        task.budget ? JSON.stringify(task.budget) : null,
        task.createdAt,
        task.updatedAt,
        task.definitionSource ? JSON.stringify(task.definitionSource) : null,
        task.factoryResolution ? JSON.stringify(task.factoryResolution) : null,
        hold?.owner ?? null,
        hold?.expiresAt ?? null,
      ],
    );
  }

  async releaseBlueprintRunStart(id: string, owner: string): Promise<boolean> {
    // A late publication must preserve a concurrent stop or recovery lease.
    const res = await this.pg.query(
      `UPDATE blueprint_runs
       SET task_creation_owner = NULL, updated_at = $1::timestamptz,
           lease_owner = CASE WHEN status <> 'queued' THEN lease_owner END,
           lease_expires_at = CASE WHEN status <> 'queued' THEN lease_expires_at END
       WHERE id = $2 AND task_creation_owner = $3
         AND (status <> 'queued' OR lease_owner = $3)
       RETURNING status`,
      [new Date().toISOString(), id, owner],
    );
    return res.rows[0]?.status === "queued";
  }

  async getBlueprintRun(id: string): Promise<BlueprintRunRecord | null> {
    const res = await this.pg.query(`SELECT * FROM blueprint_runs WHERE id = $1 LIMIT 1`, [id]);
    return res.rows[0] ? mapBlueprintRunRow(res.rows[0]) : null;
  }

  async listBlueprintRuns(limit = 50, cursor?: PageCursor): Promise<BlueprintRunRecord[]> {
    const conds: string[] = [];
    const params: unknown[] = [];
    let idx = 1;
    if (cursor) {
      pushDescCursor(
        conds,
        params,
        () => idx++,
        [{ column: "updated_at", value: cursor.updatedAt, cast: "timestamptz" }],
        "id",
        cursor.id,
      );
    }
    const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    params.push(Math.max(1, Math.floor(limit)));
    const res = await this.pg.query(
      `SELECT * FROM blueprint_runs ${where} ORDER BY updated_at DESC, id DESC LIMIT $${idx}`,
      params,
    );
    return res.rows.map(mapBlueprintRunRow);
  }

  async updateBlueprintRun(
    id: string,
    patch: Partial<Pick<BlueprintRunRecord, "status" | "scopeStack" | "errorMessage" | "attachments" | "updatedAt">>,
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
    if (patch.attachments !== undefined) {
      sets.push(`attachments_json = $${idx++}`);
      params.push(JSON.stringify(patch.attachments));
    }
    sets.push(`updated_at = $${idx++}::timestamptz`);
    params.push(patch.updatedAt ?? new Date().toISOString());
    params.push(id);

    await this.pg.query(`UPDATE blueprint_runs SET ${sets.join(", ")} WHERE id = $${idx}`, params);
  }

  async claimNextRunnableBlueprintRun(leaseOwner: string, leaseTtlMs: number): Promise<BlueprintRunRecord | null> {
    const now = new Date();
    const nowIso = now.toISOString();
    const expiresIso = new Date(now.getTime() + leaseTtlMs).toISOString();
    const idleSinceIso = new Date(now.getTime() - leaseTtlMs).toISOString();

    const res = await this.pg.query(
      `UPDATE blueprint_runs
       SET lease_owner = $1, lease_expires_at = $2::timestamptz, status = 'running', updated_at = $3::timestamptz
       WHERE id = (
         SELECT id FROM blueprint_runs
         WHERE (
             status IN ('queued', 'running')
             OR (status = 'waiting_on_gate' AND NOT EXISTS (
               SELECT 1 FROM gates
               WHERE gates.blueprint_run_id = blueprint_runs.id
                 AND (gates.status = 'open' OR gates.answered_at > $4::timestamptz)
             ))
           )
           AND (
             lease_expires_at <= $3::timestamptz
             OR (lease_expires_at IS NULL AND updated_at <= $4::timestamptz AND NOT EXISTS (
               SELECT 1 FROM runs
               WHERE runs.blueprint_run_id = blueprint_runs.id AND runs.lease_expires_at > $3::timestamptz
             ))
           )
         ORDER BY updated_at ASC
         LIMIT 1
         FOR UPDATE SKIP LOCKED
       )
       RETURNING *`,
      [leaseOwner, expiresIso, nowIso, idleSinceIso],
    );
    return res.rows[0] ? mapBlueprintRunRow(res.rows[0]) : null;
  }

  async leaseBlueprintRun(id: string, leaseOwner: string, leaseTtlMs: number): Promise<boolean> {
    const now = new Date();
    const res = await this.pg.query(
      `UPDATE blueprint_runs
       SET lease_owner = $1, lease_expires_at = $2::timestamptz, status = 'running', updated_at = $4::timestamptz
       WHERE id = $3 AND status IN ('queued', 'running') AND task_creation_owner IS NULL
         AND (lease_expires_at IS NULL OR lease_expires_at <= $4::timestamptz)
       RETURNING id`,
      [leaseOwner, new Date(now.getTime() + leaseTtlMs).toISOString(), id, now.toISOString()],
    );
    return res.rows.length > 0;
  }

  async renewBlueprintRunLease(id: string, leaseOwner: string, leaseTtlMs: number): Promise<boolean> {
    const res = await this.pg.query(
      `UPDATE blueprint_runs SET lease_expires_at = $1::timestamptz
       WHERE id = $2 AND lease_owner = $3
         AND (status = 'running' OR (status = 'queued' AND task_creation_owner = lease_owner))
       RETURNING id`,
      [new Date(Date.now() + leaseTtlMs).toISOString(), id, leaseOwner],
    );
    return res.rows.length > 0;
  }

  async commitBlueprintRunStep({ blueprintRunId, leaseOwner, version, task, run, gate }: BlueprintRunStep): Promise<boolean> {
    return this.pg.transaction(async (pg) => {
      const moved = await pg.query(
        `UPDATE blueprint_runs SET version = version + 1
         WHERE id = $1 AND version = $2 AND lease_owner = $3
         RETURNING id`,
        [blueprintRunId, version, leaseOwner],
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
      const answered = task.status === "waiting_on_gate" && (await pg.query(ANSWERED_RUNS, [blueprintRunId]));
      await store.updateBlueprintRun(blueprintRunId, answered && answered.rows.length > 0 ? { ...task, status: undefined } : task);
      return true;
    });
  }

  async stopBlueprintRun(id: string, stoppedAt: string, expectedLeaseOwner?: string): Promise<RunRecord[] | null> {
    return this.pg.transaction(async (pg) => {
      const task = await pg.query(
        `SELECT id FROM blueprint_runs
         WHERE id = $1 AND status IN ('queued', 'running', 'waiting_on_gate')
           AND ($2::text IS NULL OR lease_owner = $2)
         FOR UPDATE`,
        [id, expectedLeaseOwner ?? null],
      );
      if (task.rows.length === 0) return null;
      // Locked as well, so that a push either shows up here or finds out that it must not start.
      const latestRun = await pg.query(
        `SELECT * FROM runs WHERE blueprint_run_id = $1 ORDER BY started_at DESC LIMIT 1 FOR UPDATE`,
        [id],
      );
      const outcome = latestRun.rows[0] && mapRunRow(latestRun.rows[0]).gitOutcome;
      if (outcome?.pushStarted && !outcome.pushed) return null;

      await pg.query(
        `UPDATE blueprint_runs
         SET status = 'cancelled', version = version + 1, lease_owner = NULL, lease_expires_at = NULL, updated_at = $2::timestamptz
         WHERE id = $1`,
        [id, stoppedAt],
      );
      await pg.query(`UPDATE gates SET status = 'expired' WHERE blueprint_run_id = $1 AND status = 'open'`, [id]);
      // Its agent had finished, and only the approval was missing.
      await pg.query(
        `UPDATE runs SET status = 'succeeded', finished_at = $2::timestamptz, updated_at = $2::timestamptz
         WHERE blueprint_run_id = $1 AND status = 'paused_on_gate'`,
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

  async retryBlueprintRun({ blueprintRunId, version, scopeStack, budget, retriedAt, reopen = [], waits, push }: BlueprintRunRetry): Promise<boolean> {
    return this.pg.transaction(async (pg) => {
      const moved = await pg.query(
        `UPDATE blueprint_runs
         SET status = $1, scope_stack = $2::jsonb, budget = $3::jsonb, retried_at = $4::timestamptz, error_message = NULL,
             version = version + 1, lease_owner = NULL, lease_expires_at = $5::timestamptz, updated_at = $4::timestamptz
         WHERE id = $6 AND version = $7 AND task_creation_owner IS NULL
           AND status IN ('failed', 'cancelled', 'waiting_on_gate') AND NOT EXISTS (
           SELECT 1 FROM runs
           WHERE runs.blueprint_run_id = blueprint_runs.id AND runs.status IN ('queued', 'running', 'cancelling')
         )
         RETURNING id`,
        [
          waits ? "waiting_on_gate" : "running",
          JSON.stringify(scopeStack),
          budget ? JSON.stringify(budget) : null,
          retriedAt,
          waits ? null : retriedAt,
          blueprintRunId,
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

  async createSession(session: BlueprintRunSessionRecord): Promise<void> {
    await this.pg.query(
      `INSERT INTO blueprint_run_sessions
       (id, blueprint_run_id, worker_name, is_root, parent_session_id, scope_path, primary_run_id, harness_session_id, latest_snapshot_key, latest_run_id, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11::timestamptz, $12::timestamptz)`,
      [
        session.id,
        session.blueprintRunId,
        session.workerName,
        session.isRoot ? true : false,
        session.parentSessionId ?? null,
        JSON.stringify(session.scopePath ?? []),
        session.primaryRunId ?? null,
        session.harnessSessionId ?? null,
        session.latestSnapshotKey ?? null,
        session.latestRunId ?? null,
        session.createdAt,
        session.updatedAt,
      ],
    );
  }

  async getSession(id: string): Promise<BlueprintRunSessionRecord | null> {
    const res = await this.pg.query(`SELECT * FROM blueprint_run_sessions WHERE id = $1 LIMIT 1`, [id]);
    return res.rows[0] ? mapTaskSessionRow(res.rows[0]) : null;
  }

  async updateSession(
    id: string,
    patch: Partial<
      Pick<BlueprintRunSessionRecord, "harnessSessionId" | "latestSnapshotKey" | "latestRunId" | "primaryRunId" | "updatedAt">
    >,
  ): Promise<BlueprintRunSessionRecord | null> {
    const sets: string[] = [];
    const params: unknown[] = [];
    let idx = 1;
    if (patch.harnessSessionId !== undefined) {
      sets.push(`harness_session_id = $${idx++}`);
      params.push(patch.harnessSessionId);
    }
    if (patch.latestSnapshotKey !== undefined) {
      sets.push(`latest_snapshot_key = $${idx++}`);
      params.push(patch.latestSnapshotKey);
    }
    if (patch.latestRunId !== undefined) {
      sets.push(`latest_run_id = $${idx++}`);
      params.push(patch.latestRunId);
    }
    if (patch.primaryRunId !== undefined) {
      sets.push(`primary_run_id = $${idx++}`);
      params.push(patch.primaryRunId);
    }
    sets.push(`updated_at = $${idx++}::timestamptz`);
    params.push(patch.updatedAt ?? new Date().toISOString());
    params.push(id);
    await this.pg.query(`UPDATE blueprint_run_sessions SET ${sets.join(", ")} WHERE id = $${idx}`, params);
    return this.getSession(id);
  }

  async listSessionsForBlueprintRun(blueprintRunId: string): Promise<BlueprintRunSessionRecord[]> {
    const res = await this.pg.query(
      `SELECT * FROM blueprint_run_sessions WHERE blueprint_run_id = $1 ORDER BY created_at ASC, id ASC`,
      [blueprintRunId],
    );
    return res.rows.map(mapTaskSessionRow);
  }

  async createRun(run: RunRecord): Promise<void> {
    const now = new Date().toISOString();
    await this.pg.query(
      `INSERT INTO runs
       (id, blueprint_run_id, factory_id, parent_run_id, scope_path, stage_name, title, trigger_source, external_ref, definition_name, worker_name, harness_type, model, reasoning_level, runner_name, harness_session_id, sandbox_target, repo_spec, workspace_snapshot_key, git_outcome, status, inputs, outputs, usage, lease_owner, lease_expires_at, cancel_requested_at, error_code, error_message, created_at, started_at, finished_at, updated_at, factory_snapshot_id, reported_model, definition_source, session_id, factory_resolution)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18::jsonb, $19, $20::jsonb, $21, $22::jsonb, $23::jsonb, $24::jsonb, $25, $26::timestamptz, $27::timestamptz, $28, $29, $30::timestamptz, $31::timestamptz, $32::timestamptz, $33::timestamptz, $34, $35, $36::jsonb, $37, $38::jsonb)`,
      [
        run.id,
        run.blueprintRunId ?? null,
        run.factoryId ?? null,
        run.parentRunId ?? null,
        JSON.stringify(run.scopePath ?? []),
        run.stageName ?? null,
        run.title ?? null,
        run.triggerSource ?? (run.blueprintRunId ? "blueprint" : "api"),
        run.externalRef ?? null,
        run.definitionName ?? null,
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
        run.definitionSource ? JSON.stringify(run.definitionSource) : null,
        run.sessionId ?? null,
        run.factoryResolution ? JSON.stringify(run.factoryResolution) : null,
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
      conds.push(`blueprint_run_id IS NULL`);
    }
    if (filter.factoryId) {
      conds.push(`factory_id = $${idx++}`);
      params.push(filter.factoryId);
    }
    if (filter.parentRunId) {
      conds.push(`parent_run_id = $${idx++}`);
      params.push(filter.parentRunId);
    }
    if (filter.externalRef) {
      conds.push(`external_ref = $${idx++}`);
      params.push(filter.externalRef);
    }
    if (filter.cursor) {
      pushDescCursor(
        conds,
        params,
        () => idx++,
        [{ column: "updated_at", value: filter.cursor.updatedAt, cast: "timestamptz" }],
        "id",
        filter.cursor.id,
      );
    }

    const whereClause = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    params.push(filter.limit ?? 50);
    const res = await this.pg.query(
      `SELECT * FROM runs ${whereClause} ORDER BY updated_at DESC, id DESC LIMIT $${idx}`,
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
    if (patch.factoryId !== undefined) {
      sets.push(`factory_id = $${idx++}`);
      params.push(patch.factoryId);
    }
    if (patch.factoryResolution !== undefined) {
      sets.push(`factory_resolution = $${idx++}::jsonb`);
      params.push(patch.factoryResolution ? JSON.stringify(patch.factoryResolution) : null);
    }
    if (patch.parentRunId !== undefined) {
      sets.push(`parent_run_id = $${idx++}`);
      params.push(patch.parentRunId);
    }
    if (patch.sessionId !== undefined) {
      sets.push(`session_id = $${idx++}`);
      params.push(patch.sessionId);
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

  async listRunTree(blueprintRunId: string): Promise<RunRecord[]> {
    const res = await this.pg.query(
      `${RUN_TREE} SELECT * FROM runs WHERE id IN (SELECT id FROM tree)`,
      [blueprintRunId],
    );
    return res.rows.map(mapRunRow);
  }

  async listRunsForBlueprintRun(blueprintRunId: string): Promise<RunRecord[]> {
    const res = await this.pg.query(
      `SELECT * FROM runs WHERE blueprint_run_id = $1 ORDER BY started_at ASC`,
      [blueprintRunId],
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
            "SELECT DISTINCT definition_source::text AS source FROM runs WHERE status = 'queued' AND definition_source IS NOT NULL",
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
           AND (definition_source IS NULL OR definition_source::text <> ALL($5::text[]))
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
      `INSERT INTO run_messages (id, run_id, seq, role, author, content, attachments_json, status, snapshot_key, created_at, started_at, finished_at)
       VALUES (
         $1, $2,
         COALESCE((SELECT MAX(seq) FROM run_messages WHERE run_id = $2), 0) + 1,
         $3, $4, $5, $6, $7, $8, $9::timestamptz, $10::timestamptz, $11::timestamptz
       )
       RETURNING seq`,
      [
        id,
        msg.runId,
        msg.role,
        msg.author ?? null,
        msg.content,
        JSON.stringify(msg.attachments ?? []),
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
      `INSERT INTO run_messages (id, run_id, seq, role, author, content, attachments_json, status, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz)`,
      [msg.id, msg.runId, msg.seq, msg.role, msg.author ?? null, msg.content, JSON.stringify(msg.attachments ?? []), msg.status, msg.createdAt],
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
    if (patch.attachments !== undefined) {
      sets.push(`attachments_json = $${idx++}`);
      params.push(JSON.stringify(patch.attachments));
    }
    if (sets.length === 0) return;

    params.push(id);
    await this.pg.query(`UPDATE run_messages SET ${sets.join(", ")} WHERE id = $${idx}`, params);
  }

  async createGate(gate: GateRecord): Promise<void> {
    await this.pg.query(
      `INSERT INTO gates
       (id, blueprint_run_id, run_id, stage_name, gate_name, prompt, expected_outputs, status, response_answer, response_note, answered_by, checkpoint_key, created_at, answered_at, kind)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::timestamptz, $14::timestamptz, $15)`,
      [
        gate.id,
        gate.blueprintRunId,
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
        gate.kind ?? null,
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

  async listGatesForBlueprintRun(blueprintRunId: string): Promise<GateRecord[]> {
    const res = await this.pg.query(
      `SELECT * FROM gates WHERE blueprint_run_id = $1 ORDER BY created_at ASC`,
      [blueprintRunId],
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
        `SELECT id FROM blueprint_runs WHERE id = (SELECT blueprint_run_id FROM gates WHERE id = $1) FOR UPDATE`,
        [id],
      );
      const gate = await pg.query(
        `UPDATE gates
         SET status = 'answered', response_answer = $1, response_note = $2, answered_by = $3, answered_at = $4::timestamptz
         WHERE id = $5 AND status = 'open'
         RETURNING blueprint_run_id`,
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
        `UPDATE blueprint_runs SET status = 'running', updated_at = $1::timestamptz
         WHERE id = $2 AND status = 'waiting_on_gate'`,
        [answer.answeredAt, gate.rows[0]!.blueprint_run_id],
      );
      return true;
    });
  }

  async createUserQuestion(question: UserQuestionRecord): Promise<void> {
    await this.pg.query(
      `INSERT INTO user_questions
       (id, run_id, blueprint_run_id, factory_id, user_id, questions_json, status, answers_json, answered_by, created_at, answered_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8::jsonb, $9, $10::timestamptz, $11::timestamptz)`,
      [
        question.id,
        question.runId ?? null,
        question.blueprintRunId ?? null,
        question.factoryId ?? null,
        question.userId ?? null,
        JSON.stringify(question.questions),
        question.status,
        question.answers ? JSON.stringify(question.answers) : null,
        question.answeredBy ?? null,
        question.createdAt,
        question.answeredAt ?? null,
      ],
    );
  }

  async getUserQuestion(id: string): Promise<UserQuestionRecord | null> {
    const res = await this.pg.query(`SELECT * FROM user_questions WHERE id = $1 LIMIT 1`, [id]);
    return res.rows[0] ? mapUserQuestionRow(res.rows[0]) : null;
  }

  async listUserQuestions(filter: {
    runId?: string;
    blueprintRunId?: string;
    factoryId?: string;
    userId?: string;
    status?: UserQuestionRecord["status"];
  } = {}): Promise<UserQuestionRecord[]> {
    const conds: string[] = [];
    const params: unknown[] = [];
    let idx = 1;
    if (filter.runId !== undefined) {
      conds.push(`run_id = $${idx++}`);
      params.push(filter.runId);
    }
    if (filter.blueprintRunId !== undefined) {
      conds.push(`blueprint_run_id = $${idx++}`);
      params.push(filter.blueprintRunId);
    }
    if (filter.factoryId !== undefined) {
      conds.push(`factory_id = $${idx++}`);
      params.push(filter.factoryId);
    }
    if (filter.userId !== undefined) {
      conds.push(`user_id = $${idx++}`);
      params.push(filter.userId);
    }
    if (filter.status !== undefined) {
      conds.push(`status = $${idx++}`);
      params.push(filter.status);
    }
    const where = conds.length > 0 ? ` WHERE ${conds.join(" AND ")}` : "";
    const res = await this.pg.query(
      `SELECT * FROM user_questions${where} ORDER BY created_at ASC`,
      params,
    );
    return res.rows.map(mapUserQuestionRow);
  }

  async answerUserQuestion(
    id: string,
    answer: { answers: UserQuestionAnswer[]; answeredBy?: string; answeredAt: string },
  ): Promise<boolean> {
    const res = await this.pg.query(
      `UPDATE user_questions
       SET status = 'answered', answers_json = $1::jsonb, answered_by = $2, answered_at = $3::timestamptz
       WHERE id = $4 AND status = 'open'
       RETURNING id`,
      [
        JSON.stringify(answer.answers),
        answer.answeredBy ?? null,
        answer.answeredAt,
        id,
      ],
    );
    return res.rows.length > 0;
  }

  async appendEvent(event: Omit<EventRecord, "id" | "seq">): Promise<EventRecord> {
    return this.pg.transaction((pg) => this.insertEvent(pg, event));
  }

  private async insertEvent(pg: PgQueryExecutor, event: Omit<EventRecord, "id" | "seq">): Promise<EventRecord> {
    // Parallel steps and ordinary run output share one replay cursor. Take the lock
    // before the INSERT so MAX(seq) sees the previous transaction's committed write.
    const scope = event.blueprintRunId ?? event.runId;
    if (scope) await pg.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [scope]);
    const id = randomUUID();
    const seqExpr = event.blueprintRunId
      ? `COALESCE((SELECT MAX(seq) FROM events WHERE blueprint_run_id = $2), 0) + 1`
      : `COALESCE((SELECT MAX(seq) FROM events WHERE run_id = $3), 0) + 1`;

    const res = await pg.query<{ seq: number }>(
      `INSERT INTO events (id, blueprint_run_id, run_id, stage_name, seq, kind, payload, ts)
       VALUES ($1, $2, $3, $4, ${seqExpr}, $5, $6::text::jsonb, $7::timestamptz)
       RETURNING seq`,
      [
        id,
        event.blueprintRunId ?? null,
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
      await pg.query(`SELECT pg_notify($1, $2)`, [
        this.notifyChannel,
        JSON.stringify({
          ...(event.blueprintRunId ? { blueprintRunId: event.blueprintRunId } : {}),
          ...(event.runId ? { runId: event.runId } : {}),
          seq,
          kind: event.event.kind,
        }),
      ]);
    }
    return record;
  }

  async listEvents(filter: {
    blueprintRunId?: string;
    runId?: string;
    stageName?: string;
    afterSeq?: number;
  }): Promise<EventRecord[]> {
    const conds: string[] = [];
    const params: unknown[] = [];
    let idx = 1;

    if (filter.blueprintRunId) {
      conds.push(`blueprint_run_id = $${idx++}`);
      params.push(filter.blueprintRunId);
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
      ...(row.blueprint_run_id ? { blueprintRunId: String(row.blueprint_run_id) } : {}),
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
       INSERT INTO scores (id, blueprint_run_id, run_id, stage_name, scorer_name, label, score, passed, rationale, model_used, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::timestamptz)`,
      [
        score.id,
        score.blueprintRunId ?? null,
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
      `INSERT INTO missing_scores (target_id, scorer_name, blueprint_run_id, run_id, stage_name, model, reason, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz)
       ON CONFLICT (target_id, scorer_name) DO UPDATE SET
         blueprint_run_id = excluded.blueprint_run_id, stage_name = excluded.stage_name, model = excluded.model,
         reason = excluded.reason, created_at = excluded.created_at`,
      [
        missing.runId ?? missing.blueprintRunId ?? "",
        missing.scorerName,
        missing.blueprintRunId ?? null,
        missing.runId ?? null,
        missing.stageName ?? null,
        missing.model ?? null,
        missing.reason,
        missing.createdAt,
      ],
    );
  }

  async listMissingScores(filter: { blueprintRunId: string } | { runId: string }): Promise<MissingScoreRecord[]> {
    const [column, id] = "blueprintRunId" in filter ? ["blueprint_run_id", filter.blueprintRunId] : ["run_id", filter.runId];
    const res = await this.pg.query(`SELECT * FROM missing_scores WHERE ${column} = $1 ORDER BY created_at ASC`, [id]);
    return res.rows.map((row) => ({
      ...(row.blueprint_run_id ? { blueprintRunId: String(row.blueprint_run_id) } : {}),
      ...(row.run_id ? { runId: String(row.run_id) } : {}),
      ...(row.stage_name ? { stageName: String(row.stage_name) } : {}),
      scorerName: String(row.scorer_name),
      ...(row.model ? { model: String(row.model) } : {}),
      reason: String(row.reason),
      createdAt: asIso(row.created_at),
    }));
  }

  async listScoresForBlueprintRun(blueprintRunId: string): Promise<ScoreRecord[]> {
    const res = await this.pg.query(
      `SELECT * FROM scores WHERE blueprint_run_id = $1 ORDER BY created_at ASC`,
      [blueprintRunId],
    );
    return res.rows.map((row) => ({
      id: String(row.id),
      ...(row.blueprint_run_id ? { blueprintRunId: String(row.blueprint_run_id) } : {}),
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
      ...(row.blueprint_run_id ? { blueprintRunId: String(row.blueprint_run_id) } : {}),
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

  async getIdempotencyKey(
    principal: string,
    keyHash: string,
  ): Promise<IdempotencyKeyRecord | null> {
    const res = await this.pg.query(
      `SELECT * FROM idempotency_keys WHERE principal = $1 AND key_hash = $2 LIMIT 1`,
      [principal, keyHash],
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      principal: String(row.principal),
      keyHash: String(row.key_hash),
      method: String(row.method),
      path: String(row.path),
      requestHash: String(row.request_hash),
      responseStatus: Number(row.response_status),
      responseBody: String(row.response_body),
      createdAt: asIso(row.created_at),
      expiresAt: asIso(row.expires_at),
    };
  }

  async saveIdempotencyKey(record: IdempotencyKeyRecord): Promise<void> {
    await this.pg.query(
      `INSERT INTO idempotency_keys
       (principal, key_hash, method, path, request_hash, response_status, response_body, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz, $9::timestamptz)
       ON CONFLICT (principal, key_hash) DO NOTHING`,
      [
        record.principal,
        record.keyHash,
        record.method,
        record.path,
        record.requestHash,
        record.responseStatus,
        record.responseBody,
        record.createdAt,
        record.expiresAt,
      ],
    );
  }

  async purgeExpiredIdempotencyKeys(nowIso: string): Promise<number> {
    const res = await this.pg.query(
      `DELETE FROM idempotency_keys WHERE expires_at <= $1::timestamptz`,
      [nowIso],
    );
    return res.rowCount ?? 0;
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

  async getBudgetSettings(): Promise<SavedBudgetSettingsRecord | null> {
    const res = await this.pg.query<{
      payload_json: unknown;
      version: number;
      updated_at: unknown;
      updated_by: string | null;
    }>(
      `SELECT payload_json, version, updated_at, updated_by FROM budget_settings WHERE id = 'default'`,
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      ...parseBudgetSettingsPayload(row.payload_json),
      version: Number(row.version),
      updatedAt: asIso(row.updated_at),
      ...(row.updated_by != null ? { updatedBy: String(row.updated_by) } : {}),
    };
  }

  async saveBudgetSettings(
    input: BudgetSettingsSaveInput,
  ): Promise<SavedBudgetSettingsRecord | null> {
    const payload = JSON.stringify(input.overrides);
    const res =
      input.expectedVersion === null
        ? await this.pg.query<{ version: number }>(
            `INSERT INTO budget_settings (id, payload_json, version, updated_at, updated_by)
             VALUES ('default', $1::jsonb, 1, $2::timestamptz, $3)
             ON CONFLICT (id) DO NOTHING
             RETURNING version`,
            [payload, input.updatedAt, input.updatedBy ?? null],
          )
        : await this.pg.query<{ version: number }>(
            `UPDATE budget_settings
             SET payload_json = $2::jsonb, version = version + 1, updated_at = $3::timestamptz, updated_by = $4
             WHERE id = 'default' AND version = $1
             RETURNING version`,
            [input.expectedVersion, payload, input.updatedAt, input.updatedBy ?? null],
          );
    const row = res.rows[0];
    if (!row) return null;
    return {
      ...parseBudgetSettingsPayload(payload),
      version: Number(row.version),
      updatedAt: input.updatedAt,
      ...(input.updatedBy != null ? { updatedBy: input.updatedBy } : {}),
    };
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

  private mapSubscriptionRow(row: Record<string, unknown>): NotificationSubscriptionRecord {
    return {
      id: String(row.id),
      factoryId: String(row.factory_id),
      kind: String(row.kind) as NotificationSubscriptionRecord["kind"],
      name: String(row.name),
      url: String(row.url),
      secretCiphertext: row.secret_ciphertext == null ? null : String(row.secret_ciphertext),
      secretLast4: row.secret_last4 == null ? null : String(row.secret_last4),
      events: parseJson<string[]>(row.events_json),
      format: String(row.format) as NotificationSubscriptionRecord["format"],
      enabled: Boolean(row.enabled),
      ...(row.created_by == null ? {} : { createdBy: String(row.created_by) }),
      createdAt: asIso(row.created_at),
      updatedAt: asIso(row.updated_at),
    };
  }

  private mapDeliveryRow(row: Record<string, unknown>): NotificationDeliveryRecord {
    return {
      id: String(row.id),
      subscriptionId: String(row.subscription_id),
      factoryId: String(row.factory_id),
      eventId: String(row.event_id),
      eventType: String(row.event_type),
      payloadJson: String(row.payload_json),
      status: String(row.status) as NotificationDeliveryRecord["status"],
      attempt: Number(row.attempt),
      httpStatus: row.http_status == null ? null : Number(row.http_status),
      error: row.error == null ? null : String(row.error),
      responseMs: row.response_ms == null ? null : Number(row.response_ms),
      nextAttemptAt: row.next_attempt_at == null ? null : asIso(row.next_attempt_at),
      createdAt: asIso(row.created_at),
      deliveredAt: row.delivered_at == null ? null : asIso(row.delivered_at),
    };
  }

  private mapAuditEventRow(row: Record<string, unknown>): AuditEventRecord {
    let metadata: Record<string, unknown> = {};
    try {
      const parsed = parseJson<unknown>(row.metadata_json ?? "{}");
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        metadata = parsed as Record<string, unknown>;
      }
    } catch {
      metadata = {};
    }
    return {
      id: String(row.id),
      timestamp: asIso(row.created_at),
      ...(row.actor_user_id != null ? { actorUserId: String(row.actor_user_id) } : {}),
      ...(row.actor_name != null ? { actorName: String(row.actor_name) } : {}),
      ...(row.actor_email != null ? { actorEmail: String(row.actor_email) } : {}),
      ...(row.actor_role != null ? { actorRole: String(row.actor_role) } : {}),
      action: String(row.action),
      targetType: String(row.target_type),
      ...(row.target_id != null ? { targetId: String(row.target_id) } : {}),
      ...(row.factory_id != null ? { factoryId: String(row.factory_id) } : {}),
      ...(row.organization_id != null ? { organizationId: String(row.organization_id) } : {}),
      ...(row.team_id != null ? { teamId: String(row.team_id) } : {}),
      metadata,
      ...(row.user_agent != null ? { userAgent: String(row.user_agent) } : {}),
    };
  }

  async appendAuditEvent(input: AuditEventInput): Promise<AuditEventRecord> {
    const id = input.id ?? `aud_${randomUUID().replaceAll("-", "")}`;
    const timestamp = input.timestamp ?? new Date().toISOString();
    const res = await this.pg.query(
      `INSERT INTO audit_events
       (id, created_at, actor_user_id, actor_name, actor_email, actor_role, action, target_type, target_id, factory_id, organization_id, team_id, metadata_json, user_agent)
       VALUES ($1, $2::timestamptz, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       RETURNING *`,
      [
        id,
        timestamp,
        input.actorUserId ?? null,
        input.actorName ?? null,
        input.actorEmail ?? null,
        input.actorRole ?? null,
        input.action,
        input.targetType,
        input.targetId ?? null,
        input.factoryId ?? null,
        input.organizationId ?? null,
        input.teamId ?? null,
        JSON.stringify(input.metadata ?? {}),
        input.userAgent ?? null,
      ],
    );
    return this.mapAuditEventRow(res.rows[0]!);
  }

  async listAuditEvents(filter: AuditEventListFilter = {}): Promise<AuditEventRecord[]> {
    const conds: string[] = [];
    const params: unknown[] = [];
    const add = (expr: string, value: unknown) => {
      params.push(value);
      conds.push(`${expr} $${params.length}`);
    };
    if (filter.action) {
      if (filter.action.endsWith(".")) {
        add("action LIKE", `${filter.action.replace(/[\\%_]/g, "\\$&")}%`);
      } else {
        add("action =", filter.action);
      }
    }
    if (filter.actorUserId) add("actor_user_id =", filter.actorUserId);
    if (filter.actor) {
      params.push(`%${filter.actor.toLowerCase()}%`);
      const p = `$${params.length}`;
      conds.push(
        `(lower(COALESCE(actor_user_id, '')) LIKE ${p} OR lower(COALESCE(actor_name, '')) LIKE ${p} OR lower(COALESCE(actor_email, '')) LIKE ${p} OR lower(COALESCE(actor_role, '')) LIKE ${p})`,
      );
    }
    if (filter.targetType) add("target_type =", filter.targetType);
    if (filter.targetId) add("target_id =", filter.targetId);
    if (filter.factoryId) add("factory_id =", filter.factoryId);
    if (filter.organizationId) add("organization_id =", filter.organizationId);
    if (filter.teamId) add("team_id =", filter.teamId);
    if (filter.excludeFactoryScoped) conds.push("factory_id IS NULL");
    if (filter.since) {
      params.push(filter.since);
      conds.push(`created_at >= $${params.length}::timestamptz`);
    }
    if (filter.until) {
      params.push(filter.until);
      conds.push(`created_at <= $${params.length}::timestamptz`);
    }
    if (filter.cursor) {
      params.push(filter.cursor.timestamp);
      const ts = `$${params.length}::timestamptz`;
      params.push(filter.cursor.id);
      const id = `$${params.length}`;
      conds.push(`(created_at < ${ts} OR (created_at = ${ts} AND id < ${id}))`);
    }
    const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(Math.floor(filter.limit ?? 50), 200));
    params.push(limit);
    const res = await this.pg.query(
      `SELECT * FROM audit_events ${where} ORDER BY created_at DESC, id DESC LIMIT $${params.length}`,
      params,
    );
    return res.rows.map((row) => this.mapAuditEventRow(row));
  }

  async createFactorySchedule(input: FactoryScheduleInput): Promise<FactoryScheduleRecord> {
    await this.pg.query(
      `INSERT INTO factory_schedules
       (id, factory_id, name, description, cron, enabled, kind, launch_json, created_by, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::timestamptz, $11::timestamptz)`,
      [
        input.id,
        input.factoryId,
        input.name,
        input.description ?? null,
        input.cron,
        input.enabled === false ? false : true,
        input.kind,
        JSON.stringify(input.launch),
        input.createdBy ?? null,
        input.createdAt,
        input.updatedAt ?? input.createdAt,
      ],
    );
    return (await this.getFactorySchedule(input.id))!;
  }

  async listFactorySchedules(factoryId: string): Promise<FactoryScheduleRecord[]> {
    const res = await this.pg.query(
      `SELECT * FROM factory_schedules WHERE factory_id = $1 ORDER BY created_at DESC, id DESC`,
      [factoryId],
    );
    return res.rows.map((row) => mapFactoryScheduleRow(row));
  }

  async listEnabledFactorySchedules(): Promise<FactoryScheduleRecord[]> {
    const res = await this.pg.query(
      `SELECT * FROM factory_schedules WHERE enabled = TRUE ORDER BY created_at ASC, id ASC`,
    );
    return res.rows.map((row) => mapFactoryScheduleRow(row));
  }

  async getFactorySchedule(id: string): Promise<FactoryScheduleRecord | null> {
    const res = await this.pg.query(
      `SELECT * FROM factory_schedules WHERE id = $1 LIMIT 1`,
      [id],
    );
    return res.rows[0] ? mapFactoryScheduleRow(res.rows[0]) : null;
  }

  async updateFactorySchedule(
    id: string,
    patch: FactorySchedulePatch,
  ): Promise<FactoryScheduleRecord | null> {
    const sets: string[] = [];
    const params: unknown[] = [];
    const add = (expr: string, value: unknown) => {
      params.push(value);
      sets.push(`${expr} = $${params.length}`);
    };
    if (patch.name !== undefined) add("name", patch.name);
    if (patch.description !== undefined) add("description", patch.description);
    if (patch.cron !== undefined) add("cron", patch.cron);
    if (patch.enabled !== undefined) add("enabled", patch.enabled);
    if (patch.kind !== undefined) add("kind", patch.kind);
    if (patch.launch !== undefined) add("launch_json", JSON.stringify(patch.launch));
    if (patch.lastRunAt !== undefined) {
      params.push(patch.lastRunAt);
      sets.push(`last_run_at = $${params.length}::timestamptz`);
    }
    if (patch.lastRunId !== undefined) add("last_run_id", patch.lastRunId);
    if (patch.lastError !== undefined) add("last_error", patch.lastError);
    if (patch.updatedAt !== undefined) {
      params.push(patch.updatedAt);
      sets.push(`updated_at = $${params.length}::timestamptz`);
    }
    if (sets.length === 0) return this.getFactorySchedule(id);
    params.push(id);
    const res = await this.pg.query(
      `UPDATE factory_schedules SET ${sets.join(", ")} WHERE id = $${params.length} RETURNING *`,
      params,
    );
    return res.rows[0] ? mapFactoryScheduleRow(res.rows[0]) : null;
  }

  async deleteFactorySchedule(id: string): Promise<boolean> {
    const res = await this.pg.query(`DELETE FROM factory_schedules WHERE id = $1`, [id]);
    return (res.rowCount ?? res.rows.length) > 0;
  }

  // -------------------------------------------------------------------------
  // Dynamic Workflows
  // -------------------------------------------------------------------------

  async createWorkflowJob(input: WorkflowJobInput): Promise<WorkflowJobRecord> {
    const res = await this.pg.query(
      `INSERT INTO workflow_jobs
       (id, parent_run_id, factory_id, plan_revision, status, script, args_json, limits_json,
        graph_json, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::timestamptz, $11::timestamptz)
       RETURNING *`,
      [
        input.id,
        input.parentRunId,
        input.factoryId ?? null,
        input.planRevision,
        input.status ?? "queued",
        input.script,
        JSON.stringify(input.args ?? {}),
        JSON.stringify(input.limits ?? {}),
        input.graph !== undefined ? JSON.stringify(input.graph) : null,
        input.createdAt,
        input.updatedAt ?? input.createdAt,
      ],
    );
    return mapWorkflowJobRow(res.rows[0]!);
  }

  async getWorkflowJob(id: string): Promise<WorkflowJobRecord | null> {
    const res = await this.pg.query(`SELECT * FROM workflow_jobs WHERE id = $1 LIMIT 1`, [id]);
    return res.rows[0] ? mapWorkflowJobRow(res.rows[0]) : null;
  }

  async listWorkflowJobsForRun(parentRunId: string): Promise<WorkflowJobRecord[]> {
    const res = await this.pg.query(
      `SELECT * FROM workflow_jobs WHERE parent_run_id = $1 ORDER BY created_at ASC, id ASC`,
      [parentRunId],
    );
    return res.rows.map(mapWorkflowJobRow);
  }

  async claimNextWorkflowJob(
    leaseOwner: string,
    leaseTtlMs: number,
  ): Promise<WorkflowJobRecord | null> {
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const expiresIso = new Date(now + leaseTtlMs).toISOString();
    const res = await this.pg.query(
      `UPDATE workflow_jobs
       SET status = 'running', lease_owner = $1, lease_expires_at = $2::timestamptz,
           started_at = COALESCE(started_at, $3::timestamptz), updated_at = $3::timestamptz
       WHERE id = (
         SELECT id FROM workflow_jobs
         WHERE ((status = 'queued' AND (lease_expires_at IS NULL OR lease_expires_at <= $3::timestamptz))
           OR (status = 'running' AND (lease_expires_at IS NULL OR lease_expires_at <= $3::timestamptz)))
         ORDER BY created_at ASC, id ASC
         FOR UPDATE SKIP LOCKED
         LIMIT 1
       )
       RETURNING *`,
      [leaseOwner, expiresIso, nowIso],
    );
    return res.rows[0] ? mapWorkflowJobRow(res.rows[0]) : null;
  }

  async renewWorkflowJobLease(
    id: string,
    leaseOwner: string,
    leaseTtlMs: number,
  ): Promise<boolean> {
    const now = Date.now();
    const expiresIso = new Date(now + leaseTtlMs).toISOString();
    const nowIso = new Date(now).toISOString();
    const res = await this.pg.query(
      `UPDATE workflow_jobs SET lease_expires_at = $1::timestamptz, updated_at = $2::timestamptz
       WHERE id = $3 AND lease_owner = $4 AND status = 'running'`,
      [expiresIso, nowIso, id, leaseOwner],
    );
    return (res.rowCount ?? res.rows.length) > 0;
  }

  async updateWorkflowJob(
    id: string,
    patch: WorkflowJobPatch,
  ): Promise<WorkflowJobRecord | null> {
    const sets: string[] = [];
    const params: unknown[] = [];
    const add = (column: string, value: unknown, cast = "") => {
      params.push(value);
      sets.push(`${column} = $${params.length}${cast}`);
    };
    if (patch.status !== undefined) add("status", patch.status);
    if (patch.result !== undefined) add("result_json", JSON.stringify(patch.result));
    if (patch.error !== undefined) add("error", patch.error);
    if (patch.leaseOwner !== undefined) add("lease_owner", patch.leaseOwner);
    if (patch.leaseExpiresAt !== undefined) {
      add("lease_expires_at", patch.leaseExpiresAt, "::timestamptz");
    }
    if (patch.startedAt !== undefined) add("started_at", patch.startedAt, "::timestamptz");
    if (patch.finishedAt !== undefined) add("finished_at", patch.finishedAt, "::timestamptz");
    if (patch.updatedAt !== undefined) add("updated_at", patch.updatedAt, "::timestamptz");
    if (sets.length === 0) return this.getWorkflowJob(id);
    params.push(id);
    const res = await this.pg.query(
      `UPDATE workflow_jobs SET ${sets.join(", ")} WHERE id = $${params.length} RETURNING *`,
      params,
    );
    return res.rows[0] ? mapWorkflowJobRow(res.rows[0]) : null;
  }

  async commitWorkflowJob(input: WorkflowJobCompletion) {
    return this.pg.transaction(async (pg) => {
      const locked = await pg.query("SELECT * FROM workflow_jobs WHERE id = $1 FOR UPDATE", [input.jobId]);
      if (!locked.rows[0]) return null;
      let job = mapWorkflowJobRow(locked.rows[0]);
      const action = jobCompletionAction(job, input);
      if (action === "ignore") return { job, events: [] };
      if (action === "resume") {
        // Older Bun clients stored the serialized payload as a JSON string.
        // Extracting the root as text reads both that form and JSON objects.
        const recorded = await pg.query(
          `SELECT 1 FROM events WHERE run_id = $1 AND kind = 'workflow_job_completed'
           AND (payload #>> '{}')::jsonb->>'jobId' = $2 LIMIT 1`,
          [job.parentRunId, job.id],
        );
        if (recorded.rows.length) return { job, events: [] };
      } else {
        const updated = await pg.query(
          `UPDATE workflow_jobs SET status = $1, result_json = $2, error = $3, finished_at = $4::timestamptz,
           updated_at = $4::timestamptz, lease_owner = NULL, lease_expires_at = NULL WHERE id = $5 RETURNING *`,
          [input.status, input.status === "completed" ? JSON.stringify(input.result ?? null) : null,
            input.status === "completed" ? null : input.error ?? null, input.finishedAt, job.id],
        );
        job = mapWorkflowJobRow(updated.rows[0]!);
      }
      const cancelled = input.status === "completed" ? [] : (await pg.query(
        `UPDATE workflow_steps SET status = 'cancelled', result_json = NULL, error = $1, finished_at = $2::timestamptz
         WHERE job_id = $3 AND status IN ('pending', 'running') RETURNING *`,
        [input.error ?? null, input.finishedAt, job.id],
      )).rows;
      const events: EventRecord[] = [];
      for (const event of jobCompletionEvents(job, cancelled.map(mapWorkflowStepRow), input)) {
        events.push(await this.insertEvent(pg, event));
      }
      return { job, events };
    });
  }

  async cancelWorkflowJobsForRun(
    parentRunId: string,
    finishedAt: string,
  ): Promise<WorkflowJobRecord[]> {
    const res = await this.pg.query(
      `UPDATE workflow_jobs
       SET status = 'cancelled', finished_at = $1::timestamptz, updated_at = $1::timestamptz,
           lease_owner = NULL, lease_expires_at = NULL
       WHERE parent_run_id = $2 AND status IN ('queued', 'running')
       RETURNING *`,
      [finishedAt, parentRunId],
    );
    return res.rows.map(mapWorkflowJobRow);
  }

  async addWorkflowWorkers(workers: WorkflowWorkerRecord[]): Promise<void> {
    for (const worker of workers) {
      await this.pg.query(
        `INSERT INTO workflow_workers (id, job_id, parent_run_id, name, spec_json, created_at)
         VALUES ($1, $2, $3, $4, $5, $6::timestamptz)
         ON CONFLICT (job_id, name) DO NOTHING`,
        [
          worker.id,
          worker.jobId,
          worker.parentRunId,
          worker.name,
          JSON.stringify(worker.spec),
          worker.createdAt,
        ],
      );
    }
  }

  async listWorkflowWorkers(jobId: string): Promise<WorkflowWorkerRecord[]> {
    const res = await this.pg.query(
      `SELECT * FROM workflow_workers WHERE job_id = $1 ORDER BY created_at ASC, id ASC`,
      [jobId],
    );
    return res.rows.map(mapWorkflowWorkerRow);
  }

  private async getWorkflowStepById(id: string): Promise<WorkflowStepRecord | null> {
    const res = await this.pg.query(`SELECT * FROM workflow_steps WHERE id = $1 LIMIT 1`, [id]);
    return res.rows[0] ? mapWorkflowStepRow(res.rows[0]) : null;
  }

  async upsertWorkflowStep(step: WorkflowStepRecord): Promise<WorkflowStepRecord>;
  async upsertWorkflowStep(step: WorkflowStepRecord, leaseOwner: string): Promise<WorkflowStepRecord | null>;
  async upsertWorkflowStep(step: WorkflowStepRecord, leaseOwner?: string): Promise<WorkflowStepRecord | null> {
    const res = await this.pg.query(
      `INSERT INTO workflow_steps
       (id, job_id, parent_run_id, ordinal, call_hash, worker_name, title, node_id, prompt, schema_json,
        changes, child_run_id, status, result_json, error, usage_json, created_at, started_at, finished_at)
       SELECT $1, $2, $3, $4::integer, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16,
              $17::timestamptz, $18::timestamptz, $19::timestamptz
       WHERE $20::text IS NULL OR EXISTS (SELECT 1 FROM workflow_jobs
         WHERE id = $2 AND status = 'running' AND lease_owner = $20 FOR SHARE)
       ON CONFLICT (job_id, ordinal) DO UPDATE SET
         call_hash = EXCLUDED.call_hash,
         worker_name = EXCLUDED.worker_name,
         title = EXCLUDED.title,
         node_id = EXCLUDED.node_id,
         prompt = EXCLUDED.prompt,
         schema_json = EXCLUDED.schema_json,
         changes = EXCLUDED.changes,
         child_run_id = EXCLUDED.child_run_id,
         status = EXCLUDED.status,
         result_json = EXCLUDED.result_json,
         error = EXCLUDED.error,
         usage_json = EXCLUDED.usage_json,
         started_at = EXCLUDED.started_at,
         finished_at = EXCLUDED.finished_at
       WHERE $20::text IS NULL OR workflow_steps.call_hash <> EXCLUDED.call_hash
         OR (workflow_steps.status IN ('pending', 'running') AND workflow_steps.child_run_id IS NULL)
       RETURNING *`,
      [
        step.id,
        step.jobId,
        step.parentRunId,
        step.ordinal,
        step.callHash,
        step.workerName,
        step.title ?? null,
        step.nodeId ?? null,
        step.prompt,
        step.schema !== undefined ? JSON.stringify(step.schema) : null,
        step.changes,
        step.childRunId ?? null,
        step.status,
        step.result !== undefined ? JSON.stringify(step.result) : null,
        step.error ?? null,
        step.usage !== undefined ? JSON.stringify(step.usage) : null,
        step.createdAt,
        step.startedAt ?? null,
        step.finishedAt ?? null,
        leaseOwner ?? null,
      ],
    );
    return res.rows[0] ? mapWorkflowStepRow(res.rows[0]) : null;
  }

  async getWorkflowStepByOrdinal(
    jobId: string,
    ordinal: number,
  ): Promise<WorkflowStepRecord | null> {
    const res = await this.pg.query(
      `SELECT * FROM workflow_steps WHERE job_id = $1 AND ordinal = $2 LIMIT 1`,
      [jobId, ordinal],
    );
    return res.rows[0] ? mapWorkflowStepRow(res.rows[0]) : null;
  }

  async listWorkflowSteps(jobId: string): Promise<WorkflowStepRecord[]> {
    const res = await this.pg.query(
      `SELECT * FROM workflow_steps WHERE job_id = $1 ORDER BY ordinal ASC`,
      [jobId],
    );
    return res.rows.map(mapWorkflowStepRow);
  }

  async updateWorkflowStep(
    id: string,
    patch: WorkflowStepPatch,
    guard?: { callHash: string; leaseOwner: string },
  ): Promise<WorkflowStepRecord | null> {
    const sets: string[] = [];
    const params: unknown[] = [];
    const add = (column: string, value: unknown, cast = "") => {
      params.push(value);
      sets.push(`${column} = $${params.length}${cast}`);
    };
    if (patch.callHash !== undefined) add("call_hash", patch.callHash);
    if (patch.workerName !== undefined) add("worker_name", patch.workerName);
    if (patch.title !== undefined) add("title", patch.title);
    if (patch.nodeId !== undefined) add("node_id", patch.nodeId);
    if (patch.prompt !== undefined) add("prompt", patch.prompt);
    if (patch.schema !== undefined) {
      add("schema_json", patch.schema === null ? null : JSON.stringify(patch.schema));
    }
    if (patch.changes !== undefined) add("changes", patch.changes);
    if (patch.childRunId !== undefined) add("child_run_id", patch.childRunId);
    if (patch.status !== undefined) add("status", patch.status);
    if (patch.result !== undefined) add("result_json", JSON.stringify(patch.result));
    if (patch.error !== undefined) add("error", patch.error);
    if (patch.usage !== undefined) {
      add("usage_json", patch.usage === null ? null : JSON.stringify(patch.usage));
    }
    if (patch.startedAt !== undefined) add("started_at", patch.startedAt, "::timestamptz");
    if (patch.finishedAt !== undefined) add("finished_at", patch.finishedAt, "::timestamptz");
    if (sets.length === 0) return this.getWorkflowStepById(id);
    params.push(id);
    let where = `id = $${params.length}`;
    if (guard) {
      params.push(guard.callHash, guard.leaseOwner);
      where += ` AND call_hash = $${params.length - 1} AND status IN ('pending', 'running')
        AND EXISTS (SELECT 1 FROM workflow_jobs WHERE id = workflow_steps.job_id
          AND status = 'running' AND lease_owner = $${params.length} FOR SHARE)`;
      if (patch.childRunId !== undefined) {
        params.push(patch.childRunId);
        where += ` AND (child_run_id IS NULL OR child_run_id = $${params.length})`;
      }
    }
    const res = await this.pg.query(
      `UPDATE workflow_steps SET ${sets.join(", ")} WHERE ${where} RETURNING *`,
      params,
    );
    return res.rows[0] ? mapWorkflowStepRow(res.rows[0]) : null;
  }

  async commitWorkflowStep(input: WorkflowStepCompletion) {
    const { step, status, usage } = input;
    return this.pg.transaction(async (pg) => {
      const updated = await pg.query(
        `UPDATE workflow_steps SET status = $1, result_json = $2, error = $3,
         usage_json = COALESCE($4, usage_json), finished_at = $5::timestamptz
         WHERE id = $6 AND job_id = $7 AND ordinal = $8 AND call_hash = $9 AND status IN ('pending', 'running')
         AND ($10::text IS NULL OR EXISTS (SELECT 1 FROM workflow_jobs
           WHERE id = $7 AND status = 'running' AND lease_owner = $10 FOR SHARE))
         RETURNING *`,
        [status, status === "succeeded" && input.result !== undefined ? JSON.stringify(input.result) : null,
          status === "succeeded" ? null : input.error ?? null, usage ? JSON.stringify(usage) : null,
          input.finishedAt, step.id, step.jobId, step.ordinal, step.callHash, input.leaseOwner ?? null],
      );
      if (!updated.rows[0]) {
        const current = await pg.query("SELECT * FROM workflow_steps WHERE id = $1", [step.id]);
        return stepWinner(current.rows[0] ? mapWorkflowStepRow(current.rows[0]) : null, input);
      }
      const saved = mapWorkflowStepRow(updated.rows[0]);
      return { step: saved, event: await this.insertEvent(pg, stepCompletionEvent(saved, input)) };
    });
  }

  async deleteWorkflowStepsAfterOrdinal(jobId: string, ordinal: number): Promise<number> {
    const res = await this.pg.query(
      `DELETE FROM workflow_steps WHERE job_id = $1 AND ordinal > $2`,
      [jobId, ordinal],
    );
    return res.rowCount ?? res.rows.length;
  }

  async createNotificationSubscription(
    input: NotificationSubscriptionInput,
  ): Promise<NotificationSubscriptionRecord> {
    const res = await this.pg.query(
      `INSERT INTO notification_subscriptions
       (id, factory_id, kind, name, url, secret_ciphertext, secret_last4, events_json, format, enabled, created_by, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::timestamptz, $13::timestamptz)
       RETURNING *`,
      [
        input.id,
        input.factoryId,
        input.kind,
        input.name,
        input.url,
        input.secretCiphertext ?? null,
        input.secretLast4 ?? null,
        JSON.stringify(input.events),
        input.format,
        input.enabled === false ? false : true,
        input.createdBy ?? null,
        input.createdAt,
        input.updatedAt ?? input.createdAt,
      ],
    );
    return this.mapSubscriptionRow(res.rows[0]!);
  }

  async listNotificationSubscriptions(factoryId: string): Promise<NotificationSubscriptionRecord[]> {
    const res = await this.pg.query(
      `SELECT * FROM notification_subscriptions WHERE factory_id = $1 ORDER BY created_at DESC, id DESC`,
      [factoryId],
    );
    return res.rows.map((row) => this.mapSubscriptionRow(row));
  }

  async getNotificationSubscription(id: string): Promise<NotificationSubscriptionRecord | null> {
    const res = await this.pg.query(
      `SELECT * FROM notification_subscriptions WHERE id = $1 LIMIT 1`,
      [id],
    );
    return res.rows[0] ? this.mapSubscriptionRow(res.rows[0]) : null;
  }

  async updateNotificationSubscription(
    id: string,
    patch: NotificationSubscriptionPatch,
  ): Promise<NotificationSubscriptionRecord | null> {
    const sets: string[] = [];
    const params: unknown[] = [];
    const add = (expr: string, value: unknown) => {
      params.push(value);
      sets.push(`${expr} = $${params.length}`);
    };
    if (patch.name !== undefined) add("name", patch.name);
    if (patch.url !== undefined) add("url", patch.url);
    if (patch.secretCiphertext !== undefined) add("secret_ciphertext", patch.secretCiphertext);
    if (patch.secretLast4 !== undefined) add("secret_last4", patch.secretLast4);
    if (patch.events !== undefined) add("events_json", JSON.stringify(patch.events));
    if (patch.enabled !== undefined) add("enabled", patch.enabled);
    params.push(patch.updatedAt ?? new Date().toISOString());
    sets.push(`updated_at = $${params.length}::timestamptz`);
    params.push(id);
    const res = await this.pg.query(
      `UPDATE notification_subscriptions SET ${sets.join(", ")} WHERE id = $${params.length} RETURNING *`,
      params,
    );
    return res.rows[0] ? this.mapSubscriptionRow(res.rows[0]) : null;
  }

  async deleteNotificationSubscription(id: string): Promise<boolean> {
    const res = await this.pg.query(`DELETE FROM notification_subscriptions WHERE id = $1`, [id]);
    return (res.rowCount ?? res.rows.length) > 0;
  }

  async enqueueNotificationDelivery(
    input: NotificationDeliveryInput,
  ): Promise<NotificationDeliveryRecord> {
    const inserted = await this.pg.query(
      `INSERT INTO notification_deliveries
       (id, subscription_id, factory_id, event_id, event_type, payload_json, status, attempt, http_status, error, response_ms, next_attempt_at, created_at, delivered_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::timestamptz, $13::timestamptz, $14::timestamptz)
       ON CONFLICT (subscription_id, event_id) DO NOTHING
       RETURNING *`,
      [
        input.id,
        input.subscriptionId,
        input.factoryId,
        input.eventId,
        input.eventType,
        input.payloadJson,
        input.status ?? "pending",
        input.attempt ?? 0,
        input.httpStatus ?? null,
        input.error ?? null,
        input.responseMs ?? null,
        input.nextAttemptAt ?? null,
        input.createdAt,
        input.deliveredAt ?? null,
      ],
    );
    if (inserted.rows[0]) return this.mapDeliveryRow(inserted.rows[0]);
    const existing = await this.pg.query(
      `SELECT * FROM notification_deliveries WHERE subscription_id = $1 AND event_id = $2 LIMIT 1`,
      [input.subscriptionId, input.eventId],
    );
    return this.mapDeliveryRow(existing.rows[0]!);
  }

  async claimDueNotificationDeliveries(
    now: string,
    limit = 20,
  ): Promise<NotificationDeliveryRecord[]> {
    const res = await this.pg.query(
      `WITH due AS (
         SELECT id FROM notification_deliveries
         WHERE (status = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at <= $1::timestamptz))
            OR (status = 'failed' AND next_attempt_at IS NOT NULL AND next_attempt_at <= $1::timestamptz)
         ORDER BY created_at ASC, id ASC
         LIMIT $2
         FOR UPDATE SKIP LOCKED
       )
       UPDATE notification_deliveries d
       SET status = 'delivering'
       FROM due
       WHERE d.id = due.id
       RETURNING d.*`,
      [now, limit],
    );
    return res.rows.map((row) => this.mapDeliveryRow(row));
  }

  async completeNotificationDelivery(
    id: string,
    completion: NotificationDeliveryCompletion,
  ): Promise<NotificationDeliveryRecord | null> {
    const res = await this.pg.query(
      `UPDATE notification_deliveries
       SET status = 'delivered', http_status = $1, response_ms = $2, error = NULL,
           next_attempt_at = NULL, delivered_at = $3::timestamptz
       WHERE id = $4
       RETURNING *`,
      [completion.httpStatus ?? null, completion.responseMs ?? null, completion.deliveredAt, id],
    );
    return res.rows[0] ? this.mapDeliveryRow(res.rows[0]) : null;
  }

  async failNotificationDelivery(
    id: string,
    failure: NotificationDeliveryFailure,
  ): Promise<NotificationDeliveryRecord | null> {
    const res = await this.pg.query(
      `UPDATE notification_deliveries
       SET status = $1, attempt = $2, http_status = $3, error = $4, response_ms = $5,
           next_attempt_at = $6::timestamptz
       WHERE id = $7
       RETURNING *`,
      [
        failure.status,
        failure.attempt,
        failure.httpStatus ?? null,
        failure.error ?? null,
        failure.responseMs ?? null,
        failure.nextAttemptAt ?? null,
        id,
      ],
    );
    return res.rows[0] ? this.mapDeliveryRow(res.rows[0]) : null;
  }

  async listNotificationDeliveries(
    subscriptionId: string,
    limit = 20,
  ): Promise<NotificationDeliveryRecord[]> {
    const res = await this.pg.query(
      `SELECT * FROM notification_deliveries WHERE subscription_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2`,
      [subscriptionId, limit],
    );
    return res.rows.map((row) => this.mapDeliveryRow(row));
  }

  async getNotificationDelivery(id: string): Promise<NotificationDeliveryRecord | null> {
    const res = await this.pg.query(
      `SELECT * FROM notification_deliveries WHERE id = $1 LIMIT 1`,
      [id],
    );
    return res.rows[0] ? this.mapDeliveryRow(res.rows[0]) : null;
  }

  async replayNotificationDelivery(
    id: string,
    now: string,
  ): Promise<NotificationDeliveryRecord | null> {
    const res = await this.pg.query(
      `UPDATE notification_deliveries
       SET status = 'pending', attempt = 0, http_status = NULL, error = NULL,
           response_ms = NULL, next_attempt_at = $1::timestamptz, delivered_at = NULL
       WHERE id = $2 AND status IN ('failed', 'dead')
       RETURNING *`,
      [now, id],
    );
    return res.rows[0] ? this.mapDeliveryRow(res.rows[0]) : null;
  }

  async nextNotificationSequence(factoryId: string): Promise<number> {
    const key = `notification_sequence:${factoryId}`;
    const res = await this.pg.query(
      `INSERT INTO settings (name, value) VALUES ($1, '1')
       ON CONFLICT (name) DO UPDATE SET value = (settings.value::bigint + 1)::text
       RETURNING value`,
      [key],
    );
    return Number(res.rows[0]!.value);
  }

  async createFactory(
    workspace: Omit<FactoryRecord, "version" | "wakeCountWindow"> & { wakeCountWindow?: number },
  ): Promise<FactoryRecord> {
    const res = await this.pg.query(
      `INSERT INTO factories
       (id, name, goal, instructions, definition_mode, definition_name, definition_source_json, organization_id, team_id, owner_user_id, kind, repos_json, status, version, lease_owner, lease_expires_at, last_wake_at, wake_count_window, wake_window_started_at, session_summary, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 0, $14, $15::timestamptz, $16::timestamptz, $17, $18::timestamptz, $19, $20::timestamptz, $21::timestamptz)
       RETURNING *`,
      [
        workspace.id,
        workspace.name,
        workspace.goal ?? null,
        workspace.instructions ?? null,
        workspace.definitionMode ?? "auto",
        workspace.definitionName ?? null,
        workspace.definitionSource ? JSON.stringify(workspace.definitionSource) : null,
        workspace.organizationId ?? null,
        workspace.teamId ?? null,
        workspace.ownerUserId ?? null,
        workspace.kind ?? (workspace.organizationId || workspace.teamId ? "shared" : "private"),
        JSON.stringify(workspace.repos ?? []),
        workspace.status ?? "active",
        workspace.leaseOwner ?? null,
        workspace.leaseExpiresAt ?? null,
        workspace.lastWakeAt ?? null,
        workspace.wakeCountWindow ?? 0,
        workspace.wakeWindowStartedAt ?? null,
        workspace.sessionSummary ?? null,
        workspace.createdAt,
        workspace.updatedAt,
      ],
    );
    if (workspace.ownerUserId) {
      try {
        await this.tenancy.upsertFactoryMember(workspace.id, workspace.ownerUserId, "owner", workspace.createdAt);
      } catch {
        // Best-effort membership for stores seeded before tenancy tables existed.
      }
    }
    if (res.rows[0]) return mapFactoryRow(res.rows[0]);
    return {
      ...workspace,
      definitionMode: workspace.definitionMode ?? "auto",
      repos: workspace.repos ?? [],
      status: workspace.status ?? "active",
      version: 0,
      wakeCountWindow: workspace.wakeCountWindow ?? 0,
    };
  }

  async getFactory(id: string): Promise<FactoryRecord | null> {
    const res = await this.pg.query(`SELECT * FROM factories WHERE id = $1 LIMIT 1`, [id]);
    return res.rows[0] ? mapFactoryRow(res.rows[0]) : null;
  }

  async deleteFactory(id: string): Promise<boolean> {
    const res = await this.pg.query(`DELETE FROM factories WHERE id = $1 RETURNING id`, [id]);
    return (res.rows.length ?? 0) > 0;
  }

  async listFactories(filter: FactoryListFilter = {}): Promise<FactoryRecord[]> {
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

    if (filter.name !== undefined) {
      conds.push(`name = $${idx++}`);
      params.push(filter.name);
    }
    if (filter.organizationId !== undefined) {
      conds.push(`organization_id = $${idx++}`);
      params.push(filter.organizationId);
    }
    if (filter.teamId !== undefined) {
      conds.push(`team_id = $${idx++}`);
      params.push(filter.teamId);
    }
    if (filter.ownerUserId !== undefined) {
      conds.push(`owner_user_id = $${idx++}`);
      params.push(filter.ownerUserId);
    }
    if (filter.kind !== undefined) {
      if (Array.isArray(filter.kind)) {
        if (filter.kind.length > 0) {
          const placeholders = filter.kind.map(() => `$${idx++}`).join(", ");
          conds.push(`kind IN (${placeholders})`);
          params.push(...filter.kind);
        }
      } else {
        conds.push(`kind = $${idx++}`);
        params.push(filter.kind);
      }
    }
    if (filter.cursor) {
      pushDescCursor(
        conds,
        params,
        () => idx++,
        [{ column: "updated_at", value: filter.cursor.updatedAt, cast: "timestamptz" }],
        "id",
        filter.cursor.id,
      );
    }
    const whereClause = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    params.push(clampLimit(filter.limit, 50, 201));
    const res = await this.pg.query(
      `SELECT * FROM factories ${whereClause} ORDER BY updated_at DESC, id DESC LIMIT $${idx}`,
      params,
    );
    return res.rows.map(mapFactoryRow);
  }

  async updateFactory(
    id: string,
    patch: FactoryUpdatePatch,
    expectedVersion?: number,
  ): Promise<FactoryRecord | null> {
    const sets: string[] = ["version = version + 1"];
    const params: unknown[] = [];
    let idx = 1;

    if (patch.name !== undefined) {
      sets.push(`name = $${idx++}`);
      params.push(patch.name);
    }
    if (patch.goal !== undefined) {
      sets.push(`goal = $${idx++}`);
      params.push(patch.goal);
    }
    if (patch.instructions !== undefined) {
      sets.push(`instructions = $${idx++}`);
      params.push(patch.instructions);
    }
    if (patch.definitionMode !== undefined) {
      sets.push(`definition_mode = $${idx++}`);
      params.push(patch.definitionMode);
    }
    if (patch.definitionName !== undefined) {
      sets.push(`definition_name = $${idx++}`);
      params.push(patch.definitionName);
    }
    if (patch.definitionSource !== undefined) {
      sets.push(`definition_source_json = $${idx++}`);
      params.push(patch.definitionSource ? JSON.stringify(patch.definitionSource) : null);
    }
    if (patch.repos !== undefined) {
      sets.push(`repos_json = $${idx++}`);
      params.push(JSON.stringify(patch.repos));
    }
    if (patch.organizationId !== undefined) {
      sets.push(`organization_id = $${idx++}`);
      params.push(patch.organizationId);
    }
    if (patch.teamId !== undefined) {
      sets.push(`team_id = $${idx++}`);
      params.push(patch.teamId);
    }
    if (patch.ownerUserId !== undefined) {
      sets.push(`owner_user_id = $${idx++}`);
      params.push(patch.ownerUserId);
    }
    if (patch.kind !== undefined) {
      sets.push(`kind = $${idx++}`);
      params.push(patch.kind);
    }
    if (patch.status !== undefined) {
      sets.push(`status = $${idx++}`);
      params.push(patch.status);
      if (patch.status !== "active") {
        sets.push("lease_owner = NULL", "lease_expires_at = NULL");
      }
    }
    if (patch.sessionSummary !== undefined) {
      sets.push(`session_summary = $${idx++}`);
      params.push(patch.sessionSummary);
    }
    if (patch.lastWakeAt !== undefined) {
      sets.push(`last_wake_at = $${idx++}::timestamptz`);
      params.push(patch.lastWakeAt);
    }
    if (patch.wakeCountWindow !== undefined) {
      sets.push(`wake_count_window = $${idx++}`);
      params.push(patch.wakeCountWindow);
    }
    if (patch.wakeWindowStartedAt !== undefined) {
      sets.push(`wake_window_started_at = $${idx++}::timestamptz`);
      params.push(patch.wakeWindowStartedAt);
    }

    sets.push(`updated_at = $${idx++}::timestamptz`);
    params.push(patch.updatedAt ?? new Date().toISOString());

    const idParam = `$${idx++}`;
    params.push(id);
    let where = `WHERE id = ${idParam}`;
    if (expectedVersion !== undefined) {
      where += ` AND version = $${idx++}`;
      params.push(expectedVersion);
    }

    const res = await this.pg.query(
      `UPDATE factories SET ${sets.join(", ")} ${where} RETURNING *`,
      params,
    );
    return res.rows[0] ? mapFactoryRow(res.rows[0]) : null;
  }

  async appendFactoryMessage(
    msg: Omit<FactoryMessageRecord, "id" | "seq"> & { id?: string },
  ): Promise<FactoryMessageRecord> {
    const id = msg.id ?? `wmsg-${randomUUID().slice(0, 8)}`;
    return this.pg.transaction(async (pg) => {
      await pg.query(`SELECT id FROM factories WHERE id = $1 FOR UPDATE`, [msg.factoryId]);
      const res = await pg.query(
        `INSERT INTO factory_messages
         (id, factory_id, seq, role, content, attachments_json, user_id, tool_calls_json, trigger_event_ids_json, usage_json, created_at)
         VALUES (
           $1, $2,
           COALESCE((SELECT MAX(seq) FROM factory_messages WHERE factory_id = $2), 0) + 1,
           $3, $4, $5, $6, $7, $8, $9, $10::timestamptz
         )
         RETURNING *`,
        [
          id,
          msg.factoryId,
          msg.role,
          msg.content,
          JSON.stringify(msg.attachments ?? []),
          msg.userId ?? null,
          msg.toolCalls ? JSON.stringify(msg.toolCalls) : null,
          msg.triggerEventIds ? JSON.stringify(msg.triggerEventIds) : null,
          msg.usage ? JSON.stringify(msg.usage) : null,
          msg.createdAt,
        ],
      );
      if (res.rows[0]) return mapFactoryMessageRow(res.rows[0]);
      return {
        id,
        factoryId: msg.factoryId,
        seq: 1,
        role: msg.role,
        content: msg.content,
        ...(msg.attachments ? { attachments: msg.attachments } : {}),
        ...(msg.userId ? { userId: msg.userId } : {}),
        ...(msg.toolCalls ? { toolCalls: msg.toolCalls } : {}),
        ...(msg.triggerEventIds ? { triggerEventIds: msg.triggerEventIds } : {}),
        ...(msg.usage ? { usage: msg.usage } : {}),
        createdAt: msg.createdAt,
      };
    });
  }

  async listFactoryMessages(
    factoryId: string,
    options: { limit?: number; afterSeq?: number; userId?: string } = {},
  ): Promise<FactoryMessageRecord[]> {
    const limit = clampLimit(options.limit, 100, 200);
    const conds = ["factory_id = $1"];
    const params: unknown[] = [factoryId];
    let idx = 2;
    if (options.userId !== undefined) {
      conds.push(`user_id = $${idx++}`);
      params.push(options.userId);
    }
    if (options.afterSeq !== undefined) {
      conds.push(`seq > $${idx++}`);
      params.push(options.afterSeq);
    }
    params.push(limit);
    const limitIdx = idx++;
    const res =
      options.afterSeq !== undefined
        ? await this.pg.query(
            `SELECT * FROM factory_messages
             WHERE ${conds.join(" AND ")}
             ORDER BY seq ASC
             LIMIT $${limitIdx}`,
            params,
          )
        : await this.pg.query(
            `SELECT * FROM factory_messages
             WHERE ${conds.join(" AND ")}
             ORDER BY seq DESC
             LIMIT $${limitIdx}`,
            params,
          );
    return options.afterSeq !== undefined
      ? res.rows.map(mapFactoryMessageRow)
      : res.rows.map(mapFactoryMessageRow).reverse();
  }

  async getFactoryUserContext(
    factoryId: string,
    userId: string,
  ): Promise<FactoryUserContextRecord | null> {
    const res = await this.pg.query(
      `SELECT * FROM factory_user_context WHERE factory_id = $1 AND user_id = $2 LIMIT 1`,
      [factoryId, userId],
    );
    return res.rows[0] ? mapFactoryUserContextRow(res.rows[0]) : null;
  }

  async saveFactoryUserContext(
    factoryId: string,
    userId: string,
    patch: FactoryUserContextPatch,
  ): Promise<FactoryUserContextRecord> {
    const existing = await this.getFactoryUserContext(factoryId, userId);
    const preferences = {
      ...(existing?.preferences ?? {}),
      ...(patch.preferences ?? {}),
    };
    const sessionSummary =
      patch.sessionSummary !== undefined
        ? patch.sessionSummary
        : (existing?.sessionSummary ?? null);
    const nowIso = new Date().toISOString();
    const res = await this.pg.query(
      `INSERT INTO factory_user_context
       (factory_id, user_id, preferences_json, session_summary, created_at, updated_at)
       VALUES ($1, $2, $3::jsonb, $4, $5::timestamptz, $6::timestamptz)
       ON CONFLICT (factory_id, user_id) DO UPDATE SET
         preferences_json = EXCLUDED.preferences_json,
         session_summary = EXCLUDED.session_summary,
         updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [
        factoryId,
        userId,
        JSON.stringify(preferences),
        sessionSummary,
        existing?.createdAt ?? nowIso,
        nowIso,
      ],
    );
    return res.rows[0]
      ? mapFactoryUserContextRow(res.rows[0])
      : {
          factoryId,
          userId,
          preferences,
          ...(sessionSummary ? { sessionSummary } : {}),
          createdAt: existing?.createdAt ?? nowIso,
          updatedAt: nowIso,
        };
  }

  async assignFactoryPrivateDataToUser(factoryId: string, userId: string): Promise<void> {
    await this.pg.query(
      `UPDATE factory_messages SET user_id = $1 WHERE factory_id = $2 AND user_id IS NULL`,
      [userId, factoryId],
    );
    await this.pg.query(
      `UPDATE coordinator_events SET user_id = $1 WHERE factory_id = $2 AND user_id IS NULL`,
      [userId, factoryId],
    );
    const factoryRes = await this.pg.query(
      `SELECT session_summary FROM factories WHERE id = $1`,
      [factoryId],
    );
    const summary = factoryRes.rows[0]?.session_summary;
    if (typeof summary === "string" && summary.length > 0) {
      const existing = await this.getFactoryUserContext(factoryId, userId);
      await this.saveFactoryUserContext(factoryId, userId, {
        sessionSummary: existing?.sessionSummary ?? summary,
      });
      await this.pg.query(`UPDATE factories SET session_summary = NULL WHERE id = $1`, [factoryId]);
    }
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
    const availableAt = event.availableAt ?? event.createdAt;
    const dedupeKey = event.dedupeKey && event.dedupeKey.length > 0 ? event.dedupeKey : null;
    const res = await this.pg.query(
      `INSERT INTO coordinator_events
       (id, factory_id, kind, dedupe_key, user_id, payload_json, status, attempts, available_at, error_message, created_at, processed_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'pending', 0, $7::timestamptz, $8, $9::timestamptz, NULL)
       ON CONFLICT (factory_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
       RETURNING *`,
      [
        id,
        event.factoryId,
        event.kind,
        dedupeKey,
        event.userId ?? null,
        JSON.stringify(event.payload ?? {}),
        availableAt,
        event.errorMessage ?? null,
        event.createdAt,
      ],
    );
    return res.rows[0] ? mapCoordinatorEventRow(res.rows[0]) : null;
  }

  async listCoordinatorEvents(
    factoryId: string,
    options: { status?: CoordinatorEventStatus | CoordinatorEventStatus[]; limit?: number } = {},
  ): Promise<CoordinatorEventRecord[]> {
    const conds: string[] = ["factory_id = $1"];
    const params: unknown[] = [factoryId];
    let idx = 2;

    if (options.status) {
      if (Array.isArray(options.status)) {
        if (options.status.length > 0) {
          const placeholders = options.status.map(() => `$${idx++}`).join(", ");
          conds.push(`status IN (${placeholders})`);
          params.push(...options.status);
        }
      } else {
        conds.push(`status = $${idx++}`);
        params.push(options.status);
      }
    }

    params.push(clampLimit(options.limit, 50, 200));
    const res = await this.pg.query(
      `SELECT * FROM coordinator_events
       WHERE ${conds.join(" AND ")}
       ORDER BY available_at ASC, created_at ASC
       LIMIT $${idx}`,
      params,
    );
    return res.rows.map(mapCoordinatorEventRow);
  }

  async claimNextCoordinatorBatch(
    leaseOwner: string,
    leaseTtlMs: number,
    options: { nowIso?: string; maxEvents?: number } = {},
  ): Promise<CoordinatorEventBatch | null> {
    const nowMs = options.nowIso ? Date.parse(options.nowIso) : Date.now();
    const safeNowMs = Number.isNaN(nowMs) ? Date.now() : nowMs;
    const nowIso = new Date(safeNowMs).toISOString();
    const expiresIso = new Date(safeNowMs + leaseTtlMs).toISOString();
    const maxEvents = clampLimit(options.maxEvents, 100, 200);

    return this.pg.transaction(async (pg) => {
      const wsRes = await pg.query(
        `UPDATE factories
         SET lease_owner = $1, lease_expires_at = $2::timestamptz, updated_at = $3::timestamptz
         WHERE id = (
           SELECT w.id FROM factories w
           WHERE w.status = 'active'
             AND (w.lease_expires_at IS NULL OR w.lease_expires_at <= $3::timestamptz)
             AND EXISTS (
               SELECT 1 FROM coordinator_events e
               WHERE e.factory_id = w.id
                 AND (
                   (e.status = 'pending' AND e.available_at <= $3::timestamptz)
                   OR (e.status = 'processing' AND w.lease_expires_at IS NOT NULL AND w.lease_expires_at <= $3::timestamptz)
                 )
             )
           ORDER BY w.updated_at ASC
           LIMIT 1
           FOR UPDATE SKIP LOCKED
         )
         RETURNING *`,
        [leaseOwner, expiresIso, nowIso],
      );

      const wsRow = wsRes.rows[0];
      if (!wsRow) return null;
      const workspace = mapFactoryRow(wsRow);

      const evRes = await pg.query(
        `UPDATE coordinator_events
         SET status = 'processing', attempts = attempts + 1
         WHERE id IN (
           SELECT id FROM coordinator_events
           WHERE factory_id = $1
             AND ((status = 'pending' AND available_at <= $2::timestamptz) OR status = 'processing')
           ORDER BY available_at ASC, created_at ASC, id ASC
           LIMIT $3
           FOR UPDATE SKIP LOCKED
         )
         RETURNING *`,
        [workspace.id, nowIso, maxEvents],
      );

      if (evRes.rows.length === 0) {
        await pg.query(
          `UPDATE factories SET lease_owner = NULL, lease_expires_at = NULL WHERE id = $1 AND lease_owner = $2`,
          [workspace.id, leaseOwner],
        );
        return null;
      }

      const events = evRes.rows.map(mapCoordinatorEventRow).sort((a, b) => {
        if (a.availableAt !== b.availableAt) return a.availableAt.localeCompare(b.availableAt);
        if (a.createdAt !== b.createdAt) return a.createdAt.localeCompare(b.createdAt);
        return a.id.localeCompare(b.id);
      });

      return { factory: workspace, events };
    });
  }

  async completeCoordinatorEvents(
    eventIds: string[],
    outcome:
      | { status: "done"; processedAt?: string }
      | { status: "failed"; errorMessage: string; retryAt?: string; processedAt?: string },
  ): Promise<void> {
    if (eventIds.length === 0) return;
    const nowIso = outcome.processedAt ?? new Date().toISOString();

    if (outcome.status === "done") {
      await this.pg.query(
        `UPDATE coordinator_events
         SET status = 'done', error_message = NULL, processed_at = $1::timestamptz
         WHERE id = ANY($2::text[])`,
        [nowIso, eventIds],
      );
      return;
    }

    if (outcome.retryAt) {
      await this.pg.query(
        `UPDATE coordinator_events
         SET status = 'pending', error_message = $1, available_at = $2::timestamptz, processed_at = NULL
         WHERE id = ANY($3::text[])`,
        [outcome.errorMessage, outcome.retryAt, eventIds],
      );
      return;
    }

    await this.pg.query(
      `UPDATE coordinator_events
       SET status = 'failed', error_message = $1, processed_at = $2::timestamptz
       WHERE id = ANY($3::text[])`,
      [outcome.errorMessage, nowIso, eventIds],
    );
  }

  async renewFactoryLease(
    factoryId: string,
    leaseOwner: string,
    leaseTtlMs: number,
  ): Promise<boolean> {
    const now = Date.now();
    const res = await this.pg.query(
      `UPDATE factories
       SET lease_expires_at = $1::timestamptz, updated_at = $2::timestamptz
       WHERE id = $3 AND status = 'active' AND lease_owner = $4
       RETURNING id`,
      [new Date(now + leaseTtlMs).toISOString(), new Date(now).toISOString(), factoryId, leaseOwner],
    );
    return res.rows.length > 0;
  }

  async releaseFactoryLease(factoryId: string, leaseOwner: string): Promise<boolean> {
    const res = await this.pg.query(
      `UPDATE factories
       SET lease_owner = NULL, lease_expires_at = NULL, updated_at = $1::timestamptz
       WHERE id = $2 AND lease_owner = $3
       RETURNING id`,
      [new Date().toISOString(), factoryId, leaseOwner],
    );
    return res.rows.length > 0;
  }

  async attachRunToFactory(runId: string, factoryId: string | null): Promise<RunRecord | null> {
    const res = await this.pg.query(
      `UPDATE runs SET factory_id = $1, updated_at = $2::timestamptz WHERE id = $3 RETURNING *`,
      [factoryId, new Date().toISOString(), runId],
    );
    return res.rows[0] ? mapRunRow(res.rows[0]) : null;
  }

  async attachBlueprintRunToFactory(blueprintRunId: string, factoryId: string | null): Promise<BlueprintRunRecord | null> {
    const res = await this.pg.query(
      `UPDATE blueprint_runs SET factory_id = $1, updated_at = $2::timestamptz WHERE id = $3 RETURNING *`,
      [factoryId, new Date().toISOString(), blueprintRunId],
    );
    return res.rows[0] ? mapBlueprintRunRow(res.rows[0]) : null;
  }

  async listBlueprintRunsForFactory(
    factoryId: string,
    limit = 50,
    cursor?: PageCursor,
  ): Promise<BlueprintRunRecord[]> {
    const conds = ["factory_id = $1"];
    const params: unknown[] = [factoryId];
    let idx = 2;
    if (cursor) {
      pushDescCursor(
        conds,
        params,
        () => idx++,
        [{ column: "updated_at", value: cursor.updatedAt, cast: "timestamptz" }],
        "id",
        cursor.id,
      );
    }
    params.push(Math.max(1, Math.floor(limit)));
    const res = await this.pg.query(
      `SELECT * FROM blueprint_runs WHERE ${conds.join(" AND ")} ORDER BY updated_at DESC, id DESC LIMIT $${idx}`,
      params,
    );
    return res.rows.map(mapBlueprintRunRow);
  }

  async createTask(input: TaskCreateInput): Promise<TaskRecord> {
    const id = input.id ?? `ptask-${randomUUID().slice(0, 8)}`;
    const createdAt = input.createdAt;
    const updatedAt = input.updatedAt ?? createdAt;
    const status: TaskStatus = input.status ?? "queued";
    const priority: TaskPriority = input.priority ?? "medium";
    const tags = input.tags ?? [];
    const linkedRunIds = mergeTaskLinkIds(
      input.linkedRunIds,
      input.linkedBlueprintRunIds,
      input.linkedTaskIds,
    );
    const prRefs = input.prRefs ?? [];

    return this.pg.transaction(async (pg) => {
      const seqRes = await pg.query<{ next_task_seq: number }>(
        `UPDATE factories SET next_task_seq = next_task_seq + 1 WHERE id = $1 RETURNING next_task_seq`,
        [input.factoryId],
      );
      if (!seqRes.rows[0]) {
        throw new Error(`Workspace '${input.factoryId}' not found.`);
      }
      const taskKey = `DF-${Number(seqRes.rows[0].next_task_seq) - 1}`;

      const res = await pg.query(
        `INSERT INTO tasks
         (id, factory_id, task_key, parent_task_id, title, description, status, priority, tags_json, notes, attachments_json, linked_run_ids_json, pr_refs_json, factory_resolution, version, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, 0, $15::timestamptz, $16::timestamptz)
         RETURNING *`,
        [
          id,
          input.factoryId,
          taskKey,
          input.parentTaskId ?? null,
          input.title,
          input.description ?? null,
          status,
          priority,
          JSON.stringify(tags),
          input.notes ?? null,
          JSON.stringify(input.attachments ?? []),
          JSON.stringify(linkedRunIds),
          JSON.stringify(prRefs),
          input.factoryResolution ? JSON.stringify(input.factoryResolution) : null,
          createdAt,
          updatedAt,
        ],
      );
      if (res.rows[0]) return mapTaskRow(res.rows[0]);
      return {
        id,
        factoryId: input.factoryId,
        taskKey,
        ...(input.parentTaskId ? { parentTaskId: input.parentTaskId } : {}),
        title: input.title,
        ...(input.description !== undefined ? { description: input.description } : {}),
        status,
        priority,
        tags,
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
        ...(input.attachments ? { attachments: input.attachments } : {}),
        linkedRunIds,
        prRefs,
        ...(input.factoryResolution ? { factoryResolution: input.factoryResolution } : {}),
        version: 0,
        createdAt,
        updatedAt,
      };
    });
  }

  async getTask(
    factoryId: string,
    taskIdOrKey: string,
  ): Promise<TaskRecord | null> {
    const res = await this.pg.query(
      `SELECT * FROM tasks WHERE factory_id = $1 AND (id = $2 OR task_key = $2) LIMIT 1`,
      [factoryId, taskIdOrKey],
    );
    return res.rows[0] ? mapTaskRow(res.rows[0]) : null;
  }

  async listTasksForRun(
    factoryId: string,
    runId: string,
    explicitTaskIdOrKey?: string,
  ): Promise<TaskRecord[]> {
    const res = await this.pg.query(
      `SELECT * FROM tasks
       WHERE factory_id = $1 AND (
         id = $3 OR task_key = $3 OR linked_run_ids_json::jsonb ? $2
       )
       ORDER BY updated_at DESC, id DESC`,
      [factoryId, runId, explicitTaskIdOrKey ?? null],
    );
    return res.rows.map(mapTaskRow);
  }

  async listTasks(
    factoryId: string,
    filter: TaskListFilter = {},
  ): Promise<TaskRecord[]> {
    const conds: string[] = ["factory_id = $1"];
    const params: unknown[] = [factoryId];
    let idx = 2;

    if (filter.status !== undefined) {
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

    if (filter.priority !== undefined) {
      if (Array.isArray(filter.priority)) {
        if (filter.priority.length > 0) {
          const placeholders = filter.priority.map(() => `$${idx++}`).join(", ");
          conds.push(`priority IN (${placeholders})`);
          params.push(...filter.priority);
        }
      } else {
        conds.push(`priority = $${idx++}`);
        params.push(filter.priority);
      }
    }

    if (filter.parentTaskId !== undefined) {
      if (filter.parentTaskId === null) {
        conds.push("parent_task_id IS NULL");
      } else {
        conds.push(`parent_task_id = $${idx++}`);
        params.push(filter.parentTaskId);
      }
    }

    if (filter.tag !== undefined && filter.tag.length > 0) {
      conds.push(
        `EXISTS (SELECT 1 FROM jsonb_array_elements_text(tags_json::jsonb) AS t(val) WHERE t.val = $${idx++})`,
      );
      params.push(filter.tag);
    }
    if (filter.cursor) {
      pushDescCursor(
        conds,
        params,
        () => idx++,
        [{ column: "updated_at", value: filter.cursor.updatedAt, cast: "timestamptz" }],
        "id",
        filter.cursor.id,
      );
    }

    params.push(clampLimit(filter.limit, 50, 201));
    const res = await this.pg.query(
      `SELECT * FROM tasks
       WHERE ${conds.join(" AND ")}
       ORDER BY updated_at DESC, id DESC
       LIMIT $${idx}`,
      params,
    );
    return res.rows.map(mapTaskRow);
  }

  async updateTask(
    factoryId: string,
    taskIdOrKey: string,
    patch: TaskUpdatePatch,
    expectedVersion?: number,
  ): Promise<TaskRecord | null> {
    const nowIso = patch.updatedAt ?? new Date().toISOString();
    return this.pg.transaction(async (pg) => {
      const currentRes = await pg.query(
        `SELECT * FROM tasks WHERE factory_id = $1 AND (id = $2 OR task_key = $2) LIMIT 1 FOR UPDATE`,
        [factoryId, taskIdOrKey],
      );
      if (!currentRes.rows[0]) return null;

      const current = mapTaskRow(currentRes.rows[0]);
      if (expectedVersion !== undefined && current.version !== expectedVersion) {
        throw new VersionConflictError({
          code: "TASK_VERSION_CONFLICT",
          entityId: current.id,
          expectedVersion,
          currentVersion: current.version,
          message: `Project task '${current.taskKey}' version conflict: expected ${expectedVersion}, current is ${current.version}.`,
        });
      }

      const sets: string[] = ["version = version + 1", "updated_at = $1::timestamptz"];
      const params: unknown[] = [nowIso];
      let idx = 2;

      if (patch.parentTaskId !== undefined) {
        sets.push(`parent_task_id = $${idx++}`);
        params.push(patch.parentTaskId);
      }
      if (patch.title !== undefined) {
        sets.push(`title = $${idx++}`);
        params.push(patch.title);
      }
      if (patch.description !== undefined) {
        sets.push(`description = $${idx++}`);
        params.push(patch.description);
      }
      if (patch.status !== undefined) {
        sets.push(`status = $${idx++}`);
        params.push(patch.status);
      }
      if (patch.priority !== undefined) {
        sets.push(`priority = $${idx++}`);
        params.push(patch.priority);
      }
      if (patch.tags !== undefined) {
        sets.push(`tags_json = $${idx++}`);
        params.push(JSON.stringify(patch.tags));
      }
      if (patch.notes !== undefined) {
        sets.push(`notes = $${idx++}`);
        params.push(patch.notes);
      }
      if (patch.attachments !== undefined) {
        sets.push(`attachments_json = $${idx++}`);
        params.push(JSON.stringify(patch.attachments));
      }
      if (
        patch.linkedRunIds !== undefined ||
        patch.linkedBlueprintRunIds !== undefined ||
        patch.linkedTaskIds !== undefined
      ) {
        const next = mergeTaskLinkIds(
          patch.linkedRunIds ?? current.linkedRunIds,
          patch.linkedBlueprintRunIds,
          patch.linkedTaskIds,
        );
        sets.push(`linked_run_ids_json = $${idx++}`);
        params.push(JSON.stringify(next));
      }
      if (patch.prRefs !== undefined) {
        sets.push(`pr_refs_json = $${idx++}`);
        params.push(JSON.stringify(patch.prRefs));
      }
      if (patch.factoryResolution !== undefined) {
        sets.push(`factory_resolution = $${idx++}::jsonb`);
        params.push(patch.factoryResolution ? JSON.stringify(patch.factoryResolution) : null);
      }

      const idParam = `$${idx++}`;
      const wsParam = `$${idx++}`;
      params.push(current.id, factoryId);

      const res = await pg.query(
        `UPDATE tasks SET ${sets.join(", ")} WHERE id = ${idParam} AND factory_id = ${wsParam} RETURNING *`,
        params,
      );
      return res.rows[0] ? mapTaskRow(res.rows[0]) : null;
    });
  }

  async deleteTask(
    factoryId: string,
    taskIdOrKey: string,
    expectedVersion?: number,
  ): Promise<boolean> {
    return this.pg.transaction(async (pg) => {
      const currentRes = await pg.query(
        `SELECT * FROM tasks WHERE factory_id = $1 AND (id = $2 OR task_key = $2) LIMIT 1 FOR UPDATE`,
        [factoryId, taskIdOrKey],
      );
      if (!currentRes.rows[0]) return false;

      const current = mapTaskRow(currentRes.rows[0]);
      if (expectedVersion !== undefined && current.version !== expectedVersion) {
        throw new VersionConflictError({
          code: "TASK_VERSION_CONFLICT",
          entityId: current.id,
          expectedVersion,
          currentVersion: current.version,
          message: `Project task '${current.taskKey}' version conflict: expected ${expectedVersion}, current is ${current.version}.`,
        });
      }

      const res = await pg.query(
        `DELETE FROM tasks WHERE id = $1 AND factory_id = $2 RETURNING id`,
        [current.id, factoryId],
      );
      return res.rows.length > 0;
    });
  }

  async upsertLibraryDocument(
    input: LibraryDocumentUpsertInput,
  ): Promise<{
    document: LibraryDocumentRecord;
    revision: LibraryDocumentRevisionRecord;
    created: boolean;
  }> {
    const nowIso = input.nowIso ?? new Date().toISOString();
    return this.pg.transaction(async (pg) => {
      // Lock the workspace row so concurrent creates of the same path serialize cleanly.
      const wsRes = await pg.query(`SELECT id FROM factories WHERE id = $1 FOR UPDATE`, [
        input.factoryId,
      ]);
      if (!wsRes.rows[0]) {
        throw new Error(`Workspace '${input.factoryId}' not found.`);
      }

      const existingRes = await pg.query(
        `SELECT * FROM library_documents WHERE factory_id = $1 AND path = $2 LIMIT 1 FOR UPDATE`,
        [input.factoryId, input.path],
      );

      if (!existingRes.rows[0]) {
        if (input.expectedVersion !== undefined && input.expectedVersion !== 0) {
          throw new VersionConflictError({
            code: "LIBRARY_DOCUMENT_VERSION_CONFLICT",
            entityId: input.path,
            expectedVersion: input.expectedVersion,
            message: `Document '${input.path}' does not exist; expected version ${input.expectedVersion}.`,
          });
        }
        if (input.expectedEtag !== undefined) {
          throw new VersionConflictError({
            code: "LIBRARY_DOCUMENT_VERSION_CONFLICT",
            entityId: input.path,
            expectedEtag: input.expectedEtag,
            message: `Document '${input.path}' does not exist; expected ETag '${input.expectedEtag}'.`,
          });
        }

        const docId = input.id ?? `pdoc-${randomUUID().slice(0, 8)}`;
        const revId = `pdrev-${randomUUID().slice(0, 8)}`;

        const docRes = await pg.query(
          `INSERT INTO library_documents
           (id, factory_id, path, content_type, blob_key, size_bytes, version, etag, author_kind, author_run_id, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, 1, $7, $8, $9, $10::timestamptz, $11::timestamptz)
           RETURNING *`,
          [
            docId,
            input.factoryId,
            input.path,
            input.contentType,
            input.blobKey,
            input.sizeBytes,
            input.etag,
            input.authorKind,
            input.authorRunId ?? null,
            nowIso,
            nowIso,
          ],
        );

        const revRes = await pg.query(
          `INSERT INTO library_document_revisions
           (id, document_id, version, blob_key, size_bytes, author_kind, author_run_id, summary, created_at)
           VALUES ($1, $2, 1, $3, $4, $5, $6, $7, $8::timestamptz)
           RETURNING *`,
          [
            revId,
            docId,
            input.blobKey,
            input.sizeBytes,
            input.authorKind,
            input.authorRunId ?? null,
            input.summary ?? null,
            nowIso,
          ],
        );

        const document = docRes.rows[0]
          ? mapLibraryDocumentRow(docRes.rows[0])
          : {
              id: docId,
              factoryId: input.factoryId,
              path: input.path,
              contentType: input.contentType,
              blobKey: input.blobKey,
              sizeBytes: input.sizeBytes,
              version: 1,
              etag: input.etag,
              authorKind: input.authorKind,
              ...(input.authorRunId ? { authorRunId: input.authorRunId } : {}),
              createdAt: nowIso,
              updatedAt: nowIso,
            };
        const revision = revRes.rows[0]
          ? mapLibraryDocumentRevisionRow(revRes.rows[0])
          : {
              id: revId,
              documentId: docId,
              version: 1,
              blobKey: input.blobKey,
              sizeBytes: input.sizeBytes,
              authorKind: input.authorKind,
              ...(input.authorRunId ? { authorRunId: input.authorRunId } : {}),
              ...(input.summary !== undefined ? { summary: input.summary } : {}),
              createdAt: nowIso,
            };
        return { document, revision, created: true };
      }

      const existing = mapLibraryDocumentRow(existingRes.rows[0]);
      if (input.expectedVersion !== undefined && existing.version !== input.expectedVersion) {
        throw new VersionConflictError({
          code: "LIBRARY_DOCUMENT_VERSION_CONFLICT",
          entityId: existing.id,
          expectedVersion: input.expectedVersion,
          currentVersion: existing.version,
          currentEtag: existing.etag,
          message: `Document '${existing.path}' version conflict: expected ${input.expectedVersion}, current is ${existing.version}.`,
        });
      }
      if (input.expectedEtag !== undefined && existing.etag !== input.expectedEtag) {
        throw new VersionConflictError({
          code: "LIBRARY_DOCUMENT_VERSION_CONFLICT",
          entityId: existing.id,
          expectedEtag: input.expectedEtag,
          currentVersion: existing.version,
          currentEtag: existing.etag,
          message: `Document '${existing.path}' ETag conflict: expected '${input.expectedEtag}', current is '${existing.etag}'.`,
        });
      }

      const nextVersion = existing.version + 1;
      const revId = `pdrev-${randomUUID().slice(0, 8)}`;

      const docRes = await pg.query(
        `UPDATE library_documents
         SET content_type = $1, blob_key = $2, size_bytes = $3, version = $4, etag = $5,
             author_kind = $6, author_run_id = $7, updated_at = $8::timestamptz
         WHERE id = $9 AND factory_id = $10
         RETURNING *`,
        [
          input.contentType,
          input.blobKey,
          input.sizeBytes,
          nextVersion,
          input.etag,
          input.authorKind,
          input.authorRunId ?? null,
          nowIso,
          existing.id,
          input.factoryId,
        ],
      );

      const revRes = await pg.query(
        `INSERT INTO library_document_revisions
         (id, document_id, version, blob_key, size_bytes, author_kind, author_run_id, summary, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz)
         RETURNING *`,
        [
          revId,
          existing.id,
          nextVersion,
          input.blobKey,
          input.sizeBytes,
          input.authorKind,
          input.authorRunId ?? null,
          input.summary ?? null,
          nowIso,
        ],
      );

      const document = docRes.rows[0]
        ? mapLibraryDocumentRow(docRes.rows[0])
        : {
            ...existing,
            contentType: input.contentType,
            blobKey: input.blobKey,
            sizeBytes: input.sizeBytes,
            version: nextVersion,
            etag: input.etag,
            authorKind: input.authorKind,
            ...(input.authorRunId ? { authorRunId: input.authorRunId } : {}),
            updatedAt: nowIso,
          };
      const revision = revRes.rows[0]
        ? mapLibraryDocumentRevisionRow(revRes.rows[0])
        : {
            id: revId,
            documentId: existing.id,
            version: nextVersion,
            blobKey: input.blobKey,
            sizeBytes: input.sizeBytes,
            authorKind: input.authorKind,
            ...(input.authorRunId ? { authorRunId: input.authorRunId } : {}),
            ...(input.summary !== undefined ? { summary: input.summary } : {}),
            createdAt: nowIso,
          };
      return { document, revision, created: false };
    });
  }

  async getLibraryDocument(
    factoryId: string,
    documentId: string,
  ): Promise<LibraryDocumentRecord | null> {
    const res = await this.pg.query(
      `SELECT * FROM library_documents WHERE factory_id = $1 AND id = $2 LIMIT 1`,
      [factoryId, documentId],
    );
    return res.rows[0] ? mapLibraryDocumentRow(res.rows[0]) : null;
  }

  async getLibraryDocumentByPath(
    factoryId: string,
    path: string,
  ): Promise<LibraryDocumentRecord | null> {
    const res = await this.pg.query(
      `SELECT * FROM library_documents WHERE factory_id = $1 AND path = $2 LIMIT 1`,
      [factoryId, path],
    );
    return res.rows[0] ? mapLibraryDocumentRow(res.rows[0]) : null;
  }

  async listLibraryDocuments(
    factoryId: string,
    filter: LibraryDocumentListFilter = {},
  ): Promise<LibraryDocumentRecord[]> {
    const limit = clampLimit(filter.limit, 100, 201);
    if (filter.prefix && filter.prefix.length > 0) {
      const pattern = `${escapeLikePattern(filter.prefix)}%`;
      const params: unknown[] = [factoryId, pattern];
      let cursorCond = "";
      if (filter.cursor) {
        const path = filter.cursor.path ?? "";
        const p1 = `$${params.push(path)}`;
        const p2 = `$${params.push(path)}`;
        const p3 = `$${params.push(filter.cursor.id)}`;
        cursorCond = ` AND (path > ${p1} OR (path = ${p2} AND id > ${p3}))`;
      }
      const limitPh = `$${params.push(limit)}`;
      const res = await this.pg.query(
        `SELECT * FROM library_documents
         WHERE factory_id = $1 AND path LIKE $2 ESCAPE '\\'${cursorCond}
         ORDER BY path ASC, id ASC
         LIMIT ${limitPh}`,
        params,
      );
      return res.rows.map(mapLibraryDocumentRow);
    }

    const params: unknown[] = [factoryId];
    let cursorCond = "";
    if (filter.cursor) {
      const path = filter.cursor.path ?? "";
      const p1 = `$${params.push(path)}`;
      const p2 = `$${params.push(path)}`;
      const p3 = `$${params.push(filter.cursor.id)}`;
      cursorCond = ` AND (path > ${p1} OR (path = ${p2} AND id > ${p3}))`;
    }
    const limitPh = `$${params.push(limit)}`;
    const res = await this.pg.query(
      `SELECT * FROM library_documents
       WHERE factory_id = $1${cursorCond}
       ORDER BY path ASC, id ASC
       LIMIT ${limitPh}`,
      params,
    );
    return res.rows.map(mapLibraryDocumentRow);
  }

  async getLibraryDocumentUsage(
    factoryId: string,
  ): Promise<{ fileCount: number; totalBytes: number }> {
    const res = await this.pg.query(
      `SELECT COUNT(*)::int AS file_count, COALESCE(SUM(size_bytes), 0)::bigint AS total_bytes
       FROM library_documents
       WHERE factory_id = $1`,
      [factoryId],
    );
    const row = res.rows[0] as { file_count?: number | string; total_bytes?: number | string } | undefined;
    return {
      fileCount: Number(row?.file_count ?? 0),
      totalBytes: Number(row?.total_bytes ?? 0),
    };
  }

  async deleteLibraryDocument(
    factoryId: string,
    target: { id?: string; path?: string },
    options: { expectedVersion?: number; expectedEtag?: string } = {},
  ): Promise<LibraryDocumentRecord | null> {
    if (!target.id && !target.path) return null;
    return this.pg.transaction(async (pg) => {
      const res = target.id
        ? await pg.query(
            `SELECT * FROM library_documents WHERE factory_id = $1 AND id = $2 LIMIT 1 FOR UPDATE`,
            [factoryId, target.id],
          )
        : await pg.query(
            `SELECT * FROM library_documents WHERE factory_id = $1 AND path = $2 LIMIT 1 FOR UPDATE`,
            [factoryId, target.path!],
          );
      if (!res.rows[0]) return null;

      const doc = mapLibraryDocumentRow(res.rows[0]);
      if (options.expectedVersion !== undefined && doc.version !== options.expectedVersion) {
        throw new VersionConflictError({
          code: "LIBRARY_DOCUMENT_VERSION_CONFLICT",
          entityId: doc.id,
          expectedVersion: options.expectedVersion,
          currentVersion: doc.version,
          currentEtag: doc.etag,
          message: `Document '${doc.path}' version conflict: expected ${options.expectedVersion}, current is ${doc.version}.`,
        });
      }
      if (options.expectedEtag !== undefined && doc.etag !== options.expectedEtag) {
        throw new VersionConflictError({
          code: "LIBRARY_DOCUMENT_VERSION_CONFLICT",
          entityId: doc.id,
          expectedEtag: options.expectedEtag,
          currentVersion: doc.version,
          currentEtag: doc.etag,
          message: `Document '${doc.path}' ETag conflict: expected '${options.expectedEtag}', current is '${doc.etag}'.`,
        });
      }

      await pg.query(`DELETE FROM library_documents WHERE id = $1 AND factory_id = $2`, [
        doc.id,
        factoryId,
      ]);
      return doc;
    });
  }

  async listLibraryDocumentRevisions(
    factoryId: string,
    documentId: string,
    options: { limit?: number } = {},
  ): Promise<LibraryDocumentRevisionRecord[]> {
    const limit = clampLimit(options.limit, 50, 200);
    const res = await this.pg.query(
      `SELECT r.*
       FROM library_document_revisions r
       JOIN library_documents d ON d.id = r.document_id
       WHERE d.factory_id = $1 AND r.document_id = $2
       ORDER BY r.version DESC
       LIMIT $3`,
      [factoryId, documentId, limit],
    );
    return res.rows.map(mapLibraryDocumentRevisionRow);
  }

  async getLibraryDocumentRevision(
    factoryId: string,
    documentId: string,
    version: number,
  ): Promise<LibraryDocumentRevisionRecord | null> {
    const res = await this.pg.query(
      `SELECT r.*
       FROM library_document_revisions r
       JOIN library_documents d ON d.id = r.document_id
       WHERE d.factory_id = $1 AND r.document_id = $2 AND r.version = $3
       LIMIT 1`,
      [factoryId, documentId, version],
    );
    return res.rows[0] ? mapLibraryDocumentRevisionRow(res.rows[0]) : null;
  }

  async rollbackLibraryDocument(
    input: LibraryDocumentRollbackInput,
  ): Promise<{
    document: LibraryDocumentRecord;
    revision: LibraryDocumentRevisionRecord;
  } | null> {
    const nowIso = input.nowIso ?? new Date().toISOString();
    return this.pg.transaction(async (pg) => {
      const currentRes = await pg.query(
        `SELECT * FROM library_documents WHERE factory_id = $1 AND id = $2 LIMIT 1 FOR UPDATE`,
        [input.factoryId, input.documentId],
      );
      if (!currentRes.rows[0]) return null;

      const current = mapLibraryDocumentRow(currentRes.rows[0]);
      if (input.expectedVersion !== undefined && current.version !== input.expectedVersion) {
        throw new VersionConflictError({
          code: "LIBRARY_DOCUMENT_VERSION_CONFLICT",
          entityId: current.id,
          expectedVersion: input.expectedVersion,
          currentVersion: current.version,
          currentEtag: current.etag,
          message: `Document '${current.path}' version conflict: expected ${input.expectedVersion}, current is ${current.version}.`,
        });
      }
      if (input.expectedEtag !== undefined && current.etag !== input.expectedEtag) {
        throw new VersionConflictError({
          code: "LIBRARY_DOCUMENT_VERSION_CONFLICT",
          entityId: current.id,
          expectedEtag: input.expectedEtag,
          currentVersion: current.version,
          currentEtag: current.etag,
          message: `Document '${current.path}' ETag conflict: expected '${input.expectedEtag}', current is '${current.etag}'.`,
        });
      }

      const targetRes = await pg.query(
        `SELECT * FROM library_document_revisions WHERE document_id = $1 AND version = $2 LIMIT 1`,
        [current.id, input.targetVersion],
      );
      if (!targetRes.rows[0]) return null;

      const targetRev = mapLibraryDocumentRevisionRow(targetRes.rows[0]);
      const nextVersion = current.version + 1;
      const restoredEtag = input.etag ?? targetRev.blobKey.split("/").pop() ?? targetRev.blobKey;
      const revId = `pdrev-${randomUUID().slice(0, 8)}`;
      const summary = input.summary ?? `Rolled back to version ${input.targetVersion}`;

      const docRes = await pg.query(
        `UPDATE library_documents
         SET blob_key = $1, size_bytes = $2, version = $3, etag = $4,
             author_kind = $5, author_run_id = $6, updated_at = $7::timestamptz
         WHERE id = $8 AND factory_id = $9
         RETURNING *`,
        [
          targetRev.blobKey,
          targetRev.sizeBytes,
          nextVersion,
          restoredEtag,
          input.authorKind,
          input.authorRunId ?? null,
          nowIso,
          current.id,
          input.factoryId,
        ],
      );

      const revRes = await pg.query(
        `INSERT INTO library_document_revisions
         (id, document_id, version, blob_key, size_bytes, author_kind, author_run_id, summary, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz)
         RETURNING *`,
        [
          revId,
          current.id,
          nextVersion,
          targetRev.blobKey,
          targetRev.sizeBytes,
          input.authorKind,
          input.authorRunId ?? null,
          summary,
          nowIso,
        ],
      );

      const document = docRes.rows[0]
        ? mapLibraryDocumentRow(docRes.rows[0])
        : {
            ...current,
            blobKey: targetRev.blobKey,
            sizeBytes: targetRev.sizeBytes,
            version: nextVersion,
            etag: restoredEtag,
            authorKind: input.authorKind,
            ...(input.authorRunId ? { authorRunId: input.authorRunId } : {}),
            updatedAt: nowIso,
          };
      const revision = revRes.rows[0]
        ? mapLibraryDocumentRevisionRow(revRes.rows[0])
        : {
            id: revId,
            documentId: current.id,
            version: nextVersion,
            blobKey: targetRev.blobKey,
            sizeBytes: targetRev.sizeBytes,
            authorKind: input.authorKind,
            ...(input.authorRunId ? { authorRunId: input.authorRunId } : {}),
            summary,
            createdAt: nowIso,
          };
      return { document, revision };
    });
  }

  async close(): Promise<void> {
    await this.pg.close?.();
  }
}
