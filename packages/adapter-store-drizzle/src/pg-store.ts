import { randomUUID } from "node:crypto";
import { drizzle as drizzlePgProxy } from "drizzle-orm/pg-proxy";
import * as pgAuthSchema from "./schema-pg.ts";
import type {
  BenchmarkRunRecord,
  BenchmarkRunStatus,
  AuthInvitationInput,
  AuthInvitationRecord,
  AuthStore,
  AuthUserRecord,
  FactoryConfigRecord,
  FactoryResolution,
  OrganizationFactorySettingsRecord,
  OrganizationMemberRecord,
  OrganizationRecord,
  OrganizationRole,
  OrganizationSettingsRecord,
  TeamFactoryOverrideRecord,
  TeamMemberRecord,
  TeamRecord,
  TeamRole,
  TenancyStore,
  WorkspaceMemberRecord,
  WorkspaceRole,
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
  PersonalApiKeyInput,
  PersonalApiKeyRecord,
  ProjectDocumentAuthorKind,
  ProjectDocumentListFilter,
  ProjectDocumentRecord,
  ProjectDocumentRevisionRecord,
  ProjectDocumentRollbackInput,
  ProjectDocumentUpsertInput,
  ProjectTaskCreateInput,
  ProjectTaskListFilter,
  ProjectTaskPriority,
  ProjectTaskPrRef,
  ProjectTaskRecord,
  ProjectTaskStatus,
  ProjectTaskUpdatePatch,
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
  TaskSessionRecord,
  TaskStatus,
  TaskStep,
  UsageMetrics,
  UserQuestionAnswer,
  UserQuestionRecord,
  WebhookDeliveryRecord,
  WorkspaceFactoryChoice,
  WorkspaceKind,
  WorkspaceListFilter,
  WorkspaceMessageRecord,
  WorkspaceMessageRole,
  WorkspaceRecord,
  WorkspaceStatus,
  WorkspaceUpdatePatch,
  WorkspaceUserContextPatch,
  WorkspaceUserContextRecord,
} from "@deepagentsdk/factory-protocol";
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

function mapTaskRow(row: Record<string, unknown>): TaskRecord {
  return {
    id: String(row.id),
    snapshotId: String(row.snapshot_id),
    ...(row.workspace_id ? { workspaceId: String(row.workspace_id) } : {}),
    ...(row.owner_user_id ? { ownerUserId: String(row.owner_user_id) } : {}),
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
    ...(row.factory_resolution != null
      ? { factoryResolution: parseJson<FactoryResolution>(row.factory_resolution) }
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
    ...(row.workspace_id ? { workspaceId: String(row.workspace_id) } : {}),
    ...(row.owner_user_id ? { ownerUserId: String(row.owner_user_id) } : {}),
    ...(row.parent_run_id ? { parentRunId: String(row.parent_run_id) } : {}),
    ...(row.session_id ? { sessionId: String(row.session_id) } : {}),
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

function mapTaskSessionRow(row: Record<string, unknown>): TaskSessionRecord {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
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
    ...(row.task_id != null ? { taskId: String(row.task_id) } : {}),
    ...(row.workspace_id != null ? { workspaceId: String(row.workspace_id) } : {}),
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

function mapWorkspaceRow(row: Record<string, unknown>): WorkspaceRecord {
  return {
    id: String(row.id),
    name: String(row.name),
    ...(row.organization_id != null ? { organizationId: String(row.organization_id) } : {}),
    ...(row.team_id != null ? { teamId: String(row.team_id) } : {}),
    ...(row.owner_user_id != null ? { ownerUserId: String(row.owner_user_id) } : {}),
    kind: row.kind === "personal" ? "personal" : "shared",
    ...(row.goal != null ? { goal: String(row.goal) } : {}),
    ...(row.instructions != null ? { instructions: String(row.instructions) } : {}),
    factoryChoice: String(row.factory_choice ?? "auto") as WorkspaceFactoryChoice,
    ...(row.factory_name != null ? { factoryName: String(row.factory_name) } : {}),
    ...(row.factory_source_json != null
      ? { factorySource: parseJson<FactorySource>(row.factory_source_json) }
      : {}),
    repos: row.repos_json != null ? parseJson<RunRepoSpec[]>(row.repos_json) : [],
    status: String(row.status ?? "active") as WorkspaceStatus,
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

function mapWorkspaceMessageRow(row: Record<string, unknown>): WorkspaceMessageRecord {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    seq: Number(row.seq),
    role: String(row.role) as WorkspaceMessageRole,
    content: String(row.content),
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
    workspaceId: String(row.workspace_id),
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

function mapWorkspaceUserContextRow(row: Record<string, unknown>): WorkspaceUserContextRecord {
  return {
    workspaceId: String(row.workspace_id),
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

function mapProjectTaskRow(row: Record<string, unknown>): ProjectTaskRecord {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    taskKey: String(row.task_key),
    ...(row.parent_task_id != null ? { parentTaskId: String(row.parent_task_id) } : {}),
    title: String(row.title),
    ...(row.description != null ? { description: String(row.description) } : {}),
    status: String(row.status ?? "queued") as ProjectTaskStatus,
    priority: String(row.priority ?? "medium") as ProjectTaskPriority,
    tags: row.tags_json != null ? parseJson<string[]>(row.tags_json) : [],
    ...(row.notes != null ? { notes: String(row.notes) } : {}),
    linkedRunIds: row.linked_run_ids_json != null ? parseJson<string[]>(row.linked_run_ids_json) : [],
    linkedTaskIds:
      row.linked_task_ids_json != null ? parseJson<string[]>(row.linked_task_ids_json) : [],
    prRefs: row.pr_refs_json != null ? parseJson<ProjectTaskPrRef[]>(row.pr_refs_json) : [],
    version: Number(row.version ?? 0),
    createdAt: asIso(row.created_at),
    updatedAt: asIso(row.updated_at),
  };
}

function mapProjectDocumentRow(row: Record<string, unknown>): ProjectDocumentRecord {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    path: String(row.path),
    contentType: String(row.content_type),
    blobKey: String(row.blob_key),
    sizeBytes: Number(row.size_bytes),
    version: Number(row.version ?? 1),
    etag: String(row.etag),
    authorKind: String(row.author_kind) as ProjectDocumentAuthorKind,
    ...(row.author_run_id != null ? { authorRunId: String(row.author_run_id) } : {}),
    createdAt: asIso(row.created_at),
    updatedAt: asIso(row.updated_at),
  };
}

function mapProjectDocumentRevisionRow(
  row: Record<string, unknown>,
): ProjectDocumentRevisionRecord {
  return {
    id: String(row.id),
    documentId: String(row.document_id),
    version: Number(row.version),
    blobKey: String(row.blob_key),
    sizeBytes: Number(row.size_bytes),
    authorKind: String(row.author_kind) as ProjectDocumentAuthorKind,
    ...(row.author_run_id != null ? { authorRunId: String(row.author_run_id) } : {}),
    ...(row.summary != null ? { summary: String(row.summary) } : {}),
    createdAt: asIso(row.created_at),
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
    role: String(row.role ?? "member"),
    scope: (row.scope === "organization" || row.scope === "team" || row.scope === "workspace"
      ? row.scope
      : "instance") as AuthInvitationRecord["scope"],
    ...(row.organization_id != null ? { organizationId: String(row.organization_id) } : {}),
    ...(row.team_id != null ? { teamId: String(row.team_id) } : {}),
    ...(row.workspace_id != null ? { workspaceId: String(row.workspace_id) } : {}),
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
      const scope = input.scope ?? "instance";
      const res = await pg.query(
        `INSERT INTO auth_invitations
         (id, email, role, scope, organization_id, team_id, workspace_id, token_hash, invited_by, expires_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
        [
          id,
          input.email.toLowerCase(),
          input.role,
          scope,
          input.organizationId ?? null,
          input.teamId ?? null,
          input.workspaceId ?? null,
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

function createPgTenancyStore(pg: PgQueryExecutor): TenancyStore {
  const mapOrg = (row: Record<string, unknown>): OrganizationRecord => ({
    id: String(row.id),
    name: String(row.name),
    slug: String(row.slug),
    ...(row.logo != null ? { logo: String(row.logo) } : {}),
    ...(row.metadata != null ? { metadata: String(row.metadata) } : {}),
    createdAt: asIso(row.created_at),
    updatedAt: asIso(row.updated_at),
  });
  const mapOrgMember = (row: Record<string, unknown>): OrganizationMemberRecord => ({
    id: String(row.id),
    organizationId: String(row.organization_id),
    userId: String(row.user_id),
    role: (row.role === "owner" || row.role === "admin" ? row.role : "member") as OrganizationRole,
    createdAt: asIso(row.created_at),
  });
  const mapTeam = (row: Record<string, unknown>): TeamRecord => ({
    id: String(row.id),
    name: String(row.name),
    organizationId: String(row.organization_id),
    memberCount: Number(row.member_count ?? 0),
    createdAt: asIso(row.created_at),
    updatedAt: asIso(row.updated_at ?? row.created_at),
  });
  const mapTeamMember = (row: Record<string, unknown>): TeamMemberRecord => ({
    id: String(row.id),
    teamId: String(row.team_id),
    userId: String(row.user_id),
    role: row.role === "admin" ? "admin" : "member",
    createdAt: asIso(row.created_at ?? new Date().toISOString()),
    ...(row.organization_id != null ? { organizationId: String(row.organization_id) } : {}),
  });
  const mapWorkspaceMember = (row: Record<string, unknown>): WorkspaceMemberRecord => ({
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    userId: String(row.user_id),
    role: (row.role === "owner" || row.role === "editor" ? row.role : "viewer") as WorkspaceRole,
    createdAt: asIso(row.created_at),
    updatedAt: asIso(row.updated_at),
  });

  return {
    async listOrganizations() {
      const res = await pg.query(`SELECT * FROM organizations ORDER BY created_at ASC, id ASC`);
      return res.rows.map(mapOrg);
    },
    async getOrganization(id) {
      const res = await pg.query(`SELECT * FROM organizations WHERE id = $1 LIMIT 1`, [id]);
      return res.rows[0] ? mapOrg(res.rows[0]) : null;
    },
    async getOrganizationBySlug(slug) {
      const res = await pg.query(`SELECT * FROM organizations WHERE slug = $1 LIMIT 1`, [slug]);
      return res.rows[0] ? mapOrg(res.rows[0]) : null;
    },
    async createOrganization(input) {
      const id = input.id ?? `org_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
      const res = await pg.query(
        `INSERT INTO organizations (id, name, slug, logo, metadata, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7::timestamptz) RETURNING *`,
        [
          id, input.name, input.slug, input.logo ?? null, input.metadata ?? null,
          input.createdAt ?? new Date().toISOString(),
          input.updatedAt ?? input.createdAt ?? new Date().toISOString(),
        ],
      );
      return mapOrg(res.rows[0]!);
    },
    async updateOrganization(id, patch) {
      const sets: string[] = [];
      const params: unknown[] = [];
      let idx = 1;
      if (patch.name !== undefined) { sets.push(`name = $${idx++}`); params.push(patch.name); }
      if (patch.slug !== undefined) { sets.push(`slug = $${idx++}`); params.push(patch.slug); }
      if (patch.logo !== undefined) { sets.push(`logo = $${idx++}`); params.push(patch.logo); }
      if (patch.metadata !== undefined) { sets.push(`metadata = $${idx++}`); params.push(patch.metadata); }
      sets.push(`updated_at = $${idx++}::timestamptz`);
      params.push(patch.updatedAt ?? new Date().toISOString());
      params.push(id);
      const res = await pg.query(`UPDATE organizations SET ${sets.join(", ")} WHERE id = $${idx} RETURNING *`, params);
      return res.rows[0] ? mapOrg(res.rows[0]) : null;
    },
    async deleteOrganization(id) {
      const res = await pg.query(`DELETE FROM organizations WHERE id = $1`, [id]);
      return (res.rowCount ?? res.rows.length) > 0;
    },
    async listOrganizationMembers(organizationId) {
      const res = await pg.query(
        `SELECT * FROM organization_members WHERE organization_id = $1 ORDER BY created_at ASC, id ASC`,
        [organizationId],
      );
      return res.rows.map(mapOrgMember);
    },
    async getOrganizationMember(organizationId, userId) {
      const res = await pg.query(
        `SELECT * FROM organization_members WHERE organization_id = $1 AND user_id = $2 LIMIT 1`,
        [organizationId, userId],
      );
      return res.rows[0] ? mapOrgMember(res.rows[0]) : null;
    },
    async addOrganizationMember(organizationId, userId, role) {
      const id = `om_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
      const res = await pg.query(
        `INSERT INTO organization_members (id, organization_id, user_id, role)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (organization_id, user_id) DO UPDATE SET role = EXCLUDED.role
         RETURNING *`,
        [id, organizationId, userId, role],
      );
      return mapOrgMember(res.rows[0]!);
    },
    async updateOrganizationMember(organizationId, userId, role) {
      const res = await pg.query(
        `UPDATE organization_members SET role = $1 WHERE organization_id = $2 AND user_id = $3 RETURNING *`,
        [role, organizationId, userId],
      );
      return res.rows[0] ? mapOrgMember(res.rows[0]) : null;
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
        `SELECT * FROM organization_members WHERE user_id = $1 ORDER BY created_at ASC, id ASC`,
        [userId],
      );
      return res.rows.map(mapOrgMember);
    },
    async getOrganizationSettings(organizationId) {
      await pg.query(
        `INSERT INTO organization_settings (organization_id) VALUES ($1) ON CONFLICT (organization_id) DO NOTHING`,
        [organizationId],
      );
      const res = await pg.query(`SELECT * FROM organization_settings WHERE organization_id = $1`, [organizationId]);
      const row = res.rows[0]!;
      return {
        organizationId,
        settings: parseJson<Record<string, unknown>>(row.settings_json ?? {}),
        createdAt: asIso(row.created_at),
        updatedAt: asIso(row.updated_at),
      };
    },
    async saveOrganizationSettings(organizationId, settings) {
      const res = await pg.query(
        `INSERT INTO organization_settings (organization_id, settings_json)
         VALUES ($1, $2::jsonb)
         ON CONFLICT (organization_id) DO UPDATE SET settings_json = EXCLUDED.settings_json, updated_at = NOW()
         RETURNING *`,
        [organizationId, JSON.stringify(settings)],
      );
      const row = res.rows[0]!;
      return {
        organizationId,
        settings: parseJson<Record<string, unknown>>(row.settings_json ?? {}),
        createdAt: asIso(row.created_at),
        updatedAt: asIso(row.updated_at),
      };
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
          allowTeamFactoryOverride: false,
          defaultFactory: null,
          createdAt: now,
          updatedAt: now,
        };
      }
      return {
        organizationId,
        allowTeamFactoryOverride: Boolean(row.allow_team_factory_override),
        defaultFactory:
          row.default_factory_json != null
            ? parseJson<FactoryConfigRecord>(row.default_factory_json)
            : null,
        createdAt: asIso(row.created_at),
        updatedAt: asIso(row.updated_at),
      };
    },
    async saveOrganizationFactorySettings(organizationId, patch) {
      const current = await this.getOrganizationFactorySettings(organizationId);
      const allowTeamFactoryOverride =
        patch.allowTeamFactoryOverride ?? current.allowTeamFactoryOverride;
      const defaultFactory =
        patch.defaultFactory === undefined ? current.defaultFactory : patch.defaultFactory;
      const updatedAt = patch.updatedAt ?? new Date().toISOString();
      const res = await pg.query(
        `INSERT INTO organization_factory_settings
           (organization_id, allow_team_factory_override, default_factory_json, created_at, updated_at)
         VALUES ($1, $2, $3::jsonb, $4::timestamptz, $5::timestamptz)
         ON CONFLICT (organization_id) DO UPDATE SET
           allow_team_factory_override = EXCLUDED.allow_team_factory_override,
           default_factory_json = EXCLUDED.default_factory_json,
           updated_at = EXCLUDED.updated_at
         RETURNING *`,
        [
          organizationId,
          allowTeamFactoryOverride,
          defaultFactory ? JSON.stringify(defaultFactory) : null,
          current.createdAt,
          updatedAt,
        ],
      );
      const row = res.rows[0]!;
      return {
        organizationId,
        allowTeamFactoryOverride: Boolean(row.allow_team_factory_override),
        defaultFactory:
          row.default_factory_json != null
            ? parseJson<FactoryConfigRecord>(row.default_factory_json)
            : null,
        createdAt: asIso(row.created_at),
        updatedAt: asIso(row.updated_at),
      };
    },
    async getTeamFactoryOverride(teamId) {
      const res = await pg.query(
        `SELECT * FROM team_factory_overrides WHERE team_id = $1`,
        [teamId],
      );
      const row = res.rows[0];
      if (!row) return null;
      return {
        teamId,
        organizationId: String(row.organization_id),
        factory:
          row.factory_json != null
            ? parseJson<FactoryConfigRecord>(row.factory_json)
            : null,
        createdAt: asIso(row.created_at),
        updatedAt: asIso(row.updated_at),
      };
    },
    async saveTeamFactoryOverride(teamId, organizationId, patch) {
      const existingRes = await pg.query(
        `SELECT * FROM team_factory_overrides WHERE team_id = $1`,
        [teamId],
      );
      const existing = existingRes.rows[0];
      const currentFactory =
        existing?.factory_json != null
          ? parseJson<FactoryConfigRecord>(existing.factory_json)
          : null;
      const factory =
        patch.factory === undefined ? currentFactory : patch.factory;
      const updatedAt = patch.updatedAt ?? new Date().toISOString();
      const res = await pg.query(
        `INSERT INTO team_factory_overrides
           (team_id, organization_id, factory_json, created_at, updated_at)
         VALUES ($1, $2, $3::jsonb, COALESCE($4::timestamptz, NOW()), $5::timestamptz)
         ON CONFLICT (team_id) DO UPDATE SET
           organization_id = EXCLUDED.organization_id,
           factory_json = EXCLUDED.factory_json,
           updated_at = EXCLUDED.updated_at
         RETURNING *`,
        [
          teamId,
          organizationId,
          factory ? JSON.stringify(factory) : null,
          existing?.created_at ?? null,
          updatedAt,
        ],
      );
      const row = res.rows[0]!;
      return {
        teamId,
        organizationId: String(row.organization_id),
        factory:
          row.factory_json != null
            ? parseJson<FactoryConfigRecord>(row.factory_json)
            : null,
        createdAt: asIso(row.created_at),
        updatedAt: asIso(row.updated_at),
      };
    },
    async listTeams(organizationId) {
      const res = organizationId
        ? await pg.query(`SELECT * FROM teams WHERE organization_id = $1 ORDER BY created_at ASC, id ASC`, [organizationId])
        : await pg.query(`SELECT * FROM teams ORDER BY created_at ASC, id ASC`);
      return res.rows.map(mapTeam);
    },
    async getTeam(id) {
      const res = await pg.query(`SELECT * FROM teams WHERE id = $1 LIMIT 1`, [id]);
      return res.rows[0] ? mapTeam(res.rows[0]) : null;
    },
    async createTeam(input) {
      const id = input.id ?? `team_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
      const res = await pg.query(
        `INSERT INTO teams (id, name, organization_id, member_count, created_at, updated_at)
         VALUES ($1, $2, $3, 0, $4::timestamptz, $5::timestamptz) RETURNING *`,
        [id, input.name, input.organizationId, input.createdAt ?? new Date().toISOString(), input.updatedAt ?? input.createdAt ?? new Date().toISOString()],
      );
      return mapTeam(res.rows[0]!);
    },
    async updateTeam(id, patch) {
      const sets: string[] = [];
      const params: unknown[] = [];
      let idx = 1;
      if (patch.name !== undefined) { sets.push(`name = $${idx++}`); params.push(patch.name); }
      sets.push(`updated_at = $${idx++}::timestamptz`);
      params.push(patch.updatedAt ?? new Date().toISOString());
      params.push(id);
      const res = await pg.query(`UPDATE teams SET ${sets.join(", ")} WHERE id = $${idx} RETURNING *`, params);
      return res.rows[0] ? mapTeam(res.rows[0]) : null;
    },
    async deleteTeam(id) {
      const res = await pg.query(`DELETE FROM teams WHERE id = $1`, [id]);
      return (res.rowCount ?? res.rows.length) > 0;
    },
    async listTeamMembers(teamId) {
      const res = await pg.query(
        `SELECT tm.*, t.organization_id FROM team_members tm JOIN teams t ON t.id = tm.team_id
         WHERE tm.team_id = $1 ORDER BY tm.created_at ASC, tm.id ASC`,
        [teamId],
      );
      return res.rows.map(mapTeamMember);
    },
    async getTeamMember(teamId, userId) {
      const res = await pg.query(
        `SELECT tm.*, t.organization_id FROM team_members tm JOIN teams t ON t.id = tm.team_id
         WHERE tm.team_id = $1 AND tm.user_id = $2 LIMIT 1`,
        [teamId, userId],
      );
      return res.rows[0] ? mapTeamMember(res.rows[0]) : null;
    },
    async addTeamMember(teamId, userId, role) {
      const id = `tmm_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
      const res = await pg.query(
        `INSERT INTO team_members (id, team_id, user_id, role)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (team_id, user_id) DO UPDATE SET role = EXCLUDED.role
         RETURNING *`,
        [id, teamId, userId, role],
      );
      await pg.query(`UPDATE teams SET member_count = (SELECT COUNT(*) FROM team_members WHERE team_id = $1) WHERE id = $1`, [teamId]);
      const team = await pg.query(`SELECT organization_id FROM teams WHERE id = $1`, [teamId]);
      return mapTeamMember({ ...res.rows[0], organization_id: team.rows[0]?.organization_id });
    },
    async updateTeamMember(teamId, userId, role) {
      const res = await pg.query(
        `UPDATE team_members SET role = $1 WHERE team_id = $2 AND user_id = $3 RETURNING *`,
        [role, teamId, userId],
      );
      if (!res.rows[0]) return null;
      const team = await pg.query(`SELECT organization_id FROM teams WHERE id = $1`, [teamId]);
      return mapTeamMember({ ...res.rows[0], organization_id: team.rows[0]?.organization_id });
    },
    async removeTeamMember(teamId, userId) {
      const res = await pg.query(`DELETE FROM team_members WHERE team_id = $1 AND user_id = $2`, [teamId, userId]);
      const changed = (res.rowCount ?? res.rows.length) > 0;
      if (changed) {
        await pg.query(`UPDATE teams SET member_count = (SELECT COUNT(*) FROM team_members WHERE team_id = $1) WHERE id = $1`, [teamId]);
      }
      return changed;
    },
    async listTeamMembershipsForUser(userId) {
      const res = await pg.query(
        `SELECT tm.*, t.organization_id FROM team_members tm JOIN teams t ON t.id = tm.team_id
         WHERE tm.user_id = $1 ORDER BY tm.created_at ASC, tm.id ASC`,
        [userId],
      );
      return res.rows.map(mapTeamMember);
    },
    async listWorkspaceMembers(workspaceId) {
      const res = await pg.query(
        `SELECT * FROM workspace_members WHERE workspace_id = $1 ORDER BY created_at ASC, id ASC`,
        [workspaceId],
      );
      return res.rows.map(mapWorkspaceMember);
    },
    async getWorkspaceMember(workspaceId, userId) {
      const res = await pg.query(
        `SELECT * FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 LIMIT 1`,
        [workspaceId, userId],
      );
      return res.rows[0] ? mapWorkspaceMember(res.rows[0]) : null;
    },
    async addWorkspaceMember(workspaceId, userId, role) {
      const id = `wm_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
      const res = await pg.query(
        `INSERT INTO workspace_members (id, workspace_id, user_id, role)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = EXCLUDED.role, updated_at = NOW()
         RETURNING *`,
        [id, workspaceId, userId, role],
      );
      return mapWorkspaceMember(res.rows[0]!);
    },
    async updateWorkspaceMember(workspaceId, userId, role) {
      const res = await pg.query(
        `UPDATE workspace_members SET role = $1, updated_at = NOW() WHERE workspace_id = $2 AND user_id = $3 RETURNING *`,
        [role, workspaceId, userId],
      );
      return res.rows[0] ? mapWorkspaceMember(res.rows[0]) : null;
    },
    async removeWorkspaceMember(workspaceId, userId) {
      const res = await pg.query(
        `DELETE FROM workspace_members WHERE workspace_id = $1 AND user_id = $2`,
        [workspaceId, userId],
      );
      return (res.rowCount ?? res.rows.length) > 0;
    },
    async listWorkspaceMembershipsForUser(userId) {
      const res = await pg.query(
        `SELECT * FROM workspace_members WHERE user_id = $1 ORDER BY created_at ASC, id ASC`,
        [userId],
      );
      return res.rows.map(mapWorkspaceMember);
    },
    async setRunOwner(runId, ownerUserId) {
      await pg.query(`UPDATE runs SET owner_user_id = $1 WHERE id = $2`, [ownerUserId, runId]);
    },
    async setTaskOwner(taskId, ownerUserId) {
      await pg.query(`UPDATE tasks SET owner_user_id = $1 WHERE id = $2`, [ownerUserId, taskId]);
    },
    async assignUnownedRuns(workspaceId, ownerUserId) {
      const res = await pg.query(
        `UPDATE runs SET workspace_id = $1, owner_user_id = COALESCE(owner_user_id, $2) WHERE workspace_id IS NULL`,
        [workspaceId, ownerUserId],
      );
      return res.rowCount ?? res.rows.length;
    },
    async assignUnownedTasks(workspaceId, ownerUserId) {
      const res = await pg.query(
        `UPDATE tasks SET workspace_id = $1, owner_user_id = COALESCE(owner_user_id, $2) WHERE workspace_id IS NULL`,
        [workspaceId, ownerUserId],
      );
      return res.rowCount ?? res.rows.length;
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

  async createTask(task: Omit<TaskRecord, "version">): Promise<void> {
    await this.pg.query(
      `INSERT INTO tasks
       (id, snapshot_id, workspace_id, owner_user_id, trigger_source, trigger_payload, prompt, status, scope_stack, error_message, budget, created_at, updated_at, factory_source, factory_resolution)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9::jsonb, $10, $11::jsonb, $12::timestamptz, $13::timestamptz, $14::jsonb, $15::jsonb)`,
      [
        task.id,
        task.snapshotId,
        task.workspaceId ?? null,
        task.ownerUserId ?? null,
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
        task.factoryResolution ? JSON.stringify(task.factoryResolution) : null,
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

  async createSession(session: TaskSessionRecord): Promise<void> {
    await this.pg.query(
      `INSERT INTO task_sessions
       (id, task_id, worker_name, is_root, parent_session_id, scope_path, primary_run_id, harness_session_id, latest_snapshot_key, latest_run_id, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11::timestamptz, $12::timestamptz)`,
      [
        session.id,
        session.taskId,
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

  async getSession(id: string): Promise<TaskSessionRecord | null> {
    const res = await this.pg.query(`SELECT * FROM task_sessions WHERE id = $1 LIMIT 1`, [id]);
    return res.rows[0] ? mapTaskSessionRow(res.rows[0]) : null;
  }

  async updateSession(
    id: string,
    patch: Partial<
      Pick<TaskSessionRecord, "harnessSessionId" | "latestSnapshotKey" | "latestRunId" | "primaryRunId" | "updatedAt">
    >,
  ): Promise<TaskSessionRecord | null> {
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
    await this.pg.query(`UPDATE task_sessions SET ${sets.join(", ")} WHERE id = $${idx}`, params);
    return this.getSession(id);
  }

  async listSessionsForTask(taskId: string): Promise<TaskSessionRecord[]> {
    const res = await this.pg.query(
      `SELECT * FROM task_sessions WHERE task_id = $1 ORDER BY created_at ASC, id ASC`,
      [taskId],
    );
    return res.rows.map(mapTaskSessionRow);
  }

  async createRun(run: RunRecord): Promise<void> {
    const now = new Date().toISOString();
    await this.pg.query(
      `INSERT INTO runs
       (id, task_id, workspace_id, owner_user_id, parent_run_id, scope_path, stage_name, title, trigger_source, external_ref, factory_name, worker_name, harness_type, model, reasoning_level, runner_name, harness_session_id, sandbox_target, repo_spec, workspace_snapshot_key, git_outcome, status, inputs, outputs, usage, lease_owner, lease_expires_at, cancel_requested_at, error_code, error_message, created_at, started_at, finished_at, updated_at, factory_snapshot_id, reported_model, factory_source, session_id, factory_resolution)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19::jsonb, $20, $21::jsonb, $22, $23::jsonb, $24::jsonb, $25::jsonb, $26, $27::timestamptz, $28::timestamptz, $29, $30, $31::timestamptz, $32::timestamptz, $33::timestamptz, $34::timestamptz, $35, $36, $37::jsonb, $38, $39::jsonb)`,
      [
        run.id,
        run.taskId ?? null,
        run.workspaceId ?? null,
        run.ownerUserId ?? null,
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
      conds.push(`task_id IS NULL`);
    }
    if (filter.workspaceId) {
      conds.push(`workspace_id = $${idx++}`);
      params.push(filter.workspaceId);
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
    if (patch.workspaceId !== undefined) {
      sets.push(`workspace_id = $${idx++}`);
      params.push(patch.workspaceId);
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
    if (patch.factoryResolution !== undefined) {
      sets.push(`factory_resolution = $${idx++}::jsonb`);
      params.push(patch.factoryResolution ? JSON.stringify(patch.factoryResolution) : null);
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
       (id, task_id, run_id, stage_name, gate_name, prompt, expected_outputs, status, response_answer, response_note, answered_by, checkpoint_key, created_at, answered_at, kind)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::timestamptz, $14::timestamptz, $15)`,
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

  async createUserQuestion(question: UserQuestionRecord): Promise<void> {
    await this.pg.query(
      `INSERT INTO user_questions
       (id, run_id, task_id, workspace_id, user_id, questions_json, status, answers_json, answered_by, created_at, answered_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8::jsonb, $9, $10::timestamptz, $11::timestamptz)`,
      [
        question.id,
        question.runId ?? null,
        question.taskId ?? null,
        question.workspaceId ?? null,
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
    taskId?: string;
    workspaceId?: string;
    status?: UserQuestionRecord["status"];
  } = {}): Promise<UserQuestionRecord[]> {
    const conds: string[] = [];
    const params: unknown[] = [];
    let idx = 1;
    if (filter.runId !== undefined) {
      conds.push(`run_id = $${idx++}`);
      params.push(filter.runId);
    }
    if (filter.taskId !== undefined) {
      conds.push(`task_id = $${idx++}`);
      params.push(filter.taskId);
    }
    if (filter.workspaceId !== undefined) {
      conds.push(`workspace_id = $${idx++}`);
      params.push(filter.workspaceId);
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

  async createWorkspace(
    workspace: Omit<WorkspaceRecord, "version" | "wakeCountWindow" | "kind"> & { wakeCountWindow?: number; kind?: WorkspaceKind },
  ): Promise<WorkspaceRecord> {
    const res = await this.pg.query(
      `INSERT INTO workspaces
       (id, name, organization_id, team_id, owner_user_id, kind, goal, instructions, factory_choice, factory_name, factory_source_json, repos_json, status, version, lease_owner, lease_expires_at, last_wake_at, wake_count_window, wake_window_started_at, session_summary, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 0, $14, $15::timestamptz, $16::timestamptz, $17, $18::timestamptz, $19, $20::timestamptz, $21::timestamptz)
       RETURNING *`,
      [
        workspace.id,
        workspace.name,
        workspace.organizationId ?? null,
        workspace.teamId ?? null,
        workspace.ownerUserId ?? null,
        workspace.kind ?? "shared",
        workspace.goal ?? null,
        workspace.instructions ?? null,
        workspace.factoryChoice ?? "auto",
        workspace.factoryName ?? null,
        workspace.factorySource ? JSON.stringify(workspace.factorySource) : null,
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
    if (res.rows[0]) return mapWorkspaceRow(res.rows[0]);
    return {
      ...workspace,
      factoryChoice: workspace.factoryChoice ?? "auto",
      repos: workspace.repos ?? [],
      status: workspace.status ?? "active",
      kind: workspace.kind ?? "shared",
      version: 0,
      wakeCountWindow: workspace.wakeCountWindow ?? 0,
    };
  }

  async getWorkspace(id: string): Promise<WorkspaceRecord | null> {
    const res = await this.pg.query(`SELECT * FROM workspaces WHERE id = $1 LIMIT 1`, [id]);
    return res.rows[0] ? mapWorkspaceRow(res.rows[0]) : null;
  }

  async listWorkspaces(filter: WorkspaceListFilter = {}): Promise<WorkspaceRecord[]> {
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
    if (filter.kind) { conds.push(`kind = $${idx++}`); params.push(filter.kind); }
    if (filter.organizationId) { conds.push(`organization_id = $${idx++}`); params.push(filter.organizationId); }
    if (filter.teamId) { conds.push(`team_id = $${idx++}`); params.push(filter.teamId); }
    if (filter.ownerUserId) { conds.push(`owner_user_id = $${idx++}`); params.push(filter.ownerUserId); }

    const whereClause = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    params.push(clampLimit(filter.limit, 50, 200));
    const res = await this.pg.query(
      `SELECT * FROM workspaces ${whereClause} ORDER BY updated_at DESC, created_at DESC LIMIT $${idx}`,
      params,
    );
    return res.rows.map(mapWorkspaceRow);
  }

  async deleteWorkspace(id: string): Promise<boolean> {
    const res = await this.pg.query(`DELETE FROM workspaces WHERE id = $1`, [id]);
    return (res.rowCount ?? res.rows.length) > 0;
  }

  async updateWorkspace(
    id: string,
    patch: WorkspaceUpdatePatch,
    expectedVersion?: number,
  ): Promise<WorkspaceRecord | null> {
    const sets: string[] = ["version = version + 1"];
    const params: unknown[] = [];
    let idx = 1;

    if (patch.name !== undefined) {
      sets.push(`name = $${idx++}`);
      params.push(patch.name);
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
    if (patch.goal !== undefined) {
      sets.push(`goal = $${idx++}`);
      params.push(patch.goal);
    }
    if (patch.instructions !== undefined) {
      sets.push(`instructions = $${idx++}`);
      params.push(patch.instructions);
    }
    if (patch.factoryChoice !== undefined) {
      sets.push(`factory_choice = $${idx++}`);
      params.push(patch.factoryChoice);
    }
    if (patch.factoryName !== undefined) {
      sets.push(`factory_name = $${idx++}`);
      params.push(patch.factoryName);
    }
    if (patch.factorySource !== undefined) {
      sets.push(`factory_source_json = $${idx++}`);
      params.push(patch.factorySource ? JSON.stringify(patch.factorySource) : null);
    }
    if (patch.repos !== undefined) {
      sets.push(`repos_json = $${idx++}`);
      params.push(JSON.stringify(patch.repos));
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
      `UPDATE workspaces SET ${sets.join(", ")} ${where} RETURNING *`,
      params,
    );
    return res.rows[0] ? mapWorkspaceRow(res.rows[0]) : null;
  }

  async appendWorkspaceMessage(
    msg: Omit<WorkspaceMessageRecord, "id" | "seq"> & { id?: string },
  ): Promise<WorkspaceMessageRecord> {
    const id = msg.id ?? `wmsg-${randomUUID().slice(0, 8)}`;
    return this.pg.transaction(async (pg) => {
      await pg.query(`SELECT id FROM workspaces WHERE id = $1 FOR UPDATE`, [msg.workspaceId]);
      const res = await pg.query(
        `INSERT INTO workspace_messages
         (id, workspace_id, seq, role, content, user_id, tool_calls_json, trigger_event_ids_json, usage_json, created_at)
         VALUES (
           $1, $2,
           COALESCE((SELECT MAX(seq) FROM workspace_messages WHERE workspace_id = $2), 0) + 1,
           $3, $4, $5, $6, $7, $8, $9::timestamptz
         )
         RETURNING *`,
        [
          id,
          msg.workspaceId,
          msg.role,
          msg.content,
          msg.userId ?? null,
          msg.toolCalls ? JSON.stringify(msg.toolCalls) : null,
          msg.triggerEventIds ? JSON.stringify(msg.triggerEventIds) : null,
          msg.usage ? JSON.stringify(msg.usage) : null,
          msg.createdAt,
        ],
      );
      if (res.rows[0]) return mapWorkspaceMessageRow(res.rows[0]);
      return {
        id,
        workspaceId: msg.workspaceId,
        seq: 1,
        role: msg.role,
        content: msg.content,
        ...(msg.userId ? { userId: msg.userId } : {}),
        ...(msg.toolCalls ? { toolCalls: msg.toolCalls } : {}),
        ...(msg.triggerEventIds ? { triggerEventIds: msg.triggerEventIds } : {}),
        ...(msg.usage ? { usage: msg.usage } : {}),
        createdAt: msg.createdAt,
      };
    });
  }

  async listWorkspaceMessages(
    workspaceId: string,
    options: { limit?: number; afterSeq?: number; userId?: string } = {},
  ): Promise<WorkspaceMessageRecord[]> {
    const limit = clampLimit(options.limit, 100, 200);
    const conds = ["workspace_id = $1"];
    const params: unknown[] = [workspaceId];
    let idx = 2;
    if (options.userId !== undefined) {
      conds.push(`user_id = ${idx++}`);
      params.push(options.userId);
    }
    if (options.afterSeq !== undefined) {
      conds.push(`seq > ${idx++}`);
      params.push(options.afterSeq);
      params.push(limit);
      const res = await this.pg.query(
        `SELECT * FROM workspace_messages
         WHERE ${conds.join(" AND ")}
         ORDER BY seq ASC
         LIMIT ${idx}`,
        params,
      );
      return res.rows.map(mapWorkspaceMessageRow);
    }

    params.push(limit);
    const res = await this.pg.query(
      `SELECT * FROM workspace_messages
       WHERE ${conds.join(" AND ")}
       ORDER BY seq DESC
       LIMIT ${idx}`,
      params,
    );
    return res.rows.map(mapWorkspaceMessageRow).reverse();
  }

  async getWorkspaceUserContext(
    workspaceId: string,
    userId: string,
  ): Promise<WorkspaceUserContextRecord | null> {
    const res = await this.pg.query(
      `SELECT * FROM workspace_user_context WHERE workspace_id = $1 AND user_id = $2 LIMIT 1`,
      [workspaceId, userId],
    );
    return res.rows[0] ? mapWorkspaceUserContextRow(res.rows[0]) : null;
  }

  async saveWorkspaceUserContext(
    workspaceId: string,
    userId: string,
    patch: WorkspaceUserContextPatch,
  ): Promise<WorkspaceUserContextRecord> {
    const existing = await this.getWorkspaceUserContext(workspaceId, userId);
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
      `INSERT INTO workspace_user_context
       (workspace_id, user_id, preferences_json, session_summary, created_at, updated_at)
       VALUES ($1, $2, $3::jsonb, $4, $5::timestamptz, $6::timestamptz)
       ON CONFLICT (workspace_id, user_id) DO UPDATE SET
         preferences_json = EXCLUDED.preferences_json,
         session_summary = EXCLUDED.session_summary,
         updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [
        workspaceId,
        userId,
        JSON.stringify(preferences),
        sessionSummary,
        existing?.createdAt ?? nowIso,
        nowIso,
      ],
    );
    return res.rows[0]
      ? mapWorkspaceUserContextRow(res.rows[0])
      : {
          workspaceId,
          userId,
          preferences,
          ...(sessionSummary ? { sessionSummary } : {}),
          createdAt: existing?.createdAt ?? nowIso,
          updatedAt: nowIso,
        };
  }

  async assignWorkspacePrivateDataToUser(workspaceId: string, userId: string): Promise<void> {
    await this.pg.query(
      `UPDATE workspace_messages SET user_id = $1 WHERE workspace_id = $2 AND user_id IS NULL`,
      [userId, workspaceId],
    );
    await this.pg.query(
      `UPDATE coordinator_events SET user_id = $1 WHERE workspace_id = $2 AND user_id IS NULL`,
      [userId, workspaceId],
    );
    const wsRes = await this.pg.query(
      `SELECT session_summary FROM workspaces WHERE id = $1`,
      [workspaceId],
    );
    const summary = wsRes.rows[0]?.session_summary;
    if (typeof summary === "string" && summary.length > 0) {
      const existing = await this.getWorkspaceUserContext(workspaceId, userId);
      await this.saveWorkspaceUserContext(workspaceId, userId, {
        sessionSummary: existing?.sessionSummary ?? summary,
      });
      await this.pg.query(`UPDATE workspaces SET session_summary = NULL WHERE id = $1`, [workspaceId]);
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
       (id, workspace_id, kind, dedupe_key, user_id, payload_json, status, attempts, available_at, error_message, created_at, processed_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'pending', 0, $7::timestamptz, $8, $9::timestamptz, NULL)
       ON CONFLICT (workspace_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
       RETURNING *`,
      [
        id,
        event.workspaceId,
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
    workspaceId: string,
    options: { status?: CoordinatorEventStatus | CoordinatorEventStatus[]; limit?: number } = {},
  ): Promise<CoordinatorEventRecord[]> {
    const conds: string[] = ["workspace_id = $1"];
    const params: unknown[] = [workspaceId];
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
        `UPDATE workspaces
         SET lease_owner = $1, lease_expires_at = $2::timestamptz, updated_at = $3::timestamptz
         WHERE id = (
           SELECT w.id FROM workspaces w
           WHERE w.status = 'active'
             AND (w.lease_expires_at IS NULL OR w.lease_expires_at <= $3::timestamptz)
             AND EXISTS (
               SELECT 1 FROM coordinator_events e
               WHERE e.workspace_id = w.id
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
      const workspace = mapWorkspaceRow(wsRow);

      const evRes = await pg.query(
        `UPDATE coordinator_events
         SET status = 'processing', attempts = attempts + 1
         WHERE id IN (
           SELECT id FROM coordinator_events
           WHERE workspace_id = $1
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
          `UPDATE workspaces SET lease_owner = NULL, lease_expires_at = NULL WHERE id = $1 AND lease_owner = $2`,
          [workspace.id, leaseOwner],
        );
        return null;
      }

      const events = evRes.rows.map(mapCoordinatorEventRow).sort((a, b) => {
        if (a.availableAt !== b.availableAt) return a.availableAt.localeCompare(b.availableAt);
        if (a.createdAt !== b.createdAt) return a.createdAt.localeCompare(b.createdAt);
        return a.id.localeCompare(b.id);
      });

      return { workspace, events };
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

  async renewWorkspaceLease(
    workspaceId: string,
    leaseOwner: string,
    leaseTtlMs: number,
  ): Promise<boolean> {
    const now = Date.now();
    const res = await this.pg.query(
      `UPDATE workspaces
       SET lease_expires_at = $1::timestamptz, updated_at = $2::timestamptz
       WHERE id = $3 AND status = 'active' AND lease_owner = $4
       RETURNING id`,
      [new Date(now + leaseTtlMs).toISOString(), new Date(now).toISOString(), workspaceId, leaseOwner],
    );
    return res.rows.length > 0;
  }

  async releaseWorkspaceLease(workspaceId: string, leaseOwner: string): Promise<boolean> {
    const res = await this.pg.query(
      `UPDATE workspaces
       SET lease_owner = NULL, lease_expires_at = NULL, updated_at = $1::timestamptz
       WHERE id = $2 AND lease_owner = $3
       RETURNING id`,
      [new Date().toISOString(), workspaceId, leaseOwner],
    );
    return res.rows.length > 0;
  }

  async attachRunToWorkspace(runId: string, workspaceId: string | null): Promise<RunRecord | null> {
    const res = await this.pg.query(
      `UPDATE runs SET workspace_id = $1, updated_at = $2::timestamptz WHERE id = $3 RETURNING *`,
      [workspaceId, new Date().toISOString(), runId],
    );
    return res.rows[0] ? mapRunRow(res.rows[0]) : null;
  }

  async attachTaskToWorkspace(taskId: string, workspaceId: string | null): Promise<TaskRecord | null> {
    const res = await this.pg.query(
      `UPDATE tasks SET workspace_id = $1, updated_at = $2::timestamptz WHERE id = $3 RETURNING *`,
      [workspaceId, new Date().toISOString(), taskId],
    );
    return res.rows[0] ? mapTaskRow(res.rows[0]) : null;
  }

  async listTasksForWorkspace(workspaceId: string, limit = 50): Promise<TaskRecord[]> {
    const res = await this.pg.query(
      `SELECT * FROM tasks WHERE workspace_id = $1 ORDER BY updated_at DESC LIMIT $2`,
      [workspaceId, clampLimit(limit, 50, 200)],
    );
    return res.rows.map(mapTaskRow);
  }

  async createProjectTask(input: ProjectTaskCreateInput): Promise<ProjectTaskRecord> {
    const id = input.id ?? `ptask-${randomUUID().slice(0, 8)}`;
    const createdAt = input.createdAt;
    const updatedAt = input.updatedAt ?? createdAt;
    const status: ProjectTaskStatus = input.status ?? "queued";
    const priority: ProjectTaskPriority = input.priority ?? "medium";
    const tags = input.tags ?? [];
    const linkedRunIds = input.linkedRunIds ?? [];
    const linkedTaskIds = input.linkedTaskIds ?? [];
    const prRefs = input.prRefs ?? [];

    return this.pg.transaction(async (pg) => {
      const seqRes = await pg.query<{ next_task_seq: number }>(
        `UPDATE workspaces SET next_task_seq = next_task_seq + 1 WHERE id = $1 RETURNING next_task_seq`,
        [input.workspaceId],
      );
      if (!seqRes.rows[0]) {
        throw new Error(`Workspace '${input.workspaceId}' not found.`);
      }
      const taskKey = `DF-${Number(seqRes.rows[0].next_task_seq) - 1}`;

      const res = await pg.query(
        `INSERT INTO project_tasks
         (id, workspace_id, task_key, parent_task_id, title, description, status, priority, tags_json, notes, linked_run_ids_json, linked_task_ids_json, pr_refs_json, version, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 0, $14::timestamptz, $15::timestamptz)
         RETURNING *`,
        [
          id,
          input.workspaceId,
          taskKey,
          input.parentTaskId ?? null,
          input.title,
          input.description ?? null,
          status,
          priority,
          JSON.stringify(tags),
          input.notes ?? null,
          JSON.stringify(linkedRunIds),
          JSON.stringify(linkedTaskIds),
          JSON.stringify(prRefs),
          createdAt,
          updatedAt,
        ],
      );
      if (res.rows[0]) return mapProjectTaskRow(res.rows[0]);
      return {
        id,
        workspaceId: input.workspaceId,
        taskKey,
        ...(input.parentTaskId ? { parentTaskId: input.parentTaskId } : {}),
        title: input.title,
        ...(input.description !== undefined ? { description: input.description } : {}),
        status,
        priority,
        tags,
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
        linkedRunIds,
        linkedTaskIds,
        prRefs,
        version: 0,
        createdAt,
        updatedAt,
      };
    });
  }

  async getProjectTask(
    workspaceId: string,
    taskIdOrKey: string,
  ): Promise<ProjectTaskRecord | null> {
    const res = await this.pg.query(
      `SELECT * FROM project_tasks WHERE workspace_id = $1 AND (id = $2 OR task_key = $2) LIMIT 1`,
      [workspaceId, taskIdOrKey],
    );
    return res.rows[0] ? mapProjectTaskRow(res.rows[0]) : null;
  }

  async listProjectTasks(
    workspaceId: string,
    filter: ProjectTaskListFilter = {},
  ): Promise<ProjectTaskRecord[]> {
    const conds: string[] = ["workspace_id = $1"];
    const params: unknown[] = [workspaceId];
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

    params.push(clampLimit(filter.limit, 50, 200));
    const res = await this.pg.query(
      `SELECT * FROM project_tasks
       WHERE ${conds.join(" AND ")}
       ORDER BY updated_at DESC, created_at DESC, id DESC
       LIMIT $${idx}`,
      params,
    );
    return res.rows.map(mapProjectTaskRow);
  }

  async updateProjectTask(
    workspaceId: string,
    taskIdOrKey: string,
    patch: ProjectTaskUpdatePatch,
    expectedVersion?: number,
  ): Promise<ProjectTaskRecord | null> {
    const nowIso = patch.updatedAt ?? new Date().toISOString();
    return this.pg.transaction(async (pg) => {
      const currentRes = await pg.query(
        `SELECT * FROM project_tasks WHERE workspace_id = $1 AND (id = $2 OR task_key = $2) LIMIT 1 FOR UPDATE`,
        [workspaceId, taskIdOrKey],
      );
      if (!currentRes.rows[0]) return null;

      const current = mapProjectTaskRow(currentRes.rows[0]);
      if (expectedVersion !== undefined && current.version !== expectedVersion) {
        throw new VersionConflictError({
          code: "PROJECT_TASK_VERSION_CONFLICT",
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
      if (patch.linkedRunIds !== undefined) {
        sets.push(`linked_run_ids_json = $${idx++}`);
        params.push(JSON.stringify(patch.linkedRunIds));
      }
      if (patch.linkedTaskIds !== undefined) {
        sets.push(`linked_task_ids_json = $${idx++}`);
        params.push(JSON.stringify(patch.linkedTaskIds));
      }
      if (patch.prRefs !== undefined) {
        sets.push(`pr_refs_json = $${idx++}`);
        params.push(JSON.stringify(patch.prRefs));
      }

      const idParam = `$${idx++}`;
      const wsParam = `$${idx++}`;
      params.push(current.id, workspaceId);

      const res = await pg.query(
        `UPDATE project_tasks SET ${sets.join(", ")} WHERE id = ${idParam} AND workspace_id = ${wsParam} RETURNING *`,
        params,
      );
      return res.rows[0] ? mapProjectTaskRow(res.rows[0]) : null;
    });
  }

  async deleteProjectTask(
    workspaceId: string,
    taskIdOrKey: string,
    expectedVersion?: number,
  ): Promise<boolean> {
    return this.pg.transaction(async (pg) => {
      const currentRes = await pg.query(
        `SELECT * FROM project_tasks WHERE workspace_id = $1 AND (id = $2 OR task_key = $2) LIMIT 1 FOR UPDATE`,
        [workspaceId, taskIdOrKey],
      );
      if (!currentRes.rows[0]) return false;

      const current = mapProjectTaskRow(currentRes.rows[0]);
      if (expectedVersion !== undefined && current.version !== expectedVersion) {
        throw new VersionConflictError({
          code: "PROJECT_TASK_VERSION_CONFLICT",
          entityId: current.id,
          expectedVersion,
          currentVersion: current.version,
          message: `Project task '${current.taskKey}' version conflict: expected ${expectedVersion}, current is ${current.version}.`,
        });
      }

      const res = await pg.query(
        `DELETE FROM project_tasks WHERE id = $1 AND workspace_id = $2 RETURNING id`,
        [current.id, workspaceId],
      );
      return res.rows.length > 0;
    });
  }

  async upsertProjectDocument(
    input: ProjectDocumentUpsertInput,
  ): Promise<{
    document: ProjectDocumentRecord;
    revision: ProjectDocumentRevisionRecord;
    created: boolean;
  }> {
    const nowIso = input.nowIso ?? new Date().toISOString();
    return this.pg.transaction(async (pg) => {
      // Lock the workspace row so concurrent creates of the same path serialize cleanly.
      const wsRes = await pg.query(`SELECT id FROM workspaces WHERE id = $1 FOR UPDATE`, [
        input.workspaceId,
      ]);
      if (!wsRes.rows[0]) {
        throw new Error(`Workspace '${input.workspaceId}' not found.`);
      }

      const existingRes = await pg.query(
        `SELECT * FROM project_documents WHERE workspace_id = $1 AND path = $2 LIMIT 1 FOR UPDATE`,
        [input.workspaceId, input.path],
      );

      if (!existingRes.rows[0]) {
        if (input.expectedVersion !== undefined && input.expectedVersion !== 0) {
          throw new VersionConflictError({
            code: "PROJECT_DOCUMENT_VERSION_CONFLICT",
            entityId: input.path,
            expectedVersion: input.expectedVersion,
            message: `Document '${input.path}' does not exist; expected version ${input.expectedVersion}.`,
          });
        }
        if (input.expectedEtag !== undefined) {
          throw new VersionConflictError({
            code: "PROJECT_DOCUMENT_VERSION_CONFLICT",
            entityId: input.path,
            expectedEtag: input.expectedEtag,
            message: `Document '${input.path}' does not exist; expected ETag '${input.expectedEtag}'.`,
          });
        }

        const docId = input.id ?? `pdoc-${randomUUID().slice(0, 8)}`;
        const revId = `pdrev-${randomUUID().slice(0, 8)}`;

        const docRes = await pg.query(
          `INSERT INTO project_documents
           (id, workspace_id, path, content_type, blob_key, size_bytes, version, etag, author_kind, author_run_id, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, 1, $7, $8, $9, $10::timestamptz, $11::timestamptz)
           RETURNING *`,
          [
            docId,
            input.workspaceId,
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
          `INSERT INTO project_document_revisions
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
          ? mapProjectDocumentRow(docRes.rows[0])
          : {
              id: docId,
              workspaceId: input.workspaceId,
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
          ? mapProjectDocumentRevisionRow(revRes.rows[0])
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

      const existing = mapProjectDocumentRow(existingRes.rows[0]);
      if (input.expectedVersion !== undefined && existing.version !== input.expectedVersion) {
        throw new VersionConflictError({
          code: "PROJECT_DOCUMENT_VERSION_CONFLICT",
          entityId: existing.id,
          expectedVersion: input.expectedVersion,
          currentVersion: existing.version,
          currentEtag: existing.etag,
          message: `Document '${existing.path}' version conflict: expected ${input.expectedVersion}, current is ${existing.version}.`,
        });
      }
      if (input.expectedEtag !== undefined && existing.etag !== input.expectedEtag) {
        throw new VersionConflictError({
          code: "PROJECT_DOCUMENT_VERSION_CONFLICT",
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
        `UPDATE project_documents
         SET content_type = $1, blob_key = $2, size_bytes = $3, version = $4, etag = $5,
             author_kind = $6, author_run_id = $7, updated_at = $8::timestamptz
         WHERE id = $9 AND workspace_id = $10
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
          input.workspaceId,
        ],
      );

      const revRes = await pg.query(
        `INSERT INTO project_document_revisions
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
        ? mapProjectDocumentRow(docRes.rows[0])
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
        ? mapProjectDocumentRevisionRow(revRes.rows[0])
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

  async getProjectDocument(
    workspaceId: string,
    documentId: string,
  ): Promise<ProjectDocumentRecord | null> {
    const res = await this.pg.query(
      `SELECT * FROM project_documents WHERE workspace_id = $1 AND id = $2 LIMIT 1`,
      [workspaceId, documentId],
    );
    return res.rows[0] ? mapProjectDocumentRow(res.rows[0]) : null;
  }

  async getProjectDocumentByPath(
    workspaceId: string,
    path: string,
  ): Promise<ProjectDocumentRecord | null> {
    const res = await this.pg.query(
      `SELECT * FROM project_documents WHERE workspace_id = $1 AND path = $2 LIMIT 1`,
      [workspaceId, path],
    );
    return res.rows[0] ? mapProjectDocumentRow(res.rows[0]) : null;
  }

  async listProjectDocuments(
    workspaceId: string,
    filter: ProjectDocumentListFilter = {},
  ): Promise<ProjectDocumentRecord[]> {
    const limit = clampLimit(filter.limit, 100, 200);
    if (filter.prefix && filter.prefix.length > 0) {
      const pattern = `${escapeLikePattern(filter.prefix)}%`;
      const res = await this.pg.query(
        `SELECT * FROM project_documents
         WHERE workspace_id = $1 AND path LIKE $2 ESCAPE '\\'
         ORDER BY path ASC
         LIMIT $3`,
        [workspaceId, pattern, limit],
      );
      return res.rows.map(mapProjectDocumentRow);
    }

    const res = await this.pg.query(
      `SELECT * FROM project_documents
       WHERE workspace_id = $1
       ORDER BY path ASC
       LIMIT $2`,
      [workspaceId, limit],
    );
    return res.rows.map(mapProjectDocumentRow);
  }

  async getProjectDocumentUsage(
    workspaceId: string,
  ): Promise<{ fileCount: number; totalBytes: number }> {
    const res = await this.pg.query(
      `SELECT COUNT(*)::int AS file_count, COALESCE(SUM(size_bytes), 0)::bigint AS total_bytes
       FROM project_documents
       WHERE workspace_id = $1`,
      [workspaceId],
    );
    const row = res.rows[0] as { file_count?: number | string; total_bytes?: number | string } | undefined;
    return {
      fileCount: Number(row?.file_count ?? 0),
      totalBytes: Number(row?.total_bytes ?? 0),
    };
  }

  async deleteProjectDocument(
    workspaceId: string,
    target: { id?: string; path?: string },
    options: { expectedVersion?: number; expectedEtag?: string } = {},
  ): Promise<ProjectDocumentRecord | null> {
    if (!target.id && !target.path) return null;
    return this.pg.transaction(async (pg) => {
      const res = target.id
        ? await pg.query(
            `SELECT * FROM project_documents WHERE workspace_id = $1 AND id = $2 LIMIT 1 FOR UPDATE`,
            [workspaceId, target.id],
          )
        : await pg.query(
            `SELECT * FROM project_documents WHERE workspace_id = $1 AND path = $2 LIMIT 1 FOR UPDATE`,
            [workspaceId, target.path!],
          );
      if (!res.rows[0]) return null;

      const doc = mapProjectDocumentRow(res.rows[0]);
      if (options.expectedVersion !== undefined && doc.version !== options.expectedVersion) {
        throw new VersionConflictError({
          code: "PROJECT_DOCUMENT_VERSION_CONFLICT",
          entityId: doc.id,
          expectedVersion: options.expectedVersion,
          currentVersion: doc.version,
          currentEtag: doc.etag,
          message: `Document '${doc.path}' version conflict: expected ${options.expectedVersion}, current is ${doc.version}.`,
        });
      }
      if (options.expectedEtag !== undefined && doc.etag !== options.expectedEtag) {
        throw new VersionConflictError({
          code: "PROJECT_DOCUMENT_VERSION_CONFLICT",
          entityId: doc.id,
          expectedEtag: options.expectedEtag,
          currentVersion: doc.version,
          currentEtag: doc.etag,
          message: `Document '${doc.path}' ETag conflict: expected '${options.expectedEtag}', current is '${doc.etag}'.`,
        });
      }

      await pg.query(`DELETE FROM project_documents WHERE id = $1 AND workspace_id = $2`, [
        doc.id,
        workspaceId,
      ]);
      return doc;
    });
  }

  async listProjectDocumentRevisions(
    workspaceId: string,
    documentId: string,
    options: { limit?: number } = {},
  ): Promise<ProjectDocumentRevisionRecord[]> {
    const limit = clampLimit(options.limit, 50, 200);
    const res = await this.pg.query(
      `SELECT r.*
       FROM project_document_revisions r
       JOIN project_documents d ON d.id = r.document_id
       WHERE d.workspace_id = $1 AND r.document_id = $2
       ORDER BY r.version DESC
       LIMIT $3`,
      [workspaceId, documentId, limit],
    );
    return res.rows.map(mapProjectDocumentRevisionRow);
  }

  async getProjectDocumentRevision(
    workspaceId: string,
    documentId: string,
    version: number,
  ): Promise<ProjectDocumentRevisionRecord | null> {
    const res = await this.pg.query(
      `SELECT r.*
       FROM project_document_revisions r
       JOIN project_documents d ON d.id = r.document_id
       WHERE d.workspace_id = $1 AND r.document_id = $2 AND r.version = $3
       LIMIT 1`,
      [workspaceId, documentId, version],
    );
    return res.rows[0] ? mapProjectDocumentRevisionRow(res.rows[0]) : null;
  }

  async rollbackProjectDocument(
    input: ProjectDocumentRollbackInput,
  ): Promise<{
    document: ProjectDocumentRecord;
    revision: ProjectDocumentRevisionRecord;
  } | null> {
    const nowIso = input.nowIso ?? new Date().toISOString();
    return this.pg.transaction(async (pg) => {
      const currentRes = await pg.query(
        `SELECT * FROM project_documents WHERE workspace_id = $1 AND id = $2 LIMIT 1 FOR UPDATE`,
        [input.workspaceId, input.documentId],
      );
      if (!currentRes.rows[0]) return null;

      const current = mapProjectDocumentRow(currentRes.rows[0]);
      if (input.expectedVersion !== undefined && current.version !== input.expectedVersion) {
        throw new VersionConflictError({
          code: "PROJECT_DOCUMENT_VERSION_CONFLICT",
          entityId: current.id,
          expectedVersion: input.expectedVersion,
          currentVersion: current.version,
          currentEtag: current.etag,
          message: `Document '${current.path}' version conflict: expected ${input.expectedVersion}, current is ${current.version}.`,
        });
      }
      if (input.expectedEtag !== undefined && current.etag !== input.expectedEtag) {
        throw new VersionConflictError({
          code: "PROJECT_DOCUMENT_VERSION_CONFLICT",
          entityId: current.id,
          expectedEtag: input.expectedEtag,
          currentVersion: current.version,
          currentEtag: current.etag,
          message: `Document '${current.path}' ETag conflict: expected '${input.expectedEtag}', current is '${current.etag}'.`,
        });
      }

      const targetRes = await pg.query(
        `SELECT * FROM project_document_revisions WHERE document_id = $1 AND version = $2 LIMIT 1`,
        [current.id, input.targetVersion],
      );
      if (!targetRes.rows[0]) return null;

      const targetRev = mapProjectDocumentRevisionRow(targetRes.rows[0]);
      const nextVersion = current.version + 1;
      const restoredEtag = input.etag ?? targetRev.blobKey.split("/").pop() ?? targetRev.blobKey;
      const revId = `pdrev-${randomUUID().slice(0, 8)}`;
      const summary = input.summary ?? `Rolled back to version ${input.targetVersion}`;

      const docRes = await pg.query(
        `UPDATE project_documents
         SET blob_key = $1, size_bytes = $2, version = $3, etag = $4,
             author_kind = $5, author_run_id = $6, updated_at = $7::timestamptz
         WHERE id = $8 AND workspace_id = $9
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
          input.workspaceId,
        ],
      );

      const revRes = await pg.query(
        `INSERT INTO project_document_revisions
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
        ? mapProjectDocumentRow(docRes.rows[0])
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
        ? mapProjectDocumentRevisionRow(revRes.rows[0])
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
