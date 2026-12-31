import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { and, asc, desc, eq, gt, inArray, isNull, max, or } from "drizzle-orm";
import { drizzle, type BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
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
import * as schema from "./schema-sqlite.ts";

const SQLITE_DDL = `
PRAGMA busy_timeout = 5000;
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  organization_id TEXT,
  team_id TEXT,
  owner_user_id TEXT,
  kind TEXT NOT NULL DEFAULT 'shared',
  goal TEXT,
  instructions TEXT,
  factory_choice TEXT NOT NULL DEFAULT 'auto',
  factory_name TEXT,
  factory_source_json TEXT,
  repos_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active',
  version INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_expires_at TEXT,
  last_wake_at TEXT,
  wake_count_window INTEGER NOT NULL DEFAULT 0,
  wake_window_started_at TEXT,
  session_summary TEXT,
  next_task_seq INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_workspaces_status_updated ON workspaces (status, updated_at DESC);

CREATE TABLE IF NOT EXISTS project_tasks (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  task_key TEXT NOT NULL,
  parent_task_id TEXT REFERENCES project_tasks(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'queued',
  priority TEXT NOT NULL DEFAULT 'medium',
  tags_json TEXT NOT NULL DEFAULT '[]',
  notes TEXT,
  linked_run_ids_json TEXT NOT NULL DEFAULT '[]',
  linked_task_ids_json TEXT NOT NULL DEFAULT '[]',
  pr_refs_json TEXT NOT NULL DEFAULT '[]',
  version INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (workspace_id, task_key)
);
CREATE INDEX IF NOT EXISTS idx_project_tasks_ws_status_updated ON project_tasks (workspace_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_project_tasks_ws_parent ON project_tasks (workspace_id, parent_task_id);

CREATE TABLE IF NOT EXISTS project_documents (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  content_type TEXT NOT NULL,
  blob_key TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  etag TEXT NOT NULL,
  author_kind TEXT NOT NULL,
  author_run_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (workspace_id, path)
);
CREATE INDEX IF NOT EXISTS idx_project_documents_ws_path ON project_documents (workspace_id, path);

CREATE TABLE IF NOT EXISTS project_document_revisions (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES project_documents(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  blob_key TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  author_kind TEXT NOT NULL,
  author_run_id TEXT,
  summary TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (document_id, version)
);
CREATE INDEX IF NOT EXISTS idx_project_doc_revisions_doc_ver ON project_document_revisions (document_id, version DESC);

CREATE TABLE IF NOT EXISTS workspace_messages (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  user_id TEXT,
  tool_calls_json TEXT,
  trigger_event_ids_json TEXT,
  usage_json TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (workspace_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_workspace_messages_ws_seq ON workspace_messages (workspace_id, seq);
CREATE INDEX IF NOT EXISTS idx_workspace_messages_ws_user_seq ON workspace_messages (workspace_id, user_id, seq);

CREATE TABLE IF NOT EXISTS coordinator_events (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  dedupe_key TEXT,
  user_id TEXT,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  available_at TEXT NOT NULL,
  error_message TEXT,
  created_at TEXT NOT NULL,
  processed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_coord_events_ws_status_avail ON coordinator_events (workspace_id, status, available_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_coord_events_dedupe ON coordinator_events (workspace_id, dedupe_key) WHERE dedupe_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS workspace_user_context (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  preferences_json TEXT NOT NULL DEFAULT '{}',
  session_summary TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_workspace_user_context_ws_user ON workspace_user_context (workspace_id, user_id);

CREATE TABLE IF NOT EXISTS factory_snapshots (
  id TEXT PRIMARY KEY,
  factory_name TEXT NOT NULL,
  git_sha TEXT,
  compiled_ir_json TEXT NOT NULL,
  files_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  snapshot_id TEXT NOT NULL REFERENCES factory_snapshots(id),
  workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
  owner_user_id TEXT,
  trigger_source TEXT NOT NULL,
  trigger_payload_json TEXT,
  prompt TEXT NOT NULL,
  status TEXT NOT NULL,
  scope_stack_json TEXT NOT NULL,
  error_message TEXT,
  version INTEGER NOT NULL DEFAULT 0,
  budget_json TEXT,
  factory_source_json TEXT,
  factory_resolution_json TEXT,
  retried_at TEXT,
  lease_owner TEXT,
  lease_expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tasks_status_updated ON tasks (status, updated_at);

CREATE TABLE IF NOT EXISTS task_sessions (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  worker_name TEXT NOT NULL,
  is_root INTEGER NOT NULL DEFAULT 0,
  parent_session_id TEXT,
  scope_path_json TEXT NOT NULL DEFAULT '[]',
  primary_run_id TEXT,
  harness_session_id TEXT,
  latest_snapshot_key TEXT,
  latest_run_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_task_sessions_task ON task_sessions (task_id);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  task_id TEXT REFERENCES tasks(id),
  workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
  owner_user_id TEXT,
  parent_run_id TEXT,
  session_id TEXT,
  scope_path_json TEXT NOT NULL,
  stage_name TEXT,
  title TEXT,
  trigger_source TEXT NOT NULL DEFAULT 'blueprint',
  external_ref TEXT,
  factory_name TEXT,
  factory_snapshot_id TEXT,
  factory_source_json TEXT,
  factory_resolution_json TEXT,
  worker_name TEXT NOT NULL,
  harness_type TEXT NOT NULL,
  model TEXT,
  reported_model TEXT,
  reasoning_level TEXT,
  runner_name TEXT,
  harness_session_id TEXT,
  sandbox_target TEXT,
  repo_spec_json TEXT,
  workspace_snapshot_key TEXT,
  git_outcome_json TEXT,
  status TEXT NOT NULL,
  inputs_json TEXT,
  outputs_json TEXT,
  usage_json TEXT,
  lease_owner TEXT,
  lease_expires_at TEXT,
  cancel_requested_at TEXT,
  restarted_message_id TEXT,
  error_code TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL DEFAULT '',
  started_at TEXT NOT NULL,
  finished_at TEXT,
  updated_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_runs_task ON runs (task_id);
CREATE INDEX IF NOT EXISTS idx_runs_status_updated ON runs (status, updated_at);
CREATE INDEX IF NOT EXISTS idx_runs_parent ON runs (parent_run_id);
CREATE INDEX IF NOT EXISTS idx_runs_session ON runs (session_id);

CREATE TABLE IF NOT EXISTS run_messages (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  role TEXT NOT NULL,
  author TEXT,
  content TEXT NOT NULL,
  status TEXT NOT NULL,
  snapshot_key TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_run_messages_run_seq ON run_messages (run_id, seq);

CREATE TABLE IF NOT EXISTS gates (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  run_id TEXT NOT NULL REFERENCES runs(id),
  stage_name TEXT NOT NULL,
  gate_name TEXT NOT NULL,
  kind TEXT,
  prompt TEXT NOT NULL,
  expected_outputs TEXT NOT NULL,
  status TEXT NOT NULL,
  response_answer TEXT,
  response_note TEXT,
  answered_by TEXT,
  checkpoint_key TEXT,
  created_at TEXT NOT NULL,
  answered_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_gates_status ON gates (status);
CREATE INDEX IF NOT EXISTS idx_gates_task ON gates (task_id);

CREATE TABLE IF NOT EXISTS user_questions (
  id TEXT PRIMARY KEY,
  run_id TEXT,
  task_id TEXT,
  workspace_id TEXT,
  user_id TEXT,
  questions_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  answers_json TEXT,
  answered_by TEXT,
  created_at TEXT NOT NULL,
  answered_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_user_questions_status ON user_questions (status);
CREATE INDEX IF NOT EXISTS idx_user_questions_run ON user_questions (run_id);
CREATE INDEX IF NOT EXISTS idx_user_questions_task ON user_questions (task_id);
CREATE INDEX IF NOT EXISTS idx_user_questions_workspace ON user_questions (workspace_id);

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  task_id TEXT REFERENCES tasks(id),
  run_id TEXT,
  stage_name TEXT,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  ts TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_task_seq ON events (task_id, seq);
CREATE INDEX IF NOT EXISTS idx_events_run_seq ON events (run_id, seq);

CREATE TABLE IF NOT EXISTS scores (
  id TEXT PRIMARY KEY,
  task_id TEXT REFERENCES tasks(id),
  run_id TEXT,
  stage_name TEXT,
  scorer_name TEXT NOT NULL,
  label TEXT NOT NULL,
  score REAL NOT NULL,
  passed INTEGER NOT NULL,
  rationale TEXT NOT NULL,
  model_used TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_scores_task ON scores (task_id);
CREATE INDEX IF NOT EXISTS idx_scores_run ON scores (run_id);

CREATE TABLE IF NOT EXISTS missing_scores (
  target_id TEXT NOT NULL,
  scorer_name TEXT NOT NULL,
  task_id TEXT REFERENCES tasks(id),
  run_id TEXT,
  stage_name TEXT,
  model TEXT,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (target_id, scorer_name)
);
CREATE INDEX IF NOT EXISTS idx_missing_scores_task ON missing_scores (task_id);

CREATE TABLE IF NOT EXISTS run_mailbox (
  id TEXT PRIMARY KEY,
  from_run_id TEXT NOT NULL,
  to_run_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  body TEXT NOT NULL,
  read_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_run_mailbox_to ON run_mailbox (to_run_id);
CREATE INDEX IF NOT EXISTS idx_run_mailbox_from ON run_mailbox (from_run_id);

CREATE TABLE IF NOT EXISTS benchmark_runs (
  id TEXT PRIMARY KEY,
  suite_slug TEXT NOT NULL,
  suite_name TEXT NOT NULL,
  factory_name TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_benchmark_runs_suite ON benchmark_runs (suite_slug, created_at);

CREATE TABLE IF NOT EXISTS benchmark_trials (
  id TEXT PRIMARY KEY,
  benchmark_run_id TEXT NOT NULL REFERENCES benchmark_runs(id),
  suite_slug TEXT NOT NULL,
  config_name TEXT NOT NULL,
  task_slug TEXT NOT NULL,
  run_id TEXT,
  status TEXT NOT NULL,
  score REAL NOT NULL,
  passed INTEGER NOT NULL,
  is_scored INTEGER NOT NULL DEFAULT 1,
  rationale TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  usage_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_benchmark_trials_run ON benchmark_trials (benchmark_run_id);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  webhook_name TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  received_at TEXT NOT NULL,
  PRIMARY KEY (webhook_name, delivery_id)
);

CREATE TABLE IF NOT EXISTS settings (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS repo_spending (
  repo TEXT NOT NULL,
  day TEXT NOT NULL,
  cost_usd REAL NOT NULL,
  PRIMARY KEY (repo, day)
);

CREATE TABLE IF NOT EXISTS server_model_usage (
  work_id TEXT PRIMARY KEY,
  tokens INTEGER NOT NULL,
  cost_usd REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  email_verified INTEGER NOT NULL DEFAULT 0,
  image TEXT,
  role TEXT NOT NULL DEFAULT 'member',
  disabled INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_sessions (
  id TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL,
  token TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  ip_address TEXT,
  user_agent TEXT,
  user_id TEXT NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
  active_organization_id TEXT,
  active_team_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions (user_id);

CREATE TABLE IF NOT EXISTS auth_accounts (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
  access_token TEXT,
  refresh_token TEXT,
  id_token TEXT,
  access_token_expires_at INTEGER,
  refresh_token_expires_at INTEGER,
  scope TEXT,
  password TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auth_accounts_user ON auth_accounts (user_id);

CREATE TABLE IF NOT EXISTS auth_verifications (
  id TEXT PRIMARY KEY,
  identifier TEXT NOT NULL,
  value TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auth_verifications_identifier ON auth_verifications (identifier);

CREATE TABLE IF NOT EXISTS auth_invitations (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  scope TEXT NOT NULL DEFAULT 'instance',
  organization_id TEXT,
  team_id TEXT,
  workspace_id TEXT,
  token_hash TEXT NOT NULL UNIQUE,
  invited_by TEXT,
  expires_at TEXT,
  accepted_at TEXT,
  accepted_by TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auth_invitations_email ON auth_invitations (email);

CREATE TABLE IF NOT EXISTS personal_api_keys (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  key_prefix TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT,
  expires_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_personal_api_keys_user ON personal_api_keys (user_id);

CREATE TABLE IF NOT EXISTS organizations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  logo TEXT,
  metadata TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_organizations_slug ON organizations (slug);

CREATE TABLE IF NOT EXISTS organization_settings (
  organization_id TEXT PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  settings_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS organization_factory_settings (
  organization_id TEXT PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  allow_team_factory_override INTEGER NOT NULL DEFAULT 0,
  default_factory_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS team_factory_overrides (
  team_id TEXT PRIMARY KEY REFERENCES teams(id) ON DELETE CASCADE,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  factory_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_team_factory_overrides_org ON team_factory_overrides (organization_id);

CREATE TABLE IF NOT EXISTS organization_members (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'member',
  created_at INTEGER NOT NULL,
  UNIQUE (organization_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_organization_members_org ON organization_members (organization_id);
CREATE INDEX IF NOT EXISTS idx_organization_members_user ON organization_members (user_id);

CREATE TABLE IF NOT EXISTS teams (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  member_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_teams_org ON teams (organization_id);

CREATE TABLE IF NOT EXISTS team_members (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'member',
  membership_key TEXT UNIQUE,
  created_at INTEGER,
  UNIQUE (team_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_team_members_team ON team_members (team_id);
CREATE INDEX IF NOT EXISTS idx_team_members_user ON team_members (user_id);

CREATE TABLE IF NOT EXISTS organization_invitations (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  role TEXT,
  team_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  inviter_id TEXT NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_organization_invitations_org ON organization_invitations (organization_id);

CREATE TABLE IF NOT EXISTS workspace_members (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'viewer',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (workspace_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_workspace_members_ws ON workspace_members (workspace_id);
CREATE INDEX IF NOT EXISTS idx_workspace_members_user ON workspace_members (user_id);
`;

const EXTRA_WORKSPACE_COLUMNS: Array<[string, string]> = [
  ["next_task_seq", "INTEGER NOT NULL DEFAULT 1"],
  ["organization_id", "TEXT"],
  ["team_id", "TEXT"],
  ["owner_user_id", "TEXT"],
  ["kind", "TEXT NOT NULL DEFAULT 'shared'"],
];

const EXTRA_TASK_COLUMNS: Array<[string, string]> = [
  ["workspace_id", "TEXT"],
  ["owner_user_id", "TEXT"],
  ["error_message", "TEXT"],
  ["version", "INTEGER NOT NULL DEFAULT 0"],
  ["budget_json", "TEXT"],
  ["factory_source_json", "TEXT"],
  ["factory_resolution_json", "TEXT"],
  ["retried_at", "TEXT"],
];

const EXTRA_BENCHMARK_TRIAL_COLUMNS: Array<[string, string]> = [["is_scored", "INTEGER NOT NULL DEFAULT 1"]];

const EXTRA_RUN_COLUMNS: Array<[string, string]> = [
  ["workspace_id", "TEXT"],
  ["owner_user_id", "TEXT"],
  ["session_id", "TEXT"],
  ["title", "TEXT"],
  ["trigger_source", "TEXT NOT NULL DEFAULT 'blueprint'"],
  ["external_ref", "TEXT"],
  ["factory_name", "TEXT"],
  ["factory_snapshot_id", "TEXT"],
  ["factory_source_json", "TEXT"],
  ["factory_resolution_json", "TEXT"],
  ["model", "TEXT"],
  ["reported_model", "TEXT"],
  ["reasoning_level", "TEXT"],
  ["runner_name", "TEXT"],
  ["repo_spec_json", "TEXT"],
  ["workspace_snapshot_key", "TEXT"],
  ["git_outcome_json", "TEXT"],
  ["lease_owner", "TEXT"],
  ["lease_expires_at", "TEXT"],
  ["cancel_requested_at", "TEXT"],
  ["restarted_message_id", "TEXT"],
  ["error_code", "TEXT"],
  ["error_message", "TEXT"],
  ["created_at", "TEXT NOT NULL DEFAULT ''"],
  ["updated_at", "TEXT NOT NULL DEFAULT ''"],
];

/** Whether no unfinished Blueprint task takes care of the run. */
const RUN_IS_FREE = `(task_id IS NULL OR EXISTS (
  SELECT 1 FROM tasks
  WHERE tasks.id = runs.task_id AND tasks.status IN ('completed', 'failed', 'cancelled')
))`;

/** Takes the time half a lease from now. */
const PARENT_MAY_BE_CUT_OFF = `EXISTS (
  SELECT 1 FROM runs AS parent
  WHERE parent.id = runs.parent_run_id
    AND parent.status IN ('running', 'cancelling')
    AND parent.lease_expires_at <= ?
)`;

/** Takes the task's id. */
const RUN_TREE = `WITH RECURSIVE tree(id) AS (
  SELECT id FROM runs WHERE task_id = ?
  UNION
  SELECT runs.id FROM runs JOIN tree ON runs.parent_run_id = tree.id
)`;

/** Runs of a task that someone has answered an approval of, and that wait for no other. */
const ANSWERED_RUNS = `SELECT id FROM runs
  WHERE task_id = ? AND status = 'paused_on_gate' AND NOT EXISTS (
    SELECT 1 FROM gates WHERE gates.run_id = runs.id AND gates.status = 'open'
  )`;

function toTaskValues(
  patch: Partial<Pick<TaskRecord, "status" | "scopeStack" | "errorMessage" | "updatedAt">>,
): Partial<typeof schema.tasks.$inferInsert> {
  return {
    updatedAt: patch.updatedAt ?? new Date().toISOString(),
    ...(patch.status !== undefined ? { status: patch.status } : {}),
    ...(patch.scopeStack !== undefined ? { scopeStackJson: JSON.stringify(patch.scopeStack) } : {}),
    ...(patch.errorMessage !== undefined ? { errorMessage: patch.errorMessage } : {}),
    ...(patch.status && patch.status !== "running" ? { leaseOwner: null, leaseExpiresAt: null } : {}),
  };
}

function mapTaskRow(row: typeof schema.tasks.$inferSelect): TaskRecord {
  return {
    id: row.id,
    snapshotId: row.snapshotId,
    ...(row.workspaceId ? { workspaceId: row.workspaceId } : {}),
    ...(row.ownerUserId ? { ownerUserId: row.ownerUserId } : {}),
    triggerSource: row.triggerSource,
    ...(row.triggerPayloadJson
      ? { triggerPayload: JSON.parse(row.triggerPayloadJson) as Record<string, unknown> }
      : {}),
    prompt: row.prompt,
    status: row.status as TaskStatus,
    scopeStack: JSON.parse(row.scopeStackJson) as ScopeFrame[],
    ...(row.errorMessage ? { errorMessage: row.errorMessage } : {}),
    ...(row.budgetJson ? { budget: JSON.parse(row.budgetJson) as TaskBudget } : {}),
    ...(row.factorySourceJson
      ? { factorySource: JSON.parse(row.factorySourceJson) as FactorySource }
      : {}),
    ...(row.factoryResolutionJson
      ? { factoryResolution: JSON.parse(row.factoryResolutionJson) as FactoryResolution }
      : {}),
    ...(row.retriedAt ? { retriedAt: row.retriedAt } : {}),
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapRunRow(row: typeof schema.runs.$inferSelect): RunRecord {
  return {
    id: row.id,
    ...(row.taskId ? { taskId: row.taskId } : {}),
    ...(row.workspaceId ? { workspaceId: row.workspaceId } : {}),
    ...(row.ownerUserId ? { ownerUserId: row.ownerUserId } : {}),
    ...(row.parentRunId ? { parentRunId: row.parentRunId } : {}),
    ...(row.sessionId ? { sessionId: row.sessionId } : {}),
    scopePath: JSON.parse(row.scopePathJson) as string[],
    ...(row.stageName ? { stageName: row.stageName } : {}),
    ...(row.title ? { title: row.title } : {}),
    ...(row.triggerSource ? { triggerSource: row.triggerSource } : {}),
    ...(row.externalRef ? { externalRef: row.externalRef } : {}),
    ...(row.factoryName ? { factoryName: row.factoryName } : {}),
    ...(row.factorySnapshotId ? { factorySnapshotId: row.factorySnapshotId } : {}),
    ...(row.factorySourceJson
      ? { factorySource: JSON.parse(row.factorySourceJson) as FactorySource }
      : {}),
    ...(row.factoryResolutionJson
      ? { factoryResolution: JSON.parse(row.factoryResolutionJson) as FactoryResolution }
      : {}),
    workerName: row.workerName,
    harnessType: row.harnessType,
    ...(row.model ? { model: row.model } : {}),
    ...(row.reportedModel ? { reportedModel: row.reportedModel } : {}),
    ...(row.reasoningLevel ? { reasoningLevel: row.reasoningLevel } : {}),
    ...(row.runnerName ? { runnerName: row.runnerName } : {}),
    ...(row.harnessSessionId ? { harnessSessionId: row.harnessSessionId } : {}),
    ...(row.sandboxTarget ? { sandboxTarget: row.sandboxTarget } : {}),
    ...(row.repoSpecJson ? { repoSpec: JSON.parse(row.repoSpecJson) as RunRepoSpec } : {}),
    ...(row.workspaceSnapshotKey ? { workspaceSnapshotKey: row.workspaceSnapshotKey } : {}),
    ...(row.gitOutcomeJson ? { gitOutcome: JSON.parse(row.gitOutcomeJson) as RunGitOutcome } : {}),
    status: row.status as RunStatus,
    ...(row.inputsJson ? { inputs: JSON.parse(row.inputsJson) as Record<string, unknown> } : {}),
    ...(row.outputsJson ? { outputs: JSON.parse(row.outputsJson) as Record<string, unknown> } : {}),
    ...(row.usageJson ? { usage: JSON.parse(row.usageJson) as UsageMetrics } : {}),
    ...(row.leaseOwner ? { leaseOwner: row.leaseOwner } : {}),
    ...(row.leaseExpiresAt ? { leaseExpiresAt: row.leaseExpiresAt } : {}),
    ...(row.cancelRequestedAt ? { cancelRequestedAt: row.cancelRequestedAt } : {}),
    ...(row.restartedMessageId ? { restartedMessageId: row.restartedMessageId } : {}),
    ...(row.errorCode ? { errorCode: row.errorCode } : {}),
    ...(row.errorMessage ? { errorMessage: row.errorMessage } : {}),
    ...(row.createdAt ? { createdAt: row.createdAt } : {}),
    startedAt: row.startedAt,
    ...(row.finishedAt ? { finishedAt: row.finishedAt } : {}),
    ...(row.updatedAt ? { updatedAt: row.updatedAt } : {}),
  };
}

function mapTaskSessionRow(row: typeof schema.taskSessions.$inferSelect): TaskSessionRecord {
  return {
    id: row.id,
    taskId: row.taskId,
    workerName: row.workerName,
    ...(row.isRoot ? { isRoot: true } : {}),
    ...(row.parentSessionId ? { parentSessionId: row.parentSessionId } : {}),
    scopePath: JSON.parse(row.scopePathJson || "[]") as string[],
    ...(row.primaryRunId ? { primaryRunId: row.primaryRunId } : {}),
    ...(row.harnessSessionId ? { harnessSessionId: row.harnessSessionId } : {}),
    ...(row.latestSnapshotKey ? { latestSnapshotKey: row.latestSnapshotKey } : {}),
    ...(row.latestRunId ? { latestRunId: row.latestRunId } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapRunMessageRow(row: typeof schema.runMessages.$inferSelect): RunMessageRecord {
  return {
    id: row.id,
    runId: row.runId,
    seq: row.seq,
    role: row.role as RunMessageRecord["role"],
    ...(row.author ? { author: row.author } : {}),
    content: row.content,
    status: row.status as RunMessageRecord["status"],
    ...(row.snapshotKey ? { snapshotKey: row.snapshotKey } : {}),
    createdAt: row.createdAt,
    ...(row.startedAt ? { startedAt: row.startedAt } : {}),
    ...(row.finishedAt ? { finishedAt: row.finishedAt } : {}),
  };
}

function mapGateRow(row: typeof schema.gates.$inferSelect): GateRecord {
  return {
    id: row.id,
    taskId: row.taskId,
    runId: row.runId,
    stageName: row.stageName,
    gateName: row.gateName,
    ...(row.kind ? { kind: row.kind as GateRecord["kind"] } : {}),
    prompt: row.prompt,
    expectedOutputs: row.expectedOutputs,
    status: row.status as GateRecord["status"],
    ...(row.responseAnswer ? { responseAnswer: row.responseAnswer } : {}),
    ...(row.responseNote ? { responseNote: row.responseNote } : {}),
    ...(row.answeredBy ? { answeredBy: row.answeredBy } : {}),
    ...(row.checkpointKey ? { checkpointKey: row.checkpointKey } : {}),
    createdAt: row.createdAt,
    ...(row.answeredAt ? { answeredAt: row.answeredAt } : {}),
  };
}

function mapUserQuestionRow(row: Record<string, unknown>): UserQuestionRecord {
  const rawAnswers = row.answers_json;
  return {
    id: String(row.id),
    ...(row.run_id != null ? { runId: String(row.run_id) } : {}),
    ...(row.task_id != null ? { taskId: String(row.task_id) } : {}),
    ...(row.workspace_id != null ? { workspaceId: String(row.workspace_id) } : {}),
    ...(row.user_id != null ? { userId: String(row.user_id) } : {}),
    questions: JSON.parse(String(row.questions_json)) as UserQuestionRecord["questions"],
    status: String(row.status) as UserQuestionRecord["status"],
    ...(rawAnswers != null
      ? { answers: JSON.parse(String(rawAnswers)) as UserQuestionRecord["answers"] }
      : {}),
    ...(row.answered_by != null ? { answeredBy: String(row.answered_by) } : {}),
    createdAt: String(row.created_at),
    ...(row.answered_at != null ? { answeredAt: String(row.answered_at) } : {}),
  };
}

function clampLimit(limit: number | undefined, defaultLimit: number, maxLimit = 200): number {
  if (limit === undefined || !Number.isFinite(limit)) return defaultLimit;
  return Math.max(1, Math.min(Math.floor(limit), maxLimit));
}

function normalizeIso(ts: string): string {
  const parsed = Date.parse(ts);
  return Number.isNaN(parsed) ? ts : new Date(parsed).toISOString();
}

function mapWorkspaceRow(row: typeof schema.workspaces.$inferSelect): WorkspaceRecord {
  return {
    id: row.id,
    name: row.name,
    ...(row.organizationId != null ? { organizationId: row.organizationId } : {}),
    ...(row.teamId != null ? { teamId: row.teamId } : {}),
    ...(row.ownerUserId != null ? { ownerUserId: row.ownerUserId } : {}),
    kind: row.kind === "personal" ? "personal" : "shared",
    ...(row.goal != null ? { goal: row.goal } : {}),
    ...(row.instructions != null ? { instructions: row.instructions } : {}),
    factoryChoice: row.factoryChoice as WorkspaceFactoryChoice,
    ...(row.factoryName != null ? { factoryName: row.factoryName } : {}),
    ...(row.factorySourceJson
      ? { factorySource: JSON.parse(row.factorySourceJson) as FactorySource }
      : {}),
    repos: JSON.parse(row.reposJson || "[]") as RunRepoSpec[],
    status: row.status as WorkspaceStatus,
    version: row.version,
    ...(row.leaseOwner != null ? { leaseOwner: row.leaseOwner } : {}),
    ...(row.leaseExpiresAt != null ? { leaseExpiresAt: row.leaseExpiresAt } : {}),
    ...(row.lastWakeAt != null ? { lastWakeAt: row.lastWakeAt } : {}),
    wakeCountWindow: row.wakeCountWindow,
    ...(row.wakeWindowStartedAt != null ? { wakeWindowStartedAt: row.wakeWindowStartedAt } : {}),
    ...(row.sessionSummary != null ? { sessionSummary: row.sessionSummary } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapWorkspaceMessageRow(
  row: typeof schema.workspaceMessages.$inferSelect,
): WorkspaceMessageRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    seq: row.seq,
    role: row.role as WorkspaceMessageRole,
    content: row.content,
    ...(row.userId != null ? { userId: row.userId } : {}),
    ...(row.toolCallsJson ? { toolCalls: JSON.parse(row.toolCallsJson) as unknown[] } : {}),
    ...(row.triggerEventIdsJson
      ? { triggerEventIds: JSON.parse(row.triggerEventIdsJson) as string[] }
      : {}),
    ...(row.usageJson ? { usage: JSON.parse(row.usageJson) as UsageMetrics } : {}),
    createdAt: row.createdAt,
  };
}

function mapCoordinatorEventRow(
  row: typeof schema.coordinatorEvents.$inferSelect,
): CoordinatorEventRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    kind: row.kind as CoordinatorEventKind,
    ...(row.dedupeKey != null ? { dedupeKey: row.dedupeKey } : {}),
    ...(row.userId != null ? { userId: row.userId } : {}),
    payload: JSON.parse(row.payloadJson) as Record<string, unknown>,
    status: row.status as CoordinatorEventStatus,
    attempts: row.attempts,
    availableAt: row.availableAt,
    ...(row.errorMessage != null ? { errorMessage: row.errorMessage } : {}),
    createdAt: row.createdAt,
    ...(row.processedAt != null ? { processedAt: row.processedAt } : {}),
  };
}

function mapWorkspaceUserContextRow(row: Record<string, unknown>): WorkspaceUserContextRecord {
  return {
    workspaceId: String(row.workspace_id),
    userId: String(row.user_id),
    preferences: JSON.parse(String(row.preferences_json || "{}")) as Record<string, unknown>,
    ...(row.session_summary != null ? { sessionSummary: String(row.session_summary) } : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function escapeLikePattern(prefix: string): string {
  return prefix.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function mapProjectTaskRow(row: typeof schema.projectTasks.$inferSelect): ProjectTaskRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    taskKey: row.taskKey,
    ...(row.parentTaskId != null ? { parentTaskId: row.parentTaskId } : {}),
    title: row.title,
    ...(row.description != null ? { description: row.description } : {}),
    status: row.status as ProjectTaskStatus,
    priority: row.priority as ProjectTaskPriority,
    tags: JSON.parse(row.tagsJson || "[]") as string[],
    ...(row.notes != null ? { notes: row.notes } : {}),
    linkedRunIds: JSON.parse(row.linkedRunIdsJson || "[]") as string[],
    linkedTaskIds: JSON.parse(row.linkedTaskIdsJson || "[]") as string[],
    prRefs: JSON.parse(row.prRefsJson || "[]") as ProjectTaskPrRef[],
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapRawProjectTaskRow(row: Record<string, unknown>): ProjectTaskRecord {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    taskKey: String(row.task_key),
    ...(row.parent_task_id != null ? { parentTaskId: String(row.parent_task_id) } : {}),
    title: String(row.title),
    ...(row.description != null ? { description: String(row.description) } : {}),
    status: String(row.status) as ProjectTaskStatus,
    priority: String(row.priority) as ProjectTaskPriority,
    tags: JSON.parse(String(row.tags_json || "[]")) as string[],
    ...(row.notes != null ? { notes: String(row.notes) } : {}),
    linkedRunIds: JSON.parse(String(row.linked_run_ids_json || "[]")) as string[],
    linkedTaskIds: JSON.parse(String(row.linked_task_ids_json || "[]")) as string[],
    prRefs: JSON.parse(String(row.pr_refs_json || "[]")) as ProjectTaskPrRef[],
    version: Number(row.version ?? 0),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapProjectDocumentRow(row: typeof schema.projectDocuments.$inferSelect): ProjectDocumentRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    path: row.path,
    contentType: row.contentType,
    blobKey: row.blobKey,
    sizeBytes: row.sizeBytes,
    version: row.version,
    etag: row.etag,
    authorKind: row.authorKind as ProjectDocumentAuthorKind,
    ...(row.authorRunId != null ? { authorRunId: row.authorRunId } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapRawProjectDocumentRow(row: Record<string, unknown>): ProjectDocumentRecord {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    path: String(row.path),
    contentType: String(row.content_type),
    blobKey: String(row.blob_key),
    sizeBytes: Number(row.size_bytes),
    version: Number(row.version),
    etag: String(row.etag),
    authorKind: String(row.author_kind) as ProjectDocumentAuthorKind,
    ...(row.author_run_id != null ? { authorRunId: String(row.author_run_id) } : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapProjectDocumentRevisionRow(
  row: typeof schema.projectDocumentRevisions.$inferSelect,
): ProjectDocumentRevisionRecord {
  return {
    id: row.id,
    documentId: row.documentId,
    version: row.version,
    blobKey: row.blobKey,
    sizeBytes: row.sizeBytes,
    authorKind: row.authorKind as ProjectDocumentAuthorKind,
    ...(row.authorRunId != null ? { authorRunId: row.authorRunId } : {}),
    ...(row.summary != null ? { summary: row.summary } : {}),
    createdAt: row.createdAt,
  };
}

function mapRawProjectDocumentRevisionRow(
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
    createdAt: String(row.created_at),
  };
}



function sqliteIso(value: unknown): string {
  if (typeof value === "number") return new Date(value).toISOString();
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? value : new Date(parsed).toISOString();
  }
  return new Date().toISOString();
}

function mapAuthUserRow(row: Record<string, unknown>): AuthUserRecord {
  return {
    id: String(row.id),
    name: String(row.name),
    email: String(row.email),
    emailVerified: Boolean(row.email_verified),
    ...(row.image != null ? { image: String(row.image) } : {}),
    role: row.role === "admin" || row.role === "viewer" || row.role === "operator" ? row.role : "member",
    disabled: Boolean(row.disabled),
    createdAt: sqliteIso(row.created_at),
    updatedAt: sqliteIso(row.updated_at),
  };
}

function mapInvitationRow(row: Record<string, unknown>): AuthInvitationRecord {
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

function mapPersonalApiKeyRow(row: Record<string, unknown>): PersonalApiKeyRecord {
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

function createSqliteAuthStore(
  sqlite: Database,
  db: BunSQLiteDatabase<typeof schema>,
): AuthStore {
  const all = <T = Record<string, unknown>>(text: string, ...params: unknown[]): T[] =>
    sqlite.query<T, any[]>(text).all(...(params as any[]));
  const get = <T = Record<string, unknown>>(text: string, ...params: unknown[]): T | null =>
    (sqlite.query<T, any[]>(text).get(...(params as any[])) as T | undefined) ?? null;
  const run = (text: string, ...params: unknown[]) =>
    sqlite.query(text).run(...(params as any[]));

  return {
    getBetterAuthDatabase() {
      return {
        provider: "sqlite",
        db,
        schema: schema.betterAuthSchema as unknown as Record<string, unknown>,
      };
    },
    async countUsers() {
      const row = get<{ count: number }>("SELECT COUNT(*) AS count FROM auth_users");
      return Number(row?.count ?? 0);
    },
    async listUsers() {
      return all("SELECT * FROM auth_users ORDER BY created_at ASC, id ASC").map(mapAuthUserRow);
    },
    async getUser(id) {
      const row = get("SELECT * FROM auth_users WHERE id = ?", id);
      return row ? mapAuthUserRow(row) : null;
    },
    async getUserByEmail(email) {
      const row = get("SELECT * FROM auth_users WHERE lower(email) = lower(?)", email);
      return row ? mapAuthUserRow(row) : null;
    },
    async updateAuthUser(id, patch) {
      const sets: string[] = [];
      const params: unknown[] = [];
      if (patch.name !== undefined) {
        sets.push("name = ?");
        params.push(patch.name);
      }
      if (patch.email !== undefined) {
        sets.push("email = ?");
        params.push(patch.email.toLowerCase());
      }
      if (patch.role !== undefined) {
        sets.push("role = ?");
        params.push(patch.role);
      }
      if (patch.disabled !== undefined) {
        sets.push("disabled = ?");
        params.push(patch.disabled ? 1 : 0);
      }
      sets.push("updated_at = ?");
      params.push(Date.parse(patch.updatedAt ?? new Date().toISOString()));
      run(`UPDATE auth_users SET ${sets.join(", ")} WHERE id = ?`, ...params, id);
      const row = get("SELECT * FROM auth_users WHERE id = ?", id);
      return row ? mapAuthUserRow(row) : null;
    },
    async deleteAuthUser(id) {
      return run("DELETE FROM auth_users WHERE id = ?", id).changes > 0;
    },
    async createInvitation(input) {
      const id = input.id ?? `inv_${randomUUID().replaceAll("-", "")}`;
      const createdAt = input.createdAt ?? new Date().toISOString();
      const scope = input.scope ?? "instance";
      run(
        `INSERT INTO auth_invitations
         (id, email, role, scope, organization_id, team_id, workspace_id, token_hash, invited_by, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      );
      return {
        id,
        email: input.email.toLowerCase(),
        role: input.role,
        scope,
        ...(input.organizationId ? { organizationId: input.organizationId } : {}),
        ...(input.teamId ? { teamId: input.teamId } : {}),
        ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
        tokenHash: input.tokenHash,
        ...(input.invitedBy ? { invitedBy: input.invitedBy } : {}),
        ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
        createdAt,
      };
    },
    async listInvitations() {
      return all("SELECT * FROM auth_invitations ORDER BY created_at DESC, id DESC").map(
        mapInvitationRow,
      );
    },
    async getInvitation(id) {
      const row = get("SELECT * FROM auth_invitations WHERE id = ?", id);
      return row ? mapInvitationRow(row) : null;
    },
    async getInvitationByTokenHash(tokenHash) {
      const row = get("SELECT * FROM auth_invitations WHERE token_hash = ?", tokenHash);
      return row ? mapInvitationRow(row) : null;
    },
    async acceptInvitation(id, userId, acceptedAt) {
      return (
        run(
          `UPDATE auth_invitations
           SET accepted_at = ?, accepted_by = ?
           WHERE id = ? AND accepted_at IS NULL AND revoked_at IS NULL`,
          acceptedAt,
          userId,
          id,
        ).changes > 0
      );
    },
    async revokeInvitation(id, revokedAt) {
      return (
        run(
          `UPDATE auth_invitations SET revoked_at = ?
           WHERE id = ? AND accepted_at IS NULL AND revoked_at IS NULL`,
          revokedAt,
          id,
        ).changes > 0
      );
    },
    async updateInvitationToken(id, tokenHash, expiresAt) {
      run(
        `UPDATE auth_invitations SET token_hash = ?, expires_at = ?
         WHERE id = ? AND accepted_at IS NULL AND revoked_at IS NULL`,
        tokenHash,
        expiresAt ?? null,
        id,
      );
      const row = get("SELECT * FROM auth_invitations WHERE id = ?", id);
      return row ? mapInvitationRow(row) : null;
    },
    async createPersonalApiKey(input) {
      const id = input.id ?? `pak_${randomUUID().replaceAll("-", "")}`;
      const createdAt = input.createdAt ?? new Date().toISOString();
      run(
        `INSERT INTO personal_api_keys (id, user_id, name, key_hash, key_prefix, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        id,
        input.userId,
        input.name,
        input.keyHash,
        input.keyPrefix,
        createdAt,
        input.expiresAt ?? null,
      );
      return {
        id,
        userId: input.userId,
        name: input.name,
        keyHash: input.keyHash,
        keyPrefix: input.keyPrefix,
        createdAt,
        ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
      };
    },
    async listPersonalApiKeys(userId) {
      return all(
        "SELECT * FROM personal_api_keys WHERE user_id = ? ORDER BY created_at DESC, id DESC",
        userId,
      ).map(mapPersonalApiKeyRow);
    },
    async findPersonalApiKeyByHash(keyHash) {
      const row = get("SELECT * FROM personal_api_keys WHERE key_hash = ?", keyHash);
      return row ? mapPersonalApiKeyRow(row) : null;
    },
    async touchPersonalApiKey(id, lastUsedAt) {
      run("UPDATE personal_api_keys SET last_used_at = ? WHERE id = ?", lastUsedAt, id);
    },
    async revokePersonalApiKey(id, userId, revokedAt) {
      return (
        run(
          `UPDATE personal_api_keys SET revoked_at = ?
           WHERE id = ? AND user_id = ? AND revoked_at IS NULL`,
          revokedAt,
          id,
          userId,
        ).changes > 0
      );
    },
  };
}

function createSqliteTenancyStore(sqlite: Database): TenancyStore {
  const all = <T = Record<string, unknown>>(text: string, ...params: unknown[]): T[] =>
    sqlite.query<T, any[]>(text).all(...(params as any[]));
  const get = <T = Record<string, unknown>>(text: string, ...params: unknown[]): T | null =>
    (sqlite.query<T, any[]>(text).get(...(params as any[])) as T | undefined) ?? null;
  const run = (text: string, ...params: unknown[]) =>
    sqlite.query(text).run(...(params as any[]));
  const iso = sqliteIso;
  const ms = (value: string | undefined) => (value ? Date.parse(value) : Date.now());

  const mapOrg = (row: Record<string, unknown>): OrganizationRecord => ({
    id: String(row.id),
    name: String(row.name),
    slug: String(row.slug),
    ...(row.logo != null ? { logo: String(row.logo) } : {}),
    ...(row.metadata != null ? { metadata: String(row.metadata) } : {}),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  });
  const mapOrgMember = (row: Record<string, unknown>): OrganizationMemberRecord => ({
    id: String(row.id),
    organizationId: String(row.organization_id),
    userId: String(row.user_id),
    role: (row.role === "owner" || row.role === "admin" ? row.role : "member") as OrganizationRole,
    createdAt: iso(row.created_at),
  });
  const mapTeam = (row: Record<string, unknown>): TeamRecord => ({
    id: String(row.id),
    name: String(row.name),
    organizationId: String(row.organization_id),
    memberCount: Number(row.member_count ?? 0),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at ?? row.created_at),
  });
  const mapTeamMember = (row: Record<string, unknown>): TeamMemberRecord => ({
    id: String(row.id),
    teamId: String(row.team_id),
    userId: String(row.user_id),
    role: row.role === "admin" ? "admin" : "member",
    createdAt: iso(row.created_at),
    ...(row.organization_id != null ? { organizationId: String(row.organization_id) } : {}),
  });
  const mapWorkspaceMember = (row: Record<string, unknown>): WorkspaceMemberRecord => ({
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    userId: String(row.user_id),
    role: (row.role === "owner" || row.role === "editor" ? row.role : "viewer") as WorkspaceRole,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  });

  return {
    async listOrganizations() {
      return all("SELECT * FROM organizations ORDER BY created_at ASC, id ASC").map(mapOrg);
    },
    async getOrganization(id) {
      const row = get("SELECT * FROM organizations WHERE id = ?", id);
      return row ? mapOrg(row) : null;
    },
    async getOrganizationBySlug(slug) {
      const row = get("SELECT * FROM organizations WHERE slug = ?", slug);
      return row ? mapOrg(row) : null;
    },
    async createOrganization(input) {
      const id = input.id ?? `org_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
      const createdAt = input.createdAt ?? new Date().toISOString();
      const updatedAt = input.updatedAt ?? createdAt;
      run(
        `INSERT INTO organizations (id, name, slug, logo, metadata, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        id,
        input.name,
        input.slug,
        input.logo ?? null,
        input.metadata ?? null,
        ms(createdAt),
        ms(updatedAt),
      );
      return {
        id,
        name: input.name,
        slug: input.slug,
        ...(input.logo ? { logo: input.logo } : {}),
        ...(input.metadata ? { metadata: input.metadata } : {}),
        createdAt,
        updatedAt,
      };
    },
    async updateOrganization(id, patch) {
      const existing = get("SELECT * FROM organizations WHERE id = ?", id);
      if (!existing) return null;
      const sets: string[] = [];
      const params: unknown[] = [];
      if (patch.name !== undefined) { sets.push("name = ?"); params.push(patch.name); }
      if (patch.slug !== undefined) { sets.push("slug = ?"); params.push(patch.slug); }
      if (patch.logo !== undefined) { sets.push("logo = ?"); params.push(patch.logo); }
      if (patch.metadata !== undefined) { sets.push("metadata = ?"); params.push(patch.metadata); }
      sets.push("updated_at = ?");
      params.push(ms(patch.updatedAt));
      run(`UPDATE organizations SET ${sets.join(", ")} WHERE id = ?`, ...params, id);
      const row = get("SELECT * FROM organizations WHERE id = ?", id);
      return row ? mapOrg(row) : null;
    },
    async deleteOrganization(id) {
      return run("DELETE FROM organizations WHERE id = ?", id).changes > 0;
    },
    async listOrganizationMembers(organizationId) {
      return all("SELECT * FROM organization_members WHERE organization_id = ? ORDER BY created_at ASC, id ASC", organizationId).map(mapOrgMember);
    },
    async getOrganizationMember(organizationId, userId) {
      const row = get("SELECT * FROM organization_members WHERE organization_id = ? AND user_id = ?", organizationId, userId);
      return row ? mapOrgMember(row) : null;
    },
    async addOrganizationMember(organizationId, userId, role) {
      const existing = get("SELECT * FROM organization_members WHERE organization_id = ? AND user_id = ?", organizationId, userId);
      if (existing) {
        run("UPDATE organization_members SET role = ? WHERE id = ?", role, String(existing.id));
        return mapOrgMember({ ...existing, role });
      }
      const id = `om_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
      const now = new Date().toISOString();
      run(
        "INSERT INTO organization_members (id, organization_id, user_id, role, created_at) VALUES (?, ?, ?, ?, ?)",
        id, organizationId, userId, role, ms(now),
      );
      return { id, organizationId, userId, role, createdAt: now };
    },
    async updateOrganizationMember(organizationId, userId, role) {
      const existing = get("SELECT * FROM organization_members WHERE organization_id = ? AND user_id = ?", organizationId, userId);
      if (!existing) return null;
      run("UPDATE organization_members SET role = ? WHERE id = ?", role, String(existing.id));
      return mapOrgMember({ ...existing, role });
    },
    async removeOrganizationMember(organizationId, userId) {
      return run("DELETE FROM organization_members WHERE organization_id = ? AND user_id = ?", organizationId, userId).changes > 0;
    },
    async listOrganizationMembershipsForUser(userId) {
      return all("SELECT * FROM organization_members WHERE user_id = ? ORDER BY created_at ASC, id ASC", userId).map(mapOrgMember);
    },
    async getOrganizationSettings(organizationId) {
      const row = get("SELECT * FROM organization_settings WHERE organization_id = ?", organizationId);
      if (row) {
        return {
          organizationId,
          settings: JSON.parse(String(row.settings_json || "{}")) as Record<string, unknown>,
          createdAt: String(row.created_at),
          updatedAt: String(row.updated_at),
        };
      }
      const now = new Date().toISOString();
      run(
        "INSERT OR IGNORE INTO organization_settings (organization_id, settings_json, created_at, updated_at) VALUES (?, '{}', ?, ?)",
        organizationId, now, now,
      );
      const created = get("SELECT * FROM organization_settings WHERE organization_id = ?", organizationId);
      return {
        organizationId,
        settings: JSON.parse(String(created?.settings_json || "{}")) as Record<string, unknown>,
        createdAt: String(created?.created_at ?? now),
        updatedAt: String(created?.updated_at ?? now),
      };
    },
    async saveOrganizationSettings(organizationId, settings) {
      const now = new Date().toISOString();
      run(
        `INSERT INTO organization_settings (organization_id, settings_json, created_at, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(organization_id) DO UPDATE SET settings_json = excluded.settings_json, updated_at = excluded.updated_at`,
        organizationId, JSON.stringify(settings), now, now,
      );
      const row = get("SELECT * FROM organization_settings WHERE organization_id = ?", organizationId)!;
      return {
        organizationId,
        settings: JSON.parse(String(row.settings_json || "{}")) as Record<string, unknown>,
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
      };
    },
    async getOrganizationFactorySettings(organizationId) {
      const row = get("SELECT * FROM organization_factory_settings WHERE organization_id = ?", organizationId);
      if (row) {
        const defaultRaw = row.default_factory_json != null ? JSON.parse(String(row.default_factory_json)) : null;
        return {
          organizationId,
          allowTeamFactoryOverride: Boolean(Number(row.allow_team_factory_override ?? 0)),
          defaultFactory: defaultRaw as FactoryConfigRecord | null,
          createdAt: iso(row.created_at),
          updatedAt: iso(row.updated_at),
        };
      }
      const now = new Date().toISOString();
      return {
        organizationId,
        allowTeamFactoryOverride: false,
        defaultFactory: null,
        createdAt: now,
        updatedAt: now,
      };
    },
    async saveOrganizationFactorySettings(organizationId, patch) {
      const current = await this.getOrganizationFactorySettings(organizationId);
      const now = patch.updatedAt ?? new Date().toISOString();
      const allowTeamFactoryOverride = patch.allowTeamFactoryOverride ?? current.allowTeamFactoryOverride;
      const defaultFactory =
        patch.defaultFactory === undefined ? current.defaultFactory : patch.defaultFactory;
      run(
        `INSERT INTO organization_factory_settings
           (organization_id, allow_team_factory_override, default_factory_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(organization_id) DO UPDATE SET
           allow_team_factory_override = excluded.allow_team_factory_override,
           default_factory_json = excluded.default_factory_json,
           updated_at = excluded.updated_at`,
        organizationId,
        allowTeamFactoryOverride ? 1 : 0,
        defaultFactory ? JSON.stringify(defaultFactory) : null,
        current.createdAt,
        now,
      );
      const row = get("SELECT * FROM organization_factory_settings WHERE organization_id = ?", organizationId)!;
      const savedDefault = row.default_factory_json != null ? JSON.parse(String(row.default_factory_json)) : null;
      return {
        organizationId,
        allowTeamFactoryOverride: Boolean(Number(row.allow_team_factory_override ?? 0)),
        defaultFactory: savedDefault as FactoryConfigRecord | null,
        createdAt: iso(row.created_at),
        updatedAt: iso(row.updated_at),
      };
    },
    async getTeamFactoryOverride(teamId) {
      const row = get("SELECT * FROM team_factory_overrides WHERE team_id = ?", teamId);
      if (!row) return null;
      const raw = row.factory_json != null ? JSON.parse(String(row.factory_json)) : null;
      return {
        teamId,
        organizationId: String(row.organization_id),
        factory: raw as FactoryConfigRecord | null,
        createdAt: iso(row.created_at),
        updatedAt: iso(row.updated_at),
      };
    },
    async saveTeamFactoryOverride(teamId, organizationId, patch) {
      const existing = get("SELECT * FROM team_factory_overrides WHERE team_id = ?", teamId);
      const now = patch.updatedAt ?? new Date().toISOString();
      const currentFactory = existing?.factory_json != null ? JSON.parse(String(existing.factory_json)) as FactoryConfigRecord : null;
      const factory = patch.factory === undefined ? currentFactory : patch.factory;
      run(
        `INSERT INTO team_factory_overrides (team_id, organization_id, factory_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(team_id) DO UPDATE SET
           organization_id = excluded.organization_id,
           factory_json = excluded.factory_json,
           updated_at = excluded.updated_at`,
        teamId,
        organizationId,
        factory ? JSON.stringify(factory) : null,
        existing?.created_at != null ? iso(existing.created_at) : now,
        now,
      );
      const row = get("SELECT * FROM team_factory_overrides WHERE team_id = ?", teamId)!;
      const saved = row.factory_json != null ? JSON.parse(String(row.factory_json)) : null;
      return {
        teamId,
        organizationId: String(row.organization_id),
        factory: saved as FactoryConfigRecord | null,
        createdAt: iso(row.created_at),
        updatedAt: iso(row.updated_at),
      };
    },
    async listTeams(organizationId) {
      const rows = organizationId
        ? all("SELECT * FROM teams WHERE organization_id = ? ORDER BY created_at ASC, id ASC", organizationId)
        : all("SELECT * FROM teams ORDER BY created_at ASC, id ASC");
      return rows.map(mapTeam);
    },
    async getTeam(id) {
      const row = get("SELECT * FROM teams WHERE id = ?", id);
      return row ? mapTeam(row) : null;
    },
    async createTeam(input) {
      const id = input.id ?? `team_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
      const createdAt = input.createdAt ?? new Date().toISOString();
      const updatedAt = input.updatedAt ?? createdAt;
      run(
        "INSERT INTO teams (id, name, organization_id, member_count, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)",
        id, input.name, input.organizationId, ms(createdAt), ms(updatedAt),
      );
      return { id, name: input.name, organizationId: input.organizationId, memberCount: 0, createdAt, updatedAt };
    },
    async updateTeam(id, patch) {
      const existing = get("SELECT * FROM teams WHERE id = ?", id);
      if (!existing) return null;
      const sets: string[] = [];
      const params: unknown[] = [];
      if (patch.name !== undefined) { sets.push("name = ?"); params.push(patch.name); }
      sets.push("updated_at = ?");
      params.push(ms(patch.updatedAt));
      run(`UPDATE teams SET ${sets.join(", ")} WHERE id = ?`, ...params, id);
      const row = get("SELECT * FROM teams WHERE id = ?", id);
      return row ? mapTeam(row) : null;
    },
    async deleteTeam(id) {
      return run("DELETE FROM teams WHERE id = ?", id).changes > 0;
    },
    async listTeamMembers(teamId) {
      return all(
        `SELECT tm.*, t.organization_id FROM team_members tm JOIN teams t ON t.id = tm.team_id WHERE tm.team_id = ? ORDER BY tm.created_at ASC, tm.id ASC`,
        teamId,
      ).map(mapTeamMember);
    },
    async getTeamMember(teamId, userId) {
      const row = get(
        `SELECT tm.*, t.organization_id FROM team_members tm JOIN teams t ON t.id = tm.team_id WHERE tm.team_id = ? AND tm.user_id = ?`,
        teamId, userId,
      );
      return row ? mapTeamMember(row) : null;
    },
    async addTeamMember(teamId, userId, role) {
      const existing = get(
        `SELECT tm.*, t.organization_id FROM team_members tm JOIN teams t ON t.id = tm.team_id WHERE tm.team_id = ? AND tm.user_id = ?`,
        teamId, userId,
      );
      if (existing) {
        run("UPDATE team_members SET role = ? WHERE id = ?", role, String(existing.id));
        return mapTeamMember({ ...existing, role });
      }
      const id = `tmm_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
      const now = new Date().toISOString();
      run(
        "INSERT INTO team_members (id, team_id, user_id, role, created_at) VALUES (?, ?, ?, ?, ?)",
        id, teamId, userId, role, ms(now),
      );
      run("UPDATE teams SET member_count = (SELECT COUNT(*) FROM team_members WHERE team_id = ?) WHERE id = ?", teamId, teamId);
      const team = get("SELECT organization_id FROM teams WHERE id = ?", teamId);
      return {
        id, teamId, userId, role, createdAt: now,
        ...(team?.organization_id != null ? { organizationId: String(team.organization_id) } : {}),
      };
    },
    async updateTeamMember(teamId, userId, role) {
      const existing = get(
        `SELECT tm.*, t.organization_id FROM team_members tm JOIN teams t ON t.id = tm.team_id WHERE tm.team_id = ? AND tm.user_id = ?`,
        teamId, userId,
      );
      if (!existing) return null;
      run("UPDATE team_members SET role = ? WHERE id = ?", role, String(existing.id));
      return mapTeamMember({ ...existing, role });
    },
    async removeTeamMember(teamId, userId) {
      const changed = run("DELETE FROM team_members WHERE team_id = ? AND user_id = ?", teamId, userId).changes > 0;
      if (changed) {
        run("UPDATE teams SET member_count = (SELECT COUNT(*) FROM team_members WHERE team_id = ?) WHERE id = ?", teamId, teamId);
      }
      return changed;
    },
    async listTeamMembershipsForUser(userId) {
      return all(
        `SELECT tm.*, t.organization_id FROM team_members tm JOIN teams t ON t.id = tm.team_id WHERE tm.user_id = ? ORDER BY tm.created_at ASC, tm.id ASC`,
        userId,
      ).map(mapTeamMember);
    },
    async listWorkspaceMembers(workspaceId) {
      return all("SELECT * FROM workspace_members WHERE workspace_id = ? ORDER BY created_at ASC, id ASC", workspaceId).map(mapWorkspaceMember);
    },
    async getWorkspaceMember(workspaceId, userId) {
      const row = get("SELECT * FROM workspace_members WHERE workspace_id = ? AND user_id = ?", workspaceId, userId);
      return row ? mapWorkspaceMember(row) : null;
    },
    async addWorkspaceMember(workspaceId, userId, role) {
      const existing = get("SELECT * FROM workspace_members WHERE workspace_id = ? AND user_id = ?", workspaceId, userId);
      if (existing) {
        run("UPDATE workspace_members SET role = ?, updated_at = ? WHERE id = ?", role, new Date().toISOString(), String(existing.id));
        return mapWorkspaceMember({ ...existing, role });
      }
      const id = `wm_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
      const now = new Date().toISOString();
      run(
        "INSERT INTO workspace_members (id, workspace_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        id, workspaceId, userId, role, now, now,
      );
      return { id, workspaceId, userId, role, createdAt: now, updatedAt: now };
    },
    async updateWorkspaceMember(workspaceId, userId, role) {
      const existing = get("SELECT * FROM workspace_members WHERE workspace_id = ? AND user_id = ?", workspaceId, userId);
      if (!existing) return null;
      const now = new Date().toISOString();
      run("UPDATE workspace_members SET role = ?, updated_at = ? WHERE id = ?", role, now, String(existing.id));
      return mapWorkspaceMember({ ...existing, role, updated_at: now });
    },
    async removeWorkspaceMember(workspaceId, userId) {
      return run("DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?", workspaceId, userId).changes > 0;
    },
    async listWorkspaceMembershipsForUser(userId) {
      return all("SELECT * FROM workspace_members WHERE user_id = ? ORDER BY created_at ASC, id ASC", userId).map(mapWorkspaceMember);
    },
    async setRunOwner(runId, ownerUserId) {
      run("UPDATE runs SET owner_user_id = ? WHERE id = ?", ownerUserId, runId);
    },
    async setTaskOwner(taskId, ownerUserId) {
      run("UPDATE tasks SET owner_user_id = ? WHERE id = ?", ownerUserId, taskId);
    },
    async assignUnownedRuns(workspaceId, ownerUserId) {
      return run("UPDATE runs SET workspace_id = ?, owner_user_id = COALESCE(owner_user_id, ?) WHERE workspace_id IS NULL", workspaceId, ownerUserId).changes;
    },
    async assignUnownedTasks(workspaceId, ownerUserId) {
      return run("UPDATE tasks SET workspace_id = ?, owner_user_id = COALESCE(owner_user_id, ?) WHERE workspace_id IS NULL", workspaceId, ownerUserId).changes;
    },
  };
}

export class SqliteStateStore implements StateStore {
  readonly id = "sqlite";
  readonly auth: AuthStore;
  readonly tenancy: TenancyStore;
  private readonly sqlite: Database;
  private readonly db: BunSQLiteDatabase<typeof schema>;

  constructor(dbPath: string = ":memory:") {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.sqlite = new Database(dbPath);
    this.sqlite.exec(SQLITE_DDL);
    this.ensureLegacyColumns();
    this.db = drizzle(this.sqlite, { schema });
    this.auth = createSqliteAuthStore(this.sqlite, this.db);
    this.tenancy = createSqliteTenancyStore(this.sqlite);
  }

  private ensureLegacyColumns(): void {
    const extraColumns: Array<[table: string, columns: Array<[string, string]>]> = [
      ["workspaces", EXTRA_WORKSPACE_COLUMNS],
      ["factory_snapshots", [["files_json", "TEXT"]]],
      ["runs", EXTRA_RUN_COLUMNS],
      ["tasks", EXTRA_TASK_COLUMNS],
      ["gates", [["kind", "TEXT"]]],
      ["benchmark_trials", EXTRA_BENCHMARK_TRIAL_COLUMNS],
      ["workspace_messages", [["user_id", "TEXT"]]],
      ["coordinator_events", [["user_id", "TEXT"]]],
      ["user_questions", [["user_id", "TEXT"]]],
      ["auth_sessions", [["active_organization_id", "TEXT"], ["active_team_id", "TEXT"]]],
      [
        "auth_invitations",
        [
          ["scope", "TEXT NOT NULL DEFAULT 'instance'"],
          ["organization_id", "TEXT"],
          ["team_id", "TEXT"],
          ["workspace_id", "TEXT"],
        ],
      ],
    ];
    for (const [table, columns] of extraColumns) {
      const existing = new Set(
        this.sqlite
          .query<{ name: string }, []>(`PRAGMA table_info(${table})`)
          .all()
          .map((c) => c.name),
      );
      for (const [col, def] of columns) {
        if (!existing.has(col)) {
          this.sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
        }
      }
    }
    this.sqlite.exec(`
      CREATE INDEX IF NOT EXISTS idx_runs_workspace ON runs (workspace_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_tasks_workspace ON tasks (workspace_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_workspace_messages_ws_user_seq ON workspace_messages (workspace_id, user_id, seq);
    `);
  }

  close(): void {
    this.sqlite.close();
  }

  async saveSnapshot(snapshot: FactorySnapshotRecord): Promise<void> {
    this.db
      .insert(schema.factorySnapshots)
      .values({
        id: snapshot.id,
        factoryName: snapshot.factoryName,
        gitSha: snapshot.gitSha ?? null,
        compiledIrJson: JSON.stringify(snapshot.compiledIr),
        filesJson: snapshot.files ? JSON.stringify(snapshot.files) : null,
        createdAt: snapshot.createdAt,
      })
      .onConflictDoNothing()
      .run();
  }

  async getSnapshot(id: string): Promise<FactorySnapshotRecord | null> {
    const row = this.db
      .select()
      .from(schema.factorySnapshots)
      .where(eq(schema.factorySnapshots.id, id))
      .get();
    if (!row) return null;
    return {
      id: row.id,
      factoryName: row.factoryName,
      ...(row.gitSha ? { gitSha: row.gitSha } : {}),
      compiledIr: JSON.parse(row.compiledIrJson) as CompiledFactory,
      ...(row.filesJson ? { files: JSON.parse(row.filesJson) as FactorySourceFile[] } : {}),
      createdAt: row.createdAt,
    };
  }

  async createTask(task: Omit<TaskRecord, "version">): Promise<void> {
    this.db
      .insert(schema.tasks)
      .values({
        id: task.id,
        snapshotId: task.snapshotId,
        workspaceId: task.workspaceId ?? null,
        ownerUserId: task.ownerUserId ?? null,
        triggerSource: task.triggerSource,
        triggerPayloadJson: task.triggerPayload ? JSON.stringify(task.triggerPayload) : null,
        prompt: task.prompt,
        status: task.status,
        scopeStackJson: JSON.stringify(task.scopeStack),
        errorMessage: task.errorMessage ?? null,
        budgetJson: task.budget ? JSON.stringify(task.budget) : null,
        factorySourceJson: task.factorySource ? JSON.stringify(task.factorySource) : null,
        factoryResolutionJson: task.factoryResolution ? JSON.stringify(task.factoryResolution) : null,
        createdAt: task.createdAt,
        updatedAt: task.updatedAt,
      })
      .run();
  }

  async getTask(id: string): Promise<TaskRecord | null> {
    const row = this.db.select().from(schema.tasks).where(eq(schema.tasks.id, id)).get();
    return row ? mapTaskRow(row) : null;
  }

  async listTasks(limit = 50): Promise<TaskRecord[]> {
    const rows = this.db
      .select()
      .from(schema.tasks)
      .orderBy(desc(schema.tasks.createdAt))
      .limit(limit)
      .all();
    return rows.map(mapTaskRow);
  }

  async updateTask(
    id: string,
    patch: Partial<Pick<TaskRecord, "status" | "scopeStack" | "errorMessage" | "updatedAt">>,
  ): Promise<void> {
    this.db.update(schema.tasks).set(toTaskValues(patch)).where(eq(schema.tasks.id, id)).run();
  }

  async claimNextRunnableTask(leaseOwner: string, leaseTtlMs: number): Promise<TaskRecord | null> {
    const nowIso = new Date().toISOString();
    const expiresIso = new Date(Date.now() + leaseTtlMs).toISOString();
    const idleSinceIso = new Date(Date.now() - leaseTtlMs).toISOString();

    const claimTx = this.sqlite.transaction((): TaskRecord | null => {
      const candidate = this.sqlite
        .query<{ id: string }, [string, string, string, string]>(
          `SELECT id FROM tasks
           WHERE (
               status IN ('queued', 'running')
               OR (status = 'waiting_on_gate' AND NOT EXISTS (
                 SELECT 1 FROM gates
                 WHERE gates.task_id = tasks.id AND (gates.status = 'open' OR gates.answered_at > ?)
               ))
             )
             AND (
               lease_expires_at <= ?
               OR (lease_expires_at IS NULL AND updated_at <= ? AND NOT EXISTS (
                 SELECT 1 FROM runs WHERE runs.task_id = tasks.id AND runs.lease_expires_at > ?
               ))
             )
           ORDER BY updated_at ASC
           LIMIT 1`,
        )
        .get(idleSinceIso, nowIso, idleSinceIso, nowIso);

      if (!candidate) return null;

      this.sqlite
        .query(
          `UPDATE tasks
           SET status = 'running', lease_owner = ?, lease_expires_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(leaseOwner, expiresIso, nowIso, candidate.id);

      const row = this.db.select().from(schema.tasks).where(eq(schema.tasks.id, candidate.id)).get();
      return row ? mapTaskRow(row) : null;
    });

    return claimTx.immediate();
  }

  async leaseTask(id: string, leaseOwner: string, leaseTtlMs: number): Promise<boolean> {
    const now = Date.now();
    const res = this.sqlite
      .query(
        `UPDATE tasks
         SET lease_owner = ?, lease_expires_at = ?, status = 'running', updated_at = ?
         WHERE id = ? AND status IN ('queued', 'running')
           AND (lease_expires_at IS NULL OR lease_expires_at <= ?)`,
      )
      .run(
        leaseOwner,
        new Date(now + leaseTtlMs).toISOString(),
        new Date(now).toISOString(),
        id,
        new Date(now).toISOString(),
      );
    return res.changes > 0;
  }

  async renewTaskLease(id: string, leaseOwner: string, leaseTtlMs: number): Promise<boolean> {
    const res = this.sqlite
      .query("UPDATE tasks SET lease_expires_at = ? WHERE id = ? AND lease_owner = ? AND status = 'running'")
      .run(new Date(Date.now() + leaseTtlMs).toISOString(), id, leaseOwner);
    return res.changes > 0;
  }

  async commitTaskStep({ taskId, leaseOwner, version, task, run, gate }: TaskStep): Promise<boolean> {
    return this.sqlite.transaction((): boolean => {
      const moved = this.db
        .update(schema.tasks)
        .set({ version: version + 1 })
        .where(
          and(
            eq(schema.tasks.id, taskId),
            eq(schema.tasks.version, version),
            eq(schema.tasks.leaseOwner, leaseOwner),
          ),
        )
        .returning({ id: schema.tasks.id })
        .get();
      if (!moved) return false;
      if (run) {
        this.insertRun(run.record);
        this.insertRunMessage(run.message);
      }
      if (gate) {
        this.patchRun(gate.runId, { status: "paused_on_gate" });
        this.insertGate(gate);
      }
      const isAnswered = task.status === "waiting_on_gate" && this.sqlite.query(ANSWERED_RUNS).get(taskId);
      this.db
        .update(schema.tasks)
        .set(toTaskValues(isAnswered ? { ...task, status: undefined } : task))
        .where(eq(schema.tasks.id, taskId))
        .run();
      return true;
    }).immediate();
  }

  async stopTask(id: string, stoppedAt: string): Promise<RunRecord[] | null> {
    const ids = this.sqlite.transaction((): string[] | null => {
      const task = this.sqlite
        .query("SELECT id FROM tasks WHERE id = ? AND status IN ('queued', 'running', 'waiting_on_gate')")
        .get(id);
      if (!task) return null;
      const latestRun = this.db
        .select()
        .from(schema.runs)
        .where(eq(schema.runs.taskId, id))
        .orderBy(desc(schema.runs.startedAt))
        .limit(1)
        .get();
      const outcome = latestRun && mapRunRow(latestRun).gitOutcome;
      if (outcome?.pushStarted && !outcome.pushed) return null;

      this.sqlite
        .query(
          `UPDATE tasks
           SET status = 'cancelled', version = version + 1, lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
           WHERE id = ?`,
        )
        .run(stoppedAt, id);
      this.sqlite.query("UPDATE gates SET status = 'expired' WHERE task_id = ? AND status = 'open'").run(id);
      // Its agent had finished, and only the approval was missing.
      this.sqlite
        .query(
          `UPDATE runs SET status = 'succeeded', finished_at = ?, updated_at = ?
           WHERE task_id = ? AND status = 'paused_on_gate'`,
        )
        .run(stoppedAt, stoppedAt, id);
      const stopped = this.sqlite
        .query<{ id: string }, string[]>(
          `${RUN_TREE}
           UPDATE runs
           SET status = CASE status WHEN 'queued' THEN 'cancelled' ELSE 'cancelling' END,
               finished_at = CASE status WHEN 'queued' THEN ? ELSE finished_at END,
               cancel_requested_at = ?, updated_at = ?
           WHERE id IN (SELECT id FROM tree) AND status IN ('queued', 'running')
           RETURNING id`,
        )
        .all(id, stoppedAt, stoppedAt, stoppedAt);
      for (const run of stopped) {
        this.sqlite
          .query(
            `UPDATE run_messages SET status = 'cancelled', finished_at = ?
             WHERE run_id = ? AND status = 'queued'
               AND (SELECT status FROM runs WHERE id = run_id) = 'cancelled'`,
          )
          .run(stoppedAt, run.id);
      }
      return stopped.map((run) => run.id);
    }).immediate();
    if (!ids) return null;
    return Promise.all(ids.map(async (runId) => (await this.getRun(runId))!));
  }

  async retryTask({ taskId, version, scopeStack, budget, retriedAt, reopen = [], waits, push }: TaskRetry): Promise<boolean> {
    return this.sqlite.transaction((): boolean => {
      const moved = this.sqlite
        .query(
          `UPDATE tasks
           SET status = ?, scope_stack_json = ?, budget_json = ?, retried_at = ?, error_message = NULL,
               version = version + 1, lease_owner = NULL, lease_expires_at = ?, updated_at = ?
           WHERE id = ? AND version = ? AND status IN ('failed', 'cancelled', 'waiting_on_gate') AND NOT EXISTS (
             SELECT 1 FROM runs
             WHERE runs.task_id = tasks.id AND runs.status IN ('queued', 'running', 'cancelling')
           )`,
        )
        .run(
          waits ? "waiting_on_gate" : "running",
          JSON.stringify(scopeStack),
          budget ? JSON.stringify(budget) : null,
          retriedAt,
          waits ? null : retriedAt,
          retriedAt,
          taskId,
          version,
        );
      if (moved.changes === 0) return false;
      for (const { gateId, runId } of reopen) {
        this.db.update(schema.gates).set({ status: "open" }).where(eq(schema.gates.id, gateId)).run();
        this.patchRun(runId, { status: "paused_on_gate" });
      }
      if (push) {
        this.patchRun(push.runId, { gitOutcome: push.gitOutcome });
        if (push.requeue) this.resetRun(push.runId);
      }
      return true;
    }).immediate();
  }

  async createSession(session: TaskSessionRecord): Promise<void> {
    this.db
      .insert(schema.taskSessions)
      .values({
        id: session.id,
        taskId: session.taskId,
        workerName: session.workerName,
        isRoot: session.isRoot ? 1 : 0,
        parentSessionId: session.parentSessionId ?? null,
        scopePathJson: JSON.stringify(session.scopePath ?? []),
        primaryRunId: session.primaryRunId ?? null,
        harnessSessionId: session.harnessSessionId ?? null,
        latestSnapshotKey: session.latestSnapshotKey ?? null,
        latestRunId: session.latestRunId ?? null,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
      })
      .run();
  }

  async getSession(id: string): Promise<TaskSessionRecord | null> {
    const row = this.db.select().from(schema.taskSessions).where(eq(schema.taskSessions.id, id)).get();
    return row ? mapTaskSessionRow(row) : null;
  }

  async updateSession(
    id: string,
    patch: Partial<
      Pick<TaskSessionRecord, "harnessSessionId" | "latestSnapshotKey" | "latestRunId" | "primaryRunId" | "updatedAt">
    >,
  ): Promise<TaskSessionRecord | null> {
    const values: Partial<typeof schema.taskSessions.$inferInsert> = {
      updatedAt: patch.updatedAt ?? new Date().toISOString(),
    };
    if (patch.harnessSessionId !== undefined) values.harnessSessionId = patch.harnessSessionId;
    if (patch.latestSnapshotKey !== undefined) values.latestSnapshotKey = patch.latestSnapshotKey;
    if (patch.latestRunId !== undefined) values.latestRunId = patch.latestRunId;
    if (patch.primaryRunId !== undefined) values.primaryRunId = patch.primaryRunId;
    this.db.update(schema.taskSessions).set(values).where(eq(schema.taskSessions.id, id)).run();
    return this.getSession(id);
  }

  async listSessionsForTask(taskId: string): Promise<TaskSessionRecord[]> {
    const rows = this.db
      .select()
      .from(schema.taskSessions)
      .where(eq(schema.taskSessions.taskId, taskId))
      .orderBy(asc(schema.taskSessions.createdAt), asc(schema.taskSessions.id))
      .all();
    return rows.map(mapTaskSessionRow);
  }

  async createRun(run: RunRecord): Promise<void> {
    this.insertRun(run);
  }

  private insertRun(run: RunRecord): void {
    const now = new Date().toISOString();
    this.db
      .insert(schema.runs)
      .values({
        id: run.id,
        taskId: run.taskId ?? null,
        workspaceId: run.workspaceId ?? null,
        ownerUserId: run.ownerUserId ?? null,
        parentRunId: run.parentRunId ?? null,
        sessionId: run.sessionId ?? null,
        scopePathJson: JSON.stringify(run.scopePath ?? []),
        stageName: run.stageName ?? null,
        title: run.title ?? null,
        triggerSource: run.triggerSource ?? (run.taskId ? "blueprint" : "api"),
        externalRef: run.externalRef ?? null,
        factoryName: run.factoryName ?? null,
        factorySnapshotId: run.factorySnapshotId ?? null,
        factorySourceJson: run.factorySource ? JSON.stringify(run.factorySource) : null,
        factoryResolutionJson: run.factoryResolution ? JSON.stringify(run.factoryResolution) : null,
        workerName: run.workerName,
        harnessType: run.harnessType,
        model: run.model ?? null,
        reportedModel: run.reportedModel ?? null,
        reasoningLevel: run.reasoningLevel ?? null,
        runnerName: run.runnerName ?? null,
        harnessSessionId: run.harnessSessionId ?? null,
        sandboxTarget: run.sandboxTarget ?? null,
        repoSpecJson: run.repoSpec ? JSON.stringify(run.repoSpec) : null,
        workspaceSnapshotKey: run.workspaceSnapshotKey ?? null,
        gitOutcomeJson: run.gitOutcome ? JSON.stringify(run.gitOutcome) : null,
        status: run.status,
        inputsJson: run.inputs ? JSON.stringify(run.inputs) : null,
        outputsJson: run.outputs ? JSON.stringify(run.outputs) : null,
        usageJson: run.usage ? JSON.stringify(run.usage) : null,
        leaseOwner: run.leaseOwner ?? null,
        leaseExpiresAt: run.leaseExpiresAt ?? null,
        cancelRequestedAt: run.cancelRequestedAt ?? null,
        errorCode: run.errorCode ?? null,
        errorMessage: run.errorMessage ?? null,
        createdAt: run.createdAt ?? run.startedAt ?? now,
        startedAt: run.startedAt ?? now,
        finishedAt: run.finishedAt ?? null,
        updatedAt: run.updatedAt ?? run.startedAt ?? now,
      })
      .run();
  }

  async getRun(id: string): Promise<RunRecord | null> {
    const row = this.db.select().from(schema.runs).where(eq(schema.runs.id, id)).get();
    return row ? mapRunRow(row) : null;
  }

  async listRuns(filter: RunListFilter = {}): Promise<RunRecord[]> {
    const conditions = [];
    if (filter.status) {
      if (Array.isArray(filter.status)) {
        if (filter.status.length > 0) conditions.push(inArray(schema.runs.status, filter.status));
      } else {
        conditions.push(eq(schema.runs.status, filter.status));
      }
    }
    if (filter.harnessType) conditions.push(eq(schema.runs.harnessType, filter.harnessType));
    if (filter.standaloneOnly) conditions.push(isNull(schema.runs.taskId));
    if (filter.workspaceId) conditions.push(eq(schema.runs.workspaceId, filter.workspaceId));
    if (filter.parentRunId) conditions.push(eq(schema.runs.parentRunId, filter.parentRunId));
    if (filter.externalRef) conditions.push(eq(schema.runs.externalRef, filter.externalRef));

    const query = this.db.select().from(schema.runs);
    const filtered = conditions.length > 0 ? query.where(and(...conditions)) : query;
    const rows = filtered
      .orderBy(desc(schema.runs.updatedAt), desc(schema.runs.startedAt))
      .limit(filter.limit ?? 50)
      .all();
    return rows.map(mapRunRow);
  }

  async updateRun(id: string, patch: Partial<RunRecord>): Promise<void> {
    this.patchRun(id, patch);
  }

  private patchRun(id: string, patch: Partial<RunRecord>): void {
    const values: Partial<typeof schema.runs.$inferInsert> = {
      updatedAt: patch.updatedAt ?? new Date().toISOString(),
    };
    if (patch.title !== undefined) values.title = patch.title;
    if (patch.workspaceId !== undefined) values.workspaceId = patch.workspaceId;
    if (patch.parentRunId !== undefined) values.parentRunId = patch.parentRunId;
    if (patch.sessionId !== undefined) values.sessionId = patch.sessionId;
    if (patch.factorySnapshotId !== undefined) values.factorySnapshotId = patch.factorySnapshotId;
    if (patch.factoryResolution !== undefined) {
      values.factoryResolutionJson = patch.factoryResolution ? JSON.stringify(patch.factoryResolution) : null;
    }
    if (patch.model !== undefined) values.model = patch.model;
    if (patch.reportedModel !== undefined) values.reportedModel = patch.reportedModel;
    if (patch.reasoningLevel !== undefined) values.reasoningLevel = patch.reasoningLevel;
    if (patch.runnerName !== undefined) values.runnerName = patch.runnerName;
    if (patch.harnessSessionId !== undefined) values.harnessSessionId = patch.harnessSessionId;
    if (patch.sandboxTarget !== undefined) values.sandboxTarget = patch.sandboxTarget;
    if (patch.repoSpec !== undefined) values.repoSpecJson = JSON.stringify(patch.repoSpec);
    if (patch.workspaceSnapshotKey !== undefined) values.workspaceSnapshotKey = patch.workspaceSnapshotKey;
    if (patch.gitOutcome !== undefined) values.gitOutcomeJson = JSON.stringify(patch.gitOutcome);
    if (patch.status !== undefined) values.status = patch.status;
    if (patch.inputs !== undefined) values.inputsJson = JSON.stringify(patch.inputs);
    if (patch.outputs !== undefined) values.outputsJson = JSON.stringify(patch.outputs);
    if (patch.usage !== undefined) values.usageJson = JSON.stringify(patch.usage);
    if (patch.leaseOwner !== undefined) values.leaseOwner = patch.leaseOwner;
    if (patch.leaseExpiresAt !== undefined) values.leaseExpiresAt = patch.leaseExpiresAt;
    if (patch.cancelRequestedAt !== undefined) values.cancelRequestedAt = patch.cancelRequestedAt;
    if (patch.errorCode !== undefined) values.errorCode = patch.errorCode;
    if (patch.errorMessage !== undefined) values.errorMessage = patch.errorMessage;
    if (patch.startedAt !== undefined) values.startedAt = patch.startedAt;
    if (patch.finishedAt !== undefined) values.finishedAt = patch.finishedAt;

    if (
      patch.status &&
      patch.status !== "running" &&
      patch.status !== "cancelling"
    ) {
      values.leaseOwner = null;
      values.leaseExpiresAt = null;
    }

    this.db.update(schema.runs).set(values).where(eq(schema.runs.id, id)).run();
  }

  async listRunTree(taskId: string): Promise<RunRecord[]> {
    const ids = this.sqlite
      .query<{ id: string }, [string]>(`${RUN_TREE} SELECT id FROM tree`)
      .all(taskId)
      .map((row) => row.id);
    return this.db.select().from(schema.runs).where(inArray(schema.runs.id, ids)).all().map(mapRunRow);
  }

  async listRunsForTask(taskId: string): Promise<RunRecord[]> {
    const rows = this.db
      .select()
      .from(schema.runs)
      .where(eq(schema.runs.taskId, taskId))
      .orderBy(asc(schema.runs.startedAt))
      .all();
    return rows.map(mapRunRow);
  }

  async claimNextRunnableRun(
    leaseOwner: string,
    leaseTtlMs: number,
    { parentRunIds, exceptRepos = [] }: { parentRunIds?: string[]; exceptRepos?: string[] } = {},
  ): Promise<RunRecord | null> {
    const nowIso = new Date().toISOString();
    const expiresIso = new Date(Date.now() + leaseTtlMs).toISOString();
    const halfLeaseIso = new Date(Date.now() + leaseTtlMs / 2).toISOString();

    const claimTx = this.sqlite.transaction((): RunRecord | null => {
      const queued = this.sqlite
        .query<{ id: string; source: string | null }, string[]>(
          `SELECT id, factory_source_json AS source FROM runs
           WHERE ${RUN_IS_FREE}
             AND status = 'queued'
             AND cancel_requested_at IS NULL
             AND (lease_expires_at IS NULL OR lease_expires_at <= ?)
             AND NOT ${PARENT_MAY_BE_CUT_OFF}
             ${parentRunIds ? `AND parent_run_id IN (${parentRunIds.map(() => "?").join(", ")})` : ""}
           ORDER BY updated_at ASC
           ${exceptRepos.length > 0 ? "" : "LIMIT 1"}`,
        )
        .all(nowIso, halfLeaseIso, ...(parentRunIds ?? []));
      // Not in the query, because SQLite only lowers the case of plain letters.
      const candidate = queued.find(
        ({ source }) => !source || !exceptRepos.includes(getRepoKey(JSON.parse(source))),
      );
      if (!candidate) return null;

      this.sqlite
        .query(
          `UPDATE runs
           SET status = 'running', lease_owner = ?, lease_expires_at = ?, started_at = COALESCE(started_at, ?), updated_at = ?
           WHERE id = ?`,
        )
        .run(leaseOwner, expiresIso, nowIso, nowIso, candidate.id);

      const row = this.db.select().from(schema.runs).where(eq(schema.runs.id, candidate.id)).get();
      return row ? mapRunRow(row) : null;
    });

    return claimTx.immediate();
  }

  async claimRun(id: string, leaseOwner: string, leaseTtlMs: number): Promise<boolean> {
    const now = Date.now();
    const res = this.sqlite
      .query(
        `UPDATE runs
         SET status = 'running', lease_owner = ?, lease_expires_at = ?, updated_at = ?
         WHERE id = ? AND status = 'queued' AND cancel_requested_at IS NULL`,
      )
      .run(leaseOwner, new Date(now + leaseTtlMs).toISOString(), new Date(now).toISOString(), id);
    return res.changes > 0;
  }

  async requeueRun(id: string): Promise<void> {
    this.resetRun(id);
  }

  private resetRun(id: string): void {
    this.db
      .update(schema.runs)
      .set({
        status: "queued",
        leaseOwner: null,
        leaseExpiresAt: null,
        cancelRequestedAt: null,
        errorCode: null,
        errorMessage: null,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(schema.runs.id, id))
      .run();
  }

  async claimCutOffRun(leaseOwner: string, leaseTtlMs: number, runId?: string): Promise<RunRecord | null> {
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const halfLeaseIso = new Date(now + leaseTtlMs / 2).toISOString();
    const idleSinceIso = new Date(now - leaseTtlMs).toISOString();
    // One statement, so no other server can claim the run in between.
    const claimed = this.sqlite
      .query<{ id: string }, string[]>(
        `UPDATE runs
         SET lease_owner = ?, lease_expires_at = ?, finished_at = ?, updated_at = ?
         WHERE id = (
           SELECT id FROM runs
           WHERE ${RUN_IS_FREE}
             AND status IN ('running', 'cancelling')
             AND (lease_expires_at <= ? OR (
               lease_expires_at IS NULL AND updated_at <= ? ${runId ? "" : "AND status = 'cancelling'"}
             ))
             AND (status = 'cancelling' OR NOT ${PARENT_MAY_BE_CUT_OFF})
             ${runId ? "AND id = ?" : ""}
           ORDER BY updated_at ASC
           LIMIT 1
         )
         RETURNING id`,
      )
      .get(
        leaseOwner,
        halfLeaseIso,
        nowIso,
        nowIso,
        nowIso,
        idleSinceIso,
        halfLeaseIso,
        ...(runId ? [runId] : []),
      );
    return claimed ? this.getRun(claimed.id) : null;
  }

  async restartRun(id: string, leaseOwner: string, restartedMessageId?: string): Promise<boolean> {
    const res = this.sqlite
      .query(
        `UPDATE runs
         SET status = 'queued', lease_owner = NULL, lease_expires_at = NULL,
             restarted_message_id = COALESCE(?, restarted_message_id), updated_at = ?
         WHERE id = ? AND lease_owner = ? AND status = 'running' AND cancel_requested_at IS NULL`,
      )
      .run(restartedMessageId ?? null, new Date().toISOString(), id, leaseOwner);
    return res.changes > 0;
  }

  async renewRunLease(runId: string, leaseOwner: string, leaseTtlMs: number): Promise<boolean> {
    const nowIso = new Date().toISOString();
    const expiresIso = new Date(Date.now() + leaseTtlMs).toISOString();
    const res = this.sqlite
      .query(
        `UPDATE runs
         SET lease_expires_at = ?, updated_at = ?
         WHERE id = ? AND lease_owner = ? AND status IN ('running', 'cancelling')`,
      )
      .run(expiresIso, nowIso, runId, leaseOwner);
    return res.changes > 0;
  }

  async requestRunCancel(runId: string, requestedAt: string): Promise<RunRecord | null> {
    const tx = this.sqlite.transaction((): RunRecord | null => {
      const row = this.db.select().from(schema.runs).where(eq(schema.runs.id, runId)).get();
      if (!row) return null;

      if (row.status === "queued") {
        this.sqlite
          .query(
            `UPDATE runs
             SET status = 'cancelled', cancel_requested_at = ?, finished_at = ?, lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
             WHERE id = ?`,
          )
          .run(requestedAt, requestedAt, requestedAt, runId);
      } else if (row.status === "running") {
        this.sqlite
          .query(
            `UPDATE runs
             SET status = 'cancelling', cancel_requested_at = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(requestedAt, requestedAt, runId);
      }

      const updated = this.db.select().from(schema.runs).where(eq(schema.runs.id, runId)).get();
      return updated ? mapRunRow(updated) : null;
    });

    return tx.immediate();
  }

  async appendRunMessage(msg: Omit<RunMessageRecord, "id" | "seq">): Promise<RunMessageRecord> {
    const row = this.db
      .select({ maxSeq: max(schema.runMessages.seq) })
      .from(schema.runMessages)
      .where(eq(schema.runMessages.runId, msg.runId))
      .get();
    const seq = (row?.maxSeq ?? 0) + 1;
    const message = { id: `msg-${randomUUID().slice(0, 8)}`, seq, ...msg };
    this.insertRunMessage(message);
    return message;
  }

  private insertRunMessage(msg: RunMessageRecord): void {
    this.db
      .insert(schema.runMessages)
      .values({
        id: msg.id,
        runId: msg.runId,
        seq: msg.seq,
        role: msg.role,
        author: msg.author ?? null,
        content: msg.content,
        status: msg.status,
        snapshotKey: msg.snapshotKey ?? null,
        createdAt: msg.createdAt,
        startedAt: msg.startedAt ?? null,
        finishedAt: msg.finishedAt ?? null,
      })
      .run();
  }

  async listRunMessages(runId: string): Promise<RunMessageRecord[]> {
    const rows = this.db
      .select()
      .from(schema.runMessages)
      .where(eq(schema.runMessages.runId, runId))
      .orderBy(asc(schema.runMessages.seq))
      .all();
    return rows.map(mapRunMessageRow);
  }

  async updateRunMessage(id: string, patch: Partial<RunMessageRecord>): Promise<void> {
    const values: Partial<typeof schema.runMessages.$inferInsert> = {};
    if (patch.status !== undefined) values.status = patch.status;
    if (patch.snapshotKey !== undefined) values.snapshotKey = patch.snapshotKey;
    if (patch.startedAt !== undefined) values.startedAt = patch.startedAt;
    if (patch.finishedAt !== undefined) values.finishedAt = patch.finishedAt;
    if (Object.keys(values).length === 0) return;

    this.db.update(schema.runMessages).set(values).where(eq(schema.runMessages.id, id)).run();
  }

  async createGate(gate: GateRecord): Promise<void> {
    this.insertGate(gate);
  }

  private insertGate(gate: GateRecord): void {
    this.db
      .insert(schema.gates)
      .values({
        id: gate.id,
        taskId: gate.taskId,
        runId: gate.runId,
        stageName: gate.stageName,
        gateName: gate.gateName,
        kind: gate.kind ?? null,
        prompt: gate.prompt,
        expectedOutputs: gate.expectedOutputs,
        status: gate.status,
        responseAnswer: gate.responseAnswer ?? null,
        responseNote: gate.responseNote ?? null,
        answeredBy: gate.answeredBy ?? null,
        checkpointKey: gate.checkpointKey ?? null,
        createdAt: gate.createdAt,
        answeredAt: gate.answeredAt ?? null,
      })
      .run();
  }

  async getGate(id: string): Promise<GateRecord | null> {
    const row = this.db.select().from(schema.gates).where(eq(schema.gates.id, id)).get();
    return row ? mapGateRow(row) : null;
  }

  async listOpenGates(): Promise<GateRecord[]> {
    const rows = this.db
      .select()
      .from(schema.gates)
      .where(eq(schema.gates.status, "open"))
      .orderBy(asc(schema.gates.createdAt))
      .all();
    return rows.map(mapGateRow);
  }

  async listGatesForTask(taskId: string): Promise<GateRecord[]> {
    const rows = this.db
      .select()
      .from(schema.gates)
      .where(eq(schema.gates.taskId, taskId))
      .orderBy(asc(schema.gates.createdAt))
      .all();
    return rows.map(mapGateRow);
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
    return this.sqlite.transaction((): boolean => {
      const gate = this.db
        .update(schema.gates)
        .set({
          status: "answered",
          responseAnswer: answer.responseAnswer,
          responseNote: answer.responseNote ?? null,
          answeredBy: answer.answeredBy ?? null,
          answeredAt: answer.answeredAt,
        })
        .where(and(eq(schema.gates.id, id), eq(schema.gates.status, "open")))
        .returning({ taskId: schema.gates.taskId })
        .get();
      if (!gate) return false;
      this.db
        .update(schema.tasks)
        .set({ status: "running", updatedAt: answer.answeredAt })
        .where(and(eq(schema.tasks.id, gate.taskId), eq(schema.tasks.status, "waiting_on_gate")))
        .run();
      return true;
    }).immediate();
  }

  async createUserQuestion(question: UserQuestionRecord): Promise<void> {
    this.sqlite
      .query(
        `INSERT INTO user_questions
         (id, run_id, task_id, workspace_id, user_id, questions_json, status, answers_json, answered_by, created_at, answered_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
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
      );
  }

  async getUserQuestion(id: string): Promise<UserQuestionRecord | null> {
    const row = this.sqlite
      .query<Record<string, unknown>, [string]>(
        `SELECT * FROM user_questions WHERE id = ? LIMIT 1`,
      )
      .get(id);
    return row ? mapUserQuestionRow(row) : null;
  }

  async listUserQuestions(filter: {
    runId?: string;
    taskId?: string;
    workspaceId?: string;
    status?: UserQuestionRecord["status"];
  } = {}): Promise<UserQuestionRecord[]> {
    const conds: string[] = [];
    const params: string[] = [];
    if (filter.runId !== undefined) {
      conds.push("run_id = ?");
      params.push(filter.runId);
    }
    if (filter.taskId !== undefined) {
      conds.push("task_id = ?");
      params.push(filter.taskId);
    }
    if (filter.workspaceId !== undefined) {
      conds.push("workspace_id = ?");
      params.push(filter.workspaceId);
    }
    if (filter.status !== undefined) {
      conds.push("status = ?");
      params.push(filter.status);
    }
    const where = conds.length > 0 ? ` WHERE ${conds.join(" AND ")}` : "";
    const rows = this.sqlite
      .query<Record<string, unknown>, string[]>(
        `SELECT * FROM user_questions${where} ORDER BY created_at ASC`,
      )
      .all(...params);
    return rows.map(mapUserQuestionRow);
  }

  async answerUserQuestion(
    id: string,
    answer: { answers: UserQuestionAnswer[]; answeredBy?: string; answeredAt: string },
  ): Promise<boolean> {
    const result = this.sqlite
      .query(
        `UPDATE user_questions
         SET status = 'answered', answers_json = ?, answered_by = ?, answered_at = ?
         WHERE id = ? AND status = 'open'`,
      )
      .run(
        JSON.stringify(answer.answers),
        answer.answeredBy ?? null,
        answer.answeredAt,
        id,
      );
    return result.changes > 0;
  }

  async appendEvent(input: Omit<EventRecord, "id" | "seq">): Promise<EventRecord> {
    const scopeCond = input.taskId
      ? eq(schema.events.taskId, input.taskId)
      : input.runId
        ? eq(schema.events.runId, input.runId)
        : undefined;

    const seqRow = scopeCond
      ? this.db
          .select({ maxSeq: max(schema.events.seq) })
          .from(schema.events)
          .where(scopeCond)
          .get()
      : undefined;
    const seq = (seqRow?.maxSeq ?? 0) + 1;
    const id = randomUUID();

    this.db
      .insert(schema.events)
      .values({
        id,
        taskId: input.taskId ?? null,
        runId: input.runId ?? null,
        stageName: input.stageName ?? null,
        seq,
        kind: input.event.kind,
        payloadJson: JSON.stringify(input.event),
        ts: input.ts,
      })
      .run();

    return {
      id,
      seq,
      ...input,
    };
  }

  async listEvents(filter: {
    taskId?: string;
    runId?: string;
    stageName?: string;
    afterSeq?: number;
  }): Promise<EventRecord[]> {
    const conditions = [];
    if (filter.taskId) conditions.push(eq(schema.events.taskId, filter.taskId));
    if (filter.runId) conditions.push(eq(schema.events.runId, filter.runId));
    if (filter.stageName) conditions.push(eq(schema.events.stageName, filter.stageName));
    if (filter.afterSeq !== undefined) conditions.push(gt(schema.events.seq, filter.afterSeq));

    const query = this.db.select().from(schema.events);
    const filtered = conditions.length > 0 ? query.where(and(...conditions)) : query;
    const rows = filtered.orderBy(asc(schema.events.seq)).all();

    return rows.map((row) => ({
      id: row.id,
      ...(row.taskId ? { taskId: row.taskId } : {}),
      ...(row.runId ? { runId: row.runId } : {}),
      ...(row.stageName ? { stageName: row.stageName } : {}),
      seq: row.seq,
      event: JSON.parse(row.payloadJson) as NormalizedEvent,
      ts: row.ts,
    }));
  }

  async saveScore(score: ScoreRecord): Promise<void> {
    this.db.transaction((tx) => {
      tx.insert(schema.scores)
        .values({
          id: score.id,
          taskId: score.taskId ?? null,
          runId: score.runId ?? null,
          stageName: score.stageName ?? null,
          scorerName: score.scorerName,
          label: score.label,
          score: score.score,
          passed: score.passed ? 1 : 0,
          rationale: score.rationale,
          modelUsed: score.modelUsed ?? null,
          createdAt: score.createdAt,
        })
        .run();
      const { targetId, scorerName } = schema.missingScores;
      tx.delete(schema.missingScores)
        .where(and(eq(targetId, score.runId ?? score.taskId ?? ""), eq(scorerName, score.scorerName)))
        .run();
    });
  }

  async saveMissingScore(missing: MissingScoreRecord): Promise<void> {
    const row = {
      targetId: missing.runId ?? missing.taskId ?? "",
      scorerName: missing.scorerName,
      taskId: missing.taskId ?? null,
      runId: missing.runId ?? null,
      stageName: missing.stageName ?? null,
      model: missing.model ?? null,
      reason: missing.reason,
      createdAt: missing.createdAt,
    };
    const { targetId, scorerName } = schema.missingScores;
    await this.db
      .insert(schema.missingScores)
      .values(row)
      .onConflictDoUpdate({ target: [targetId, scorerName], set: row });
  }

  async listMissingScores(filter: { taskId: string } | { runId: string }): Promise<MissingScoreRecord[]> {
    const { taskId, runId, createdAt } = schema.missingScores;
    const rows = await this.db
      .select()
      .from(schema.missingScores)
      .where("taskId" in filter ? eq(taskId, filter.taskId) : eq(runId, filter.runId))
      .orderBy(asc(createdAt));
    return rows.map((row) => ({
      ...(row.taskId ? { taskId: row.taskId } : {}),
      ...(row.runId ? { runId: row.runId } : {}),
      ...(row.stageName ? { stageName: row.stageName } : {}),
      scorerName: row.scorerName,
      ...(row.model ? { model: row.model } : {}),
      reason: row.reason,
      createdAt: row.createdAt,
    }));
  }

  async listScoresForTask(taskId: string): Promise<ScoreRecord[]> {
    const rows = this.db
      .select()
      .from(schema.scores)
      .where(eq(schema.scores.taskId, taskId))
      .orderBy(asc(schema.scores.createdAt))
      .all();

    return rows.map((row) => ({
      id: row.id,
      ...(row.taskId ? { taskId: row.taskId } : {}),
      ...(row.runId ? { runId: row.runId } : {}),
      ...(row.stageName ? { stageName: row.stageName } : {}),
      scorerName: row.scorerName,
      label: row.label,
      score: row.score,
      passed: row.passed === 1,
      rationale: row.rationale,
      ...(row.modelUsed ? { modelUsed: row.modelUsed } : {}),
      createdAt: row.createdAt,
    }));
  }

  async listScoresForRun(runId: string): Promise<ScoreRecord[]> {
    const rows = this.db
      .select()
      .from(schema.scores)
      .where(eq(schema.scores.runId, runId))
      .orderBy(asc(schema.scores.createdAt))
      .all();

    return rows.map((row) => ({
      id: row.id,
      ...(row.taskId ? { taskId: row.taskId } : {}),
      ...(row.runId ? { runId: row.runId } : {}),
      ...(row.stageName ? { stageName: row.stageName } : {}),
      scorerName: row.scorerName,
      label: row.label,
      score: row.score,
      passed: row.passed === 1,
      rationale: row.rationale,
      ...(row.modelUsed ? { modelUsed: row.modelUsed } : {}),
      createdAt: row.createdAt,
    }));
  }

  async postMailboxMessage(msg: Omit<RunMailboxMessage, "id">): Promise<RunMailboxMessage> {
    const id = `mbx-${randomUUID().slice(0, 8)}`;
    this.db
      .insert(schema.runMailbox)
      .values({
        id,
        fromRunId: msg.fromRunId,
        toRunId: msg.toRunId,
        kind: msg.kind,
        body: msg.body,
        readAt: msg.readAt ?? null,
        createdAt: msg.createdAt,
      })
      .run();
    return { id, ...msg };
  }

  async listMailboxMessages(runId: string): Promise<RunMailboxMessage[]> {
    const rows = this.db
      .select()
      .from(schema.runMailbox)
      .where(or(eq(schema.runMailbox.toRunId, runId), eq(schema.runMailbox.fromRunId, runId)))
      .orderBy(asc(schema.runMailbox.createdAt))
      .all();

    return rows.map((row) => ({
      id: row.id,
      fromRunId: row.fromRunId,
      toRunId: row.toRunId,
      kind: row.kind as RunMailboxKind,
      body: row.body,
      ...(row.readAt ? { readAt: row.readAt } : {}),
      createdAt: row.createdAt,
    }));
  }

  async markMailboxRead(id: string, readAt: string): Promise<void> {
    this.db
      .update(schema.runMailbox)
      .set({ readAt })
      .where(eq(schema.runMailbox.id, id))
      .run();
  }

  async createBenchmarkRun(run: BenchmarkRunRecord): Promise<void> {
    this.db
      .insert(schema.benchmarkRuns)
      .values({
        id: run.id,
        suiteSlug: run.suiteSlug,
        suiteName: run.suiteName,
        factoryName: run.factoryName,
        status: run.status,
        createdAt: run.createdAt,
        finishedAt: run.finishedAt ?? null,
      })
      .run();
  }

  async updateBenchmarkRun(id: string, patch: Partial<BenchmarkRunRecord>): Promise<void> {
    const values: Partial<typeof schema.benchmarkRuns.$inferInsert> = {};
    if (patch.status !== undefined) values.status = patch.status;
    if (patch.finishedAt !== undefined) values.finishedAt = patch.finishedAt;
    if (Object.keys(values).length === 0) return;
    this.db
      .update(schema.benchmarkRuns)
      .set(values)
      .where(eq(schema.benchmarkRuns.id, id))
      .run();
  }

  async getBenchmarkRun(id: string): Promise<BenchmarkRunRecord | null> {
    const row = this.db
      .select()
      .from(schema.benchmarkRuns)
      .where(eq(schema.benchmarkRuns.id, id))
      .get();
    if (!row) return null;
    return {
      id: row.id,
      suiteSlug: row.suiteSlug,
      suiteName: row.suiteName,
      factoryName: row.factoryName,
      status: row.status as BenchmarkRunStatus,
      createdAt: row.createdAt,
      ...(row.finishedAt ? { finishedAt: row.finishedAt } : {}),
    };
  }

  async listBenchmarkRuns(limit = 50): Promise<BenchmarkRunRecord[]> {
    const rows = this.db
      .select()
      .from(schema.benchmarkRuns)
      .orderBy(desc(schema.benchmarkRuns.createdAt))
      .limit(limit)
      .all();
    return rows.map((row) => ({
      id: row.id,
      suiteSlug: row.suiteSlug,
      suiteName: row.suiteName,
      factoryName: row.factoryName,
      status: row.status as BenchmarkRunStatus,
      createdAt: row.createdAt,
      ...(row.finishedAt ? { finishedAt: row.finishedAt } : {}),
    }));
  }

  async saveBenchmarkTrial(trial: BenchmarkTrialRecord): Promise<void> {
    this.db
      .insert(schema.benchmarkTrials)
      .values({
        id: trial.id,
        benchmarkRunId: trial.benchmarkRunId,
        suiteSlug: trial.suiteSlug,
        configName: trial.configName,
        taskSlug: trial.taskSlug,
        runId: trial.runId ?? null,
        status: trial.status,
        score: trial.score ?? 0,
        passed: trial.passed ? 1 : 0,
        isScored: trial.score === null ? 0 : 1,
        rationale: trial.rationale,
        durationMs: trial.durationMs,
        usageJson: trial.usage ? JSON.stringify(trial.usage) : null,
        createdAt: trial.createdAt,
      })
      .run();
  }

  async listBenchmarkTrials(benchmarkRunId: string): Promise<BenchmarkTrialRecord[]> {
    const rows = this.db
      .select()
      .from(schema.benchmarkTrials)
      .where(eq(schema.benchmarkTrials.benchmarkRunId, benchmarkRunId))
      .orderBy(asc(schema.benchmarkTrials.createdAt))
      .all();

    return rows.map((row) => ({
      id: row.id,
      benchmarkRunId: row.benchmarkRunId,
      suiteSlug: row.suiteSlug,
      configName: row.configName,
      taskSlug: row.taskSlug,
      ...(row.runId ? { runId: row.runId } : {}),
      status: row.status as "succeeded" | "failed",
      score: row.isScored ? row.score : null,
      passed: row.isScored ? row.passed === 1 : null,
      rationale: row.rationale,
      durationMs: row.durationMs,
      ...(row.usageJson ? { usage: JSON.parse(row.usageJson) as UsageMetrics } : {}),
      createdAt: row.createdAt,
    }));
  }

  async recordWebhookDelivery(webhookName: string, deliveryId: string): Promise<boolean> {
    const res = this.sqlite
      .query(
        `INSERT OR IGNORE INTO webhook_deliveries (webhook_name, delivery_id, received_at) VALUES (?, ?, ?)`,
      )
      .run(webhookName, deliveryId, new Date().toISOString());
    return res.changes > 0;
  }

  async getSetting(name: string): Promise<string | null> {
    const [row] = await this.db
      .select()
      .from(schema.settings)
      .where(eq(schema.settings.name, name));
    return row?.value ?? null;
  }

  async saveSettingOnce(name: string, value: string): Promise<string> {
    await this.db.insert(schema.settings).values({ name, value }).onConflictDoNothing();
    return (await this.getSetting(name))!;
  }

  async addRepoSpending(repo: string, day: string, costUsd: number): Promise<number> {
    const row = this.sqlite
      .query<{ cost_usd: number }, [string, string, number]>(
        `INSERT INTO repo_spending (repo, day, cost_usd) VALUES (?, ?, ?)
         ON CONFLICT (repo, day) DO UPDATE SET cost_usd = cost_usd + excluded.cost_usd
         RETURNING cost_usd`,
      )
      .get(repo, day, costUsd);
    return row!.cost_usd;
  }

  async addServerModelUsage(
    workId: string,
    { tokens, costUsd }: { tokens: number; costUsd: number },
  ): Promise<{ tokens: number; costUsd: number }> {
    const row = this.sqlite
      .query<{ tokens: number; cost_usd: number }, [string, number, number]>(
        `INSERT INTO server_model_usage (work_id, tokens, cost_usd) VALUES (?, ?, ?)
         ON CONFLICT (work_id) DO UPDATE SET tokens = tokens + excluded.tokens, cost_usd = cost_usd + excluded.cost_usd
         RETURNING tokens, cost_usd`,
      )
      .get(workId, tokens, costUsd);
    return { tokens: row!.tokens, costUsd: row!.cost_usd };
  }

  async listWebhookDeliveries(limit = 50): Promise<WebhookDeliveryRecord[]> {
    const rows = this.db
      .select()
      .from(schema.webhookDeliveries)
      .orderBy(desc(schema.webhookDeliveries.receivedAt))
      .limit(limit)
      .all();
    return rows.map((row) => ({
      webhookName: row.webhookName,
      deliveryId: row.deliveryId,
      receivedAt: row.receivedAt,
    }));
  }

  async createWorkspace(
    workspace: Omit<WorkspaceRecord, "version" | "wakeCountWindow" | "kind"> & { wakeCountWindow?: number; kind?: WorkspaceKind },
  ): Promise<WorkspaceRecord> {
    const createdAt = normalizeIso(workspace.createdAt);
    const updatedAt = normalizeIso(workspace.updatedAt);
    this.db
      .insert(schema.workspaces)
      .values({
        id: workspace.id,
        name: workspace.name,
        organizationId: workspace.organizationId ?? null,
        teamId: workspace.teamId ?? null,
        ownerUserId: workspace.ownerUserId ?? null,
        kind: workspace.kind ?? "shared",
        goal: workspace.goal ?? null,
        instructions: workspace.instructions ?? null,
        factoryChoice: workspace.factoryChoice ?? "auto",
        factoryName: workspace.factoryName ?? null,
        factorySourceJson: workspace.factorySource ? JSON.stringify(workspace.factorySource) : null,
        reposJson: JSON.stringify(workspace.repos ?? []),
        status: workspace.status ?? "active",
        version: 0,
        leaseOwner: workspace.leaseOwner ?? null,
        leaseExpiresAt: workspace.leaseExpiresAt ? normalizeIso(workspace.leaseExpiresAt) : null,
        lastWakeAt: workspace.lastWakeAt ? normalizeIso(workspace.lastWakeAt) : null,
        wakeCountWindow: workspace.wakeCountWindow ?? 0,
        wakeWindowStartedAt: workspace.wakeWindowStartedAt
          ? normalizeIso(workspace.wakeWindowStartedAt)
          : null,
        sessionSummary: workspace.sessionSummary ?? null,
        createdAt,
        updatedAt,
      })
      .run();
    const saved = this.db
      .select()
      .from(schema.workspaces)
      .where(eq(schema.workspaces.id, workspace.id))
      .get();
    return mapWorkspaceRow(saved!);
  }

  async getWorkspace(id: string): Promise<WorkspaceRecord | null> {
    const row = this.db
      .select()
      .from(schema.workspaces)
      .where(eq(schema.workspaces.id, id))
      .get();
    return row ? mapWorkspaceRow(row) : null;
  }

  async listWorkspaces(filter: WorkspaceListFilter = {}): Promise<WorkspaceRecord[]> {
    const conditions = [];
    if (filter.status) {
      if (Array.isArray(filter.status)) {
        if (filter.status.length > 0) conditions.push(inArray(schema.workspaces.status, filter.status));
      } else {
        conditions.push(eq(schema.workspaces.status, filter.status));
      }
    }
    if (filter.kind) conditions.push(eq(schema.workspaces.kind, filter.kind));
    if (filter.organizationId) conditions.push(eq(schema.workspaces.organizationId, filter.organizationId));
    if (filter.teamId) conditions.push(eq(schema.workspaces.teamId, filter.teamId));
    if (filter.ownerUserId) conditions.push(eq(schema.workspaces.ownerUserId, filter.ownerUserId));
    const query = this.db.select().from(schema.workspaces);
    const filtered = conditions.length > 0 ? query.where(and(...conditions)) : query;
    const rows = filtered
      .orderBy(desc(schema.workspaces.updatedAt), desc(schema.workspaces.createdAt))
      .limit(clampLimit(filter.limit, 50, 200))
      .all();
    return rows.map(mapWorkspaceRow);
  }

  async deleteWorkspace(id: string): Promise<boolean> {
    return this.sqlite.query("DELETE FROM workspaces WHERE id = ?").run(id).changes > 0;
  }

  async updateWorkspace(
    id: string,
    patch: WorkspaceUpdatePatch,
    expectedVersion?: number,
  ): Promise<WorkspaceRecord | null> {
    const nowIso = normalizeIso(patch.updatedAt ?? new Date().toISOString());
    const tx = this.sqlite.transaction((): WorkspaceRecord | null => {
      const sets: string[] = ["version = version + 1", "updated_at = ?"];
      const params: Array<string | number | null> = [nowIso];

      if (patch.name !== undefined) {
        sets.push("name = ?");
        params.push(patch.name);
      }
      if (patch.organizationId !== undefined) {
        sets.push("organization_id = ?");
        params.push(patch.organizationId);
      }
      if (patch.teamId !== undefined) {
        sets.push("team_id = ?");
        params.push(patch.teamId);
      }
      if (patch.ownerUserId !== undefined) {
        sets.push("owner_user_id = ?");
        params.push(patch.ownerUserId);
      }
      if (patch.kind !== undefined) {
        sets.push("kind = ?");
        params.push(patch.kind);
      }
      if (patch.goal !== undefined) {
        sets.push("goal = ?");
        params.push(patch.goal);
      }
      if (patch.instructions !== undefined) {
        sets.push("instructions = ?");
        params.push(patch.instructions);
      }
      if (patch.factoryChoice !== undefined) {
        sets.push("factory_choice = ?");
        params.push(patch.factoryChoice);
      }
      if (patch.factoryName !== undefined) {
        sets.push("factory_name = ?");
        params.push(patch.factoryName);
      }
      if (patch.factorySource !== undefined) {
        sets.push("factory_source_json = ?");
        params.push(patch.factorySource ? JSON.stringify(patch.factorySource) : null);
      }
      if (patch.repos !== undefined) {
        sets.push("repos_json = ?");
        params.push(JSON.stringify(patch.repos));
      }
      if (patch.status !== undefined) {
        sets.push("status = ?");
        params.push(patch.status);
        if (patch.status !== "active") {
          sets.push("lease_owner = NULL", "lease_expires_at = NULL");
        }
      }
      if (patch.sessionSummary !== undefined) {
        sets.push("session_summary = ?");
        params.push(patch.sessionSummary);
      }
      if (patch.lastWakeAt !== undefined) {
        sets.push("last_wake_at = ?");
        params.push(patch.lastWakeAt ? normalizeIso(patch.lastWakeAt) : null);
      }
      if (patch.wakeCountWindow !== undefined) {
        sets.push("wake_count_window = ?");
        params.push(patch.wakeCountWindow);
      }
      if (patch.wakeWindowStartedAt !== undefined) {
        sets.push("wake_window_started_at = ?");
        params.push(patch.wakeWindowStartedAt ? normalizeIso(patch.wakeWindowStartedAt) : null);
      }

      const where = expectedVersion !== undefined ? "WHERE id = ? AND version = ?" : "WHERE id = ?";
      params.push(id);
      if (expectedVersion !== undefined) params.push(expectedVersion);

      const res = this.sqlite.query(`UPDATE workspaces SET ${sets.join(", ")} ${where}`).run(...params);
      if (res.changes === 0) return null;

      const row = this.db.select().from(schema.workspaces).where(eq(schema.workspaces.id, id)).get();
      return row ? mapWorkspaceRow(row) : null;
    });
    return tx.immediate();
  }

  async appendWorkspaceMessage(
    msg: Omit<WorkspaceMessageRecord, "id" | "seq"> & { id?: string },
  ): Promise<WorkspaceMessageRecord> {
    const id = msg.id ?? `wmsg-${randomUUID().slice(0, 8)}`;
    const createdAt = normalizeIso(msg.createdAt);
    const tx = this.sqlite.transaction((): WorkspaceMessageRecord => {
      const latest = this.sqlite
        .query<{ max_seq: number | null }, [string]>(
          `SELECT MAX(seq) AS max_seq FROM workspace_messages WHERE workspace_id = ?`,
        )
        .get(msg.workspaceId);
      const seq = (latest?.max_seq ?? 0) + 1;

      this.db
        .insert(schema.workspaceMessages)
        .values({
          id,
          workspaceId: msg.workspaceId,
          seq,
          role: msg.role,
          content: msg.content,
          userId: msg.userId ?? null,
          toolCallsJson: msg.toolCalls ? JSON.stringify(msg.toolCalls) : null,
          triggerEventIdsJson: msg.triggerEventIds ? JSON.stringify(msg.triggerEventIds) : null,
          usageJson: msg.usage ? JSON.stringify(msg.usage) : null,
          createdAt,
        })
        .run();

      return {
        id,
        workspaceId: msg.workspaceId,
        seq,
        role: msg.role,
        content: msg.content,
        ...(msg.userId ? { userId: msg.userId } : {}),
        ...(msg.toolCalls ? { toolCalls: msg.toolCalls } : {}),
        ...(msg.triggerEventIds ? { triggerEventIds: msg.triggerEventIds } : {}),
        ...(msg.usage ? { usage: msg.usage } : {}),
        createdAt,
      };
    });
    return tx.immediate();
  }

  async listWorkspaceMessages(
    workspaceId: string,
    options: { limit?: number; afterSeq?: number; userId?: string } = {},
  ): Promise<WorkspaceMessageRecord[]> {
    const limit = clampLimit(options.limit, 100, 200);
    const filters = [eq(schema.workspaceMessages.workspaceId, workspaceId)];
    if (options.userId !== undefined) {
      filters.push(eq(schema.workspaceMessages.userId, options.userId));
    }
    if (options.afterSeq !== undefined) {
      filters.push(gt(schema.workspaceMessages.seq, options.afterSeq));
      const rows = this.db
        .select()
        .from(schema.workspaceMessages)
        .where(and(...filters))
        .orderBy(asc(schema.workspaceMessages.seq))
        .limit(limit)
        .all();
      return rows.map(mapWorkspaceMessageRow);
    }

    const rows = this.db
      .select()
      .from(schema.workspaceMessages)
      .where(and(...filters))
      .orderBy(desc(schema.workspaceMessages.seq))
      .limit(limit)
      .all();
    rows.reverse();
    return rows.map(mapWorkspaceMessageRow);
  }

  async getWorkspaceUserContext(
    workspaceId: string,
    userId: string,
  ): Promise<WorkspaceUserContextRecord | null> {
    const row = this.sqlite
      .query<Record<string, unknown>, [string, string]>(
        "SELECT * FROM workspace_user_context WHERE workspace_id = ? AND user_id = ?",
      )
      .get(workspaceId, userId);
    return row ? mapWorkspaceUserContextRow(row) : null;
  }

  async saveWorkspaceUserContext(
    workspaceId: string,
    userId: string,
    patch: WorkspaceUserContextPatch,
  ): Promise<WorkspaceUserContextRecord> {
    const existing = await this.getWorkspaceUserContext(workspaceId, userId);
    const now = new Date().toISOString();
    const preferences = {
      ...(existing?.preferences ?? {}),
      ...(patch.preferences ?? {}),
    };
    const sessionSummary =
      patch.sessionSummary !== undefined
        ? patch.sessionSummary
        : (existing?.sessionSummary ?? null);
    this.sqlite
      .query(
        `INSERT INTO workspace_user_context
         (workspace_id, user_id, preferences_json, session_summary, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id, user_id) DO UPDATE SET
           preferences_json = excluded.preferences_json,
           session_summary = excluded.session_summary,
           updated_at = excluded.updated_at`,
      )
      .run(
        workspaceId,
        userId,
        JSON.stringify(preferences),
        sessionSummary,
        existing?.createdAt ?? now,
        now,
      );
    return {
      workspaceId,
      userId,
      preferences,
      ...(sessionSummary ? { sessionSummary } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
  }

  async assignWorkspacePrivateDataToUser(workspaceId: string, userId: string): Promise<void> {
    this.sqlite
      .query("UPDATE workspace_messages SET user_id = ? WHERE workspace_id = ? AND user_id IS NULL")
      .run(userId, workspaceId);
    this.sqlite
      .query("UPDATE coordinator_events SET user_id = ? WHERE workspace_id = ? AND user_id IS NULL")
      .run(userId, workspaceId);
    const workspace = this.sqlite
      .query<{ session_summary: string | null }, [string]>(
        "SELECT session_summary FROM workspaces WHERE id = ?",
      )
      .get(workspaceId);
    if (workspace?.session_summary) {
      const existing = await this.getWorkspaceUserContext(workspaceId, userId);
      await this.saveWorkspaceUserContext(workspaceId, userId, {
        sessionSummary: existing?.sessionSummary ?? workspace.session_summary,
      });
      this.sqlite
        .query("UPDATE workspaces SET session_summary = NULL WHERE id = ?")
        .run(workspaceId);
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
    const createdAt = normalizeIso(event.createdAt);
    const availableAt = normalizeIso(event.availableAt ?? createdAt);
    const dedupeKey = event.dedupeKey && event.dedupeKey.length > 0 ? event.dedupeKey : null;
    const payloadJson = JSON.stringify(event.payload ?? {});

    const res = this.sqlite
      .query(
        `INSERT INTO coordinator_events
           (id, workspace_id, kind, dedupe_key, user_id, payload_json, status, attempts, available_at, error_message, created_at, processed_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, NULL)
         ON CONFLICT (workspace_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING`,
      )
      .run(
        id,
        event.workspaceId,
        event.kind,
        dedupeKey,
        event.userId ?? null,
        payloadJson,
        availableAt,
        event.errorMessage ?? null,
        createdAt,
      );

    if (res.changes === 0) return null;

    return {
      id,
      workspaceId: event.workspaceId,
      kind: event.kind,
      ...(dedupeKey ? { dedupeKey } : {}),
      ...(event.userId ? { userId: event.userId } : {}),
      payload: event.payload ?? {},
      status: "pending",
      attempts: 0,
      availableAt,
      ...(event.errorMessage ? { errorMessage: event.errorMessage } : {}),
      createdAt,
    };
  }

  async listCoordinatorEvents(
    workspaceId: string,
    options: { status?: CoordinatorEventStatus | CoordinatorEventStatus[]; limit?: number } = {},
  ): Promise<CoordinatorEventRecord[]> {
    const conditions = [eq(schema.coordinatorEvents.workspaceId, workspaceId)];
    if (options.status) {
      if (Array.isArray(options.status)) {
        if (options.status.length > 0) {
          conditions.push(inArray(schema.coordinatorEvents.status, options.status));
        }
      } else {
        conditions.push(eq(schema.coordinatorEvents.status, options.status));
      }
    }
    const rows = this.db
      .select()
      .from(schema.coordinatorEvents)
      .where(and(...conditions))
      .orderBy(asc(schema.coordinatorEvents.availableAt), asc(schema.coordinatorEvents.createdAt))
      .limit(clampLimit(options.limit, 50, 200))
      .all();
    return rows.map(mapCoordinatorEventRow);
  }

  async claimNextCoordinatorBatch(
    leaseOwner: string,
    leaseTtlMs: number,
    options: { nowIso?: string; maxEvents?: number } = {},
  ): Promise<CoordinatorEventBatch | null> {
    const nowMs = options.nowIso ? Date.parse(options.nowIso) : Date.now();
    const nowIso = new Date(Number.isNaN(nowMs) ? Date.now() : nowMs).toISOString();
    const expiresIso = new Date((Number.isNaN(nowMs) ? Date.now() : nowMs) + leaseTtlMs).toISOString();
    const maxEvents = clampLimit(options.maxEvents, 100, 200);

    const tx = this.sqlite.transaction((): CoordinatorEventBatch | null => {
      const candidate = this.sqlite
        .query<{ id: string }, [string, string, string]>(
          `SELECT w.id FROM workspaces w
           WHERE w.status = 'active'
             AND (w.lease_expires_at IS NULL OR w.lease_expires_at <= ?)
             AND EXISTS (
               SELECT 1 FROM coordinator_events e
               WHERE e.workspace_id = w.id
                 AND (
                   (e.status = 'pending' AND e.available_at <= ?)
                   OR (e.status = 'processing' AND w.lease_expires_at IS NOT NULL AND w.lease_expires_at <= ?)
                 )
             )
           ORDER BY w.updated_at ASC
           LIMIT 1`,
        )
        .get(nowIso, nowIso, nowIso);

      if (!candidate) return null;

      const eventIds = this.sqlite
        .query<{ id: string }, [string, string, number]>(
          `SELECT id FROM coordinator_events
           WHERE workspace_id = ?
             AND ((status = 'pending' AND available_at <= ?) OR status = 'processing')
           ORDER BY available_at ASC, created_at ASC, id ASC
           LIMIT ?`,
        )
        .all(candidate.id, nowIso, maxEvents)
        .map((r) => r.id);

      if (eventIds.length === 0) return null;

      this.sqlite
        .query(
          `UPDATE workspaces
           SET lease_owner = ?, lease_expires_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(leaseOwner, expiresIso, nowIso, candidate.id);

      const placeholders = eventIds.map(() => "?").join(", ");
      this.sqlite
        .query(
          `UPDATE coordinator_events
           SET status = 'processing', attempts = attempts + 1
           WHERE id IN (${placeholders})`,
        )
        .run(...eventIds);

      const wsRow = this.db
        .select()
        .from(schema.workspaces)
        .where(eq(schema.workspaces.id, candidate.id))
        .get();
      if (!wsRow) return null;

      const eventRows = this.db
        .select()
        .from(schema.coordinatorEvents)
        .where(inArray(schema.coordinatorEvents.id, eventIds))
        .orderBy(
          asc(schema.coordinatorEvents.availableAt),
          asc(schema.coordinatorEvents.createdAt),
          asc(schema.coordinatorEvents.id),
        )
        .all();

      return {
        workspace: mapWorkspaceRow(wsRow),
        events: eventRows.map(mapCoordinatorEventRow),
      };
    });

    return tx.immediate();
  }

  async completeCoordinatorEvents(
    eventIds: string[],
    outcome:
      | { status: "done"; processedAt?: string }
      | { status: "failed"; errorMessage: string; retryAt?: string; processedAt?: string },
  ): Promise<void> {
    if (eventIds.length === 0) return;
    const nowIso = normalizeIso(outcome.processedAt ?? new Date().toISOString());
    const placeholders = eventIds.map(() => "?").join(", ");

    if (outcome.status === "done") {
      this.sqlite
        .query(
          `UPDATE coordinator_events
           SET status = 'done', error_message = NULL, processed_at = ?
           WHERE id IN (${placeholders})`,
        )
        .run(nowIso, ...eventIds);
      return;
    }

    if (outcome.retryAt) {
      this.sqlite
        .query(
          `UPDATE coordinator_events
           SET status = 'pending', error_message = ?, available_at = ?, processed_at = NULL
           WHERE id IN (${placeholders})`,
        )
        .run(outcome.errorMessage, normalizeIso(outcome.retryAt), ...eventIds);
      return;
    }

    this.sqlite
      .query(
        `UPDATE coordinator_events
         SET status = 'failed', error_message = ?, processed_at = ?
         WHERE id IN (${placeholders})`,
      )
      .run(outcome.errorMessage, nowIso, ...eventIds);
  }

  async renewWorkspaceLease(
    workspaceId: string,
    leaseOwner: string,
    leaseTtlMs: number,
  ): Promise<boolean> {
    const now = Date.now();
    const res = this.sqlite
      .query(
        `UPDATE workspaces
         SET lease_expires_at = ?, updated_at = ?
         WHERE id = ? AND status = 'active' AND lease_owner = ?`,
      )
      .run(new Date(now + leaseTtlMs).toISOString(), new Date(now).toISOString(), workspaceId, leaseOwner);
    return res.changes > 0;
  }

  async releaseWorkspaceLease(workspaceId: string, leaseOwner: string): Promise<boolean> {
    const res = this.sqlite
      .query(
        `UPDATE workspaces
         SET lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
         WHERE id = ? AND lease_owner = ?`,
      )
      .run(new Date().toISOString(), workspaceId, leaseOwner);
    return res.changes > 0;
  }

  async attachRunToWorkspace(runId: string, workspaceId: string | null): Promise<RunRecord | null> {
    const res = this.sqlite
      .query(`UPDATE runs SET workspace_id = ?, updated_at = ? WHERE id = ?`)
      .run(workspaceId, new Date().toISOString(), runId);
    if (res.changes === 0) return null;
    const row = this.db.select().from(schema.runs).where(eq(schema.runs.id, runId)).get();
    return row ? mapRunRow(row) : null;
  }

  async attachTaskToWorkspace(taskId: string, workspaceId: string | null): Promise<TaskRecord | null> {
    const res = this.sqlite
      .query(`UPDATE tasks SET workspace_id = ?, updated_at = ? WHERE id = ?`)
      .run(workspaceId, new Date().toISOString(), taskId);
    if (res.changes === 0) return null;
    const row = this.db.select().from(schema.tasks).where(eq(schema.tasks.id, taskId)).get();
    return row ? mapTaskRow(row) : null;
  }

  async listTasksForWorkspace(workspaceId: string, limit = 50): Promise<TaskRecord[]> {
    const rows = this.db
      .select()
      .from(schema.tasks)
      .where(eq(schema.tasks.workspaceId, workspaceId))
      .orderBy(desc(schema.tasks.updatedAt))
      .limit(clampLimit(limit, 50, 200))
      .all();
    return rows.map(mapTaskRow);
  }

  async createProjectTask(input: ProjectTaskCreateInput): Promise<ProjectTaskRecord> {
    const id = input.id ?? `ptask-${randomUUID().slice(0, 8)}`;
    const createdAt = normalizeIso(input.createdAt);
    const updatedAt = normalizeIso(input.updatedAt ?? createdAt);
    const status: ProjectTaskStatus = input.status ?? "queued";
    const priority: ProjectTaskPriority = input.priority ?? "medium";
    const tags = input.tags ?? [];
    const linkedRunIds = input.linkedRunIds ?? [];
    const linkedTaskIds = input.linkedTaskIds ?? [];
    const prRefs = input.prRefs ?? [];

    const tx = this.sqlite.transaction((): ProjectTaskRecord => {
      const seqRow = this.sqlite
        .query<{ next_task_seq: number }, [string]>(
          `UPDATE workspaces SET next_task_seq = next_task_seq + 1 WHERE id = ? RETURNING next_task_seq`,
        )
        .get(input.workspaceId);
      if (!seqRow) {
        throw new Error(`Workspace '${input.workspaceId}' not found.`);
      }
      const taskKey = `DF-${seqRow.next_task_seq - 1}`;

      this.db
        .insert(schema.projectTasks)
        .values({
          id,
          workspaceId: input.workspaceId,
          taskKey,
          parentTaskId: input.parentTaskId ?? null,
          title: input.title,
          description: input.description ?? null,
          status,
          priority,
          tagsJson: JSON.stringify(tags),
          notes: input.notes ?? null,
          linkedRunIdsJson: JSON.stringify(linkedRunIds),
          linkedTaskIdsJson: JSON.stringify(linkedTaskIds),
          prRefsJson: JSON.stringify(prRefs),
          version: 0,
          createdAt,
          updatedAt,
        })
        .run();

      const saved = this.db
        .select()
        .from(schema.projectTasks)
        .where(eq(schema.projectTasks.id, id))
        .get();
      return mapProjectTaskRow(saved!);
    });
    return tx.immediate();
  }

  async getProjectTask(
    workspaceId: string,
    taskIdOrKey: string,
  ): Promise<ProjectTaskRecord | null> {
    const row = this.sqlite
      .query<Record<string, unknown>, [string, string, string]>(
        `SELECT * FROM project_tasks WHERE workspace_id = ? AND (id = ? OR task_key = ?) LIMIT 1`,
      )
      .get(workspaceId, taskIdOrKey, taskIdOrKey);
    return row ? mapRawProjectTaskRow(row) : null;
  }

  async listProjectTasks(
    workspaceId: string,
    filter: ProjectTaskListFilter = {},
  ): Promise<ProjectTaskRecord[]> {
    const conds: string[] = ["workspace_id = ?"];
    const params: Array<string | number> = [workspaceId];

    if (filter.status !== undefined) {
      if (Array.isArray(filter.status)) {
        if (filter.status.length > 0) {
          const placeholders = filter.status.map(() => "?").join(", ");
          conds.push(`status IN (${placeholders})`);
          params.push(...filter.status);
        }
      } else {
        conds.push("status = ?");
        params.push(filter.status);
      }
    }

    if (filter.parentTaskId !== undefined) {
      if (filter.parentTaskId === null) {
        conds.push("parent_task_id IS NULL");
      } else {
        conds.push("parent_task_id = ?");
        params.push(filter.parentTaskId);
      }
    }

    if (filter.tag !== undefined && filter.tag.length > 0) {
      conds.push("EXISTS (SELECT 1 FROM json_each(tags_json) WHERE value = ?)");
      params.push(filter.tag);
    }

    const limit = clampLimit(filter.limit, 50, 200);
    params.push(limit);

    const rows = this.sqlite
      .query<Record<string, unknown>, Array<string | number>>(
        `SELECT * FROM project_tasks
         WHERE ${conds.join(" AND ")}
         ORDER BY updated_at DESC, created_at DESC, id DESC
         LIMIT ?`,
      )
      .all(...params);
    return rows.map(mapRawProjectTaskRow);
  }

  async updateProjectTask(
    workspaceId: string,
    taskIdOrKey: string,
    patch: ProjectTaskUpdatePatch,
    expectedVersion?: number,
  ): Promise<ProjectTaskRecord | null> {
    const nowIso = normalizeIso(patch.updatedAt ?? new Date().toISOString());
    const tx = this.sqlite.transaction((): ProjectTaskRecord | null => {
      const currentRow = this.sqlite
        .query<Record<string, unknown>, [string, string, string]>(
          `SELECT * FROM project_tasks WHERE workspace_id = ? AND (id = ? OR task_key = ?) LIMIT 1`,
        )
        .get(workspaceId, taskIdOrKey, taskIdOrKey);
      if (!currentRow) return null;

      const current = mapRawProjectTaskRow(currentRow);
      if (expectedVersion !== undefined && current.version !== expectedVersion) {
        throw new VersionConflictError({
          code: "PROJECT_TASK_VERSION_CONFLICT",
          entityId: current.id,
          expectedVersion,
          currentVersion: current.version,
          message: `Project task '${current.taskKey}' version conflict: expected ${expectedVersion}, current is ${current.version}.`,
        });
      }

      const sets: string[] = ["version = version + 1", "updated_at = ?"];
      const params: Array<string | number | null> = [nowIso];

      if (patch.parentTaskId !== undefined) {
        sets.push("parent_task_id = ?");
        params.push(patch.parentTaskId);
      }
      if (patch.title !== undefined) {
        sets.push("title = ?");
        params.push(patch.title);
      }
      if (patch.description !== undefined) {
        sets.push("description = ?");
        params.push(patch.description);
      }
      if (patch.status !== undefined) {
        sets.push("status = ?");
        params.push(patch.status);
      }
      if (patch.priority !== undefined) {
        sets.push("priority = ?");
        params.push(patch.priority);
      }
      if (patch.tags !== undefined) {
        sets.push("tags_json = ?");
        params.push(JSON.stringify(patch.tags));
      }
      if (patch.notes !== undefined) {
        sets.push("notes = ?");
        params.push(patch.notes);
      }
      if (patch.linkedRunIds !== undefined) {
        sets.push("linked_run_ids_json = ?");
        params.push(JSON.stringify(patch.linkedRunIds));
      }
      if (patch.linkedTaskIds !== undefined) {
        sets.push("linked_task_ids_json = ?");
        params.push(JSON.stringify(patch.linkedTaskIds));
      }
      if (patch.prRefs !== undefined) {
        sets.push("pr_refs_json = ?");
        params.push(JSON.stringify(patch.prRefs));
      }

      params.push(current.id, workspaceId);
      this.sqlite
        .query(`UPDATE project_tasks SET ${sets.join(", ")} WHERE id = ? AND workspace_id = ?`)
        .run(...params);

      const updated = this.db
        .select()
        .from(schema.projectTasks)
        .where(eq(schema.projectTasks.id, current.id))
        .get();
      return updated ? mapProjectTaskRow(updated) : null;
    });
    return tx.immediate();
  }

  async deleteProjectTask(
    workspaceId: string,
    taskIdOrKey: string,
    expectedVersion?: number,
  ): Promise<boolean> {
    const tx = this.sqlite.transaction((): boolean => {
      const currentRow = this.sqlite
        .query<Record<string, unknown>, [string, string, string]>(
          `SELECT * FROM project_tasks WHERE workspace_id = ? AND (id = ? OR task_key = ?) LIMIT 1`,
        )
        .get(workspaceId, taskIdOrKey, taskIdOrKey);
      if (!currentRow) return false;

      const current = mapRawProjectTaskRow(currentRow);
      if (expectedVersion !== undefined && current.version !== expectedVersion) {
        throw new VersionConflictError({
          code: "PROJECT_TASK_VERSION_CONFLICT",
          entityId: current.id,
          expectedVersion,
          currentVersion: current.version,
          message: `Project task '${current.taskKey}' version conflict: expected ${expectedVersion}, current is ${current.version}.`,
        });
      }

      const res = this.sqlite
        .query(`DELETE FROM project_tasks WHERE id = ? AND workspace_id = ?`)
        .run(current.id, workspaceId);
      return res.changes > 0;
    });
    return tx.immediate();
  }

  async upsertProjectDocument(
    input: ProjectDocumentUpsertInput,
  ): Promise<{
    document: ProjectDocumentRecord;
    revision: ProjectDocumentRevisionRecord;
    created: boolean;
  }> {
    const nowIso = normalizeIso(input.nowIso ?? new Date().toISOString());
    const tx = this.sqlite.transaction(() => {
      const ws = this.sqlite
        .query<{ id: string }, [string]>(`SELECT id FROM workspaces WHERE id = ? LIMIT 1`)
        .get(input.workspaceId);
      if (!ws) {
        throw new Error(`Workspace '${input.workspaceId}' not found.`);
      }

      const existingRow = this.sqlite
        .query<Record<string, unknown>, [string, string]>(
          `SELECT * FROM project_documents WHERE workspace_id = ? AND path = ? LIMIT 1`,
        )
        .get(input.workspaceId, input.path);

      if (!existingRow) {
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
        this.db
          .insert(schema.projectDocuments)
          .values({
            id: docId,
            workspaceId: input.workspaceId,
            path: input.path,
            contentType: input.contentType,
            blobKey: input.blobKey,
            sizeBytes: input.sizeBytes,
            version: 1,
            etag: input.etag,
            authorKind: input.authorKind,
            authorRunId: input.authorRunId ?? null,
            createdAt: nowIso,
            updatedAt: nowIso,
          })
          .run();

        this.db
          .insert(schema.projectDocumentRevisions)
          .values({
            id: revId,
            documentId: docId,
            version: 1,
            blobKey: input.blobKey,
            sizeBytes: input.sizeBytes,
            authorKind: input.authorKind,
            authorRunId: input.authorRunId ?? null,
            summary: input.summary ?? null,
            createdAt: nowIso,
          })
          .run();

        const savedDoc = this.db
          .select()
          .from(schema.projectDocuments)
          .where(eq(schema.projectDocuments.id, docId))
          .get();
        const savedRev = this.db
          .select()
          .from(schema.projectDocumentRevisions)
          .where(eq(schema.projectDocumentRevisions.id, revId))
          .get();
        return {
          document: mapProjectDocumentRow(savedDoc!),
          revision: mapProjectDocumentRevisionRow(savedRev!),
          created: true,
        };
      }

      const existing = mapRawProjectDocumentRow(existingRow);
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

      this.sqlite
        .query(
          `UPDATE project_documents
           SET content_type = ?, blob_key = ?, size_bytes = ?, version = ?, etag = ?,
               author_kind = ?, author_run_id = ?, updated_at = ?
           WHERE id = ? AND workspace_id = ?`,
        )
        .run(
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
        );

      this.db
        .insert(schema.projectDocumentRevisions)
        .values({
          id: revId,
          documentId: existing.id,
          version: nextVersion,
          blobKey: input.blobKey,
          sizeBytes: input.sizeBytes,
          authorKind: input.authorKind,
          authorRunId: input.authorRunId ?? null,
          summary: input.summary ?? null,
          createdAt: nowIso,
        })
        .run();

      const savedDoc = this.db
        .select()
        .from(schema.projectDocuments)
        .where(eq(schema.projectDocuments.id, existing.id))
        .get();
      const savedRev = this.db
        .select()
        .from(schema.projectDocumentRevisions)
        .where(eq(schema.projectDocumentRevisions.id, revId))
        .get();
      return {
        document: mapProjectDocumentRow(savedDoc!),
        revision: mapProjectDocumentRevisionRow(savedRev!),
        created: false,
      };
    });
    return tx.immediate();
  }

  async getProjectDocument(
    workspaceId: string,
    documentId: string,
  ): Promise<ProjectDocumentRecord | null> {
    const row = this.sqlite
      .query<Record<string, unknown>, [string, string]>(
        `SELECT * FROM project_documents WHERE workspace_id = ? AND id = ? LIMIT 1`,
      )
      .get(workspaceId, documentId);
    return row ? mapRawProjectDocumentRow(row) : null;
  }

  async getProjectDocumentByPath(
    workspaceId: string,
    path: string,
  ): Promise<ProjectDocumentRecord | null> {
    const row = this.sqlite
      .query<Record<string, unknown>, [string, string]>(
        `SELECT * FROM project_documents WHERE workspace_id = ? AND path = ? LIMIT 1`,
      )
      .get(workspaceId, path);
    return row ? mapRawProjectDocumentRow(row) : null;
  }

  async listProjectDocuments(
    workspaceId: string,
    filter: ProjectDocumentListFilter = {},
  ): Promise<ProjectDocumentRecord[]> {
    const limit = clampLimit(filter.limit, 100, 200);
    if (filter.prefix && filter.prefix.length > 0) {
      const pattern = `${escapeLikePattern(filter.prefix)}%`;
      const rows = this.sqlite
        .query<Record<string, unknown>, [string, string, number]>(
          `SELECT * FROM project_documents
           WHERE workspace_id = ? AND path LIKE ? ESCAPE '\\'
           ORDER BY path ASC
           LIMIT ?`,
        )
        .all(workspaceId, pattern, limit);
      return rows.map(mapRawProjectDocumentRow);
    }

    const rows = this.sqlite
      .query<Record<string, unknown>, [string, number]>(
        `SELECT * FROM project_documents
         WHERE workspace_id = ?
         ORDER BY path ASC
         LIMIT ?`,
      )
      .all(workspaceId, limit);
    return rows.map(mapRawProjectDocumentRow);
  }

  async getProjectDocumentUsage(
    workspaceId: string,
  ): Promise<{ fileCount: number; totalBytes: number }> {
    const row = this.sqlite
      .query<{ file_count: number; total_bytes: number }, [string]>(
        `SELECT COUNT(*) AS file_count, COALESCE(SUM(size_bytes), 0) AS total_bytes
         FROM project_documents
         WHERE workspace_id = ?`,
      )
      .get(workspaceId);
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
    const tx = this.sqlite.transaction((): ProjectDocumentRecord | null => {
      const row = target.id
        ? this.sqlite
            .query<Record<string, unknown>, [string, string]>(
              `SELECT * FROM project_documents WHERE workspace_id = ? AND id = ? LIMIT 1`,
            )
            .get(workspaceId, target.id)
        : this.sqlite
            .query<Record<string, unknown>, [string, string]>(
              `SELECT * FROM project_documents WHERE workspace_id = ? AND path = ? LIMIT 1`,
            )
            .get(workspaceId, target.path!);
      if (!row) return null;

      const doc = mapRawProjectDocumentRow(row);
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

      this.sqlite
        .query(`DELETE FROM project_documents WHERE id = ? AND workspace_id = ?`)
        .run(doc.id, workspaceId);
      return doc;
    });
    return tx.immediate();
  }

  async listProjectDocumentRevisions(
    workspaceId: string,
    documentId: string,
    options: { limit?: number } = {},
  ): Promise<ProjectDocumentRevisionRecord[]> {
    const limit = clampLimit(options.limit, 50, 200);
    const rows = this.sqlite
      .query<Record<string, unknown>, [string, string, number]>(
        `SELECT r.*
         FROM project_document_revisions r
         JOIN project_documents d ON d.id = r.document_id
         WHERE d.workspace_id = ? AND r.document_id = ?
         ORDER BY r.version DESC
         LIMIT ?`,
      )
      .all(workspaceId, documentId, limit);
    return rows.map(mapRawProjectDocumentRevisionRow);
  }

  async getProjectDocumentRevision(
    workspaceId: string,
    documentId: string,
    version: number,
  ): Promise<ProjectDocumentRevisionRecord | null> {
    const row = this.sqlite
      .query<Record<string, unknown>, [string, string, number]>(
        `SELECT r.*
         FROM project_document_revisions r
         JOIN project_documents d ON d.id = r.document_id
         WHERE d.workspace_id = ? AND r.document_id = ? AND r.version = ?
         LIMIT 1`,
      )
      .get(workspaceId, documentId, version);
    return row ? mapRawProjectDocumentRevisionRow(row) : null;
  }

  async rollbackProjectDocument(
    input: ProjectDocumentRollbackInput,
  ): Promise<{
    document: ProjectDocumentRecord;
    revision: ProjectDocumentRevisionRecord;
  } | null> {
    const nowIso = normalizeIso(input.nowIso ?? new Date().toISOString());
    const tx = this.sqlite.transaction(() => {
      const currentRow = this.sqlite
        .query<Record<string, unknown>, [string, string]>(
          `SELECT * FROM project_documents WHERE workspace_id = ? AND id = ? LIMIT 1`,
        )
        .get(input.workspaceId, input.documentId);
      if (!currentRow) return null;

      const current = mapRawProjectDocumentRow(currentRow);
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

      const targetRow = this.sqlite
        .query<Record<string, unknown>, [string, number]>(
          `SELECT * FROM project_document_revisions WHERE document_id = ? AND version = ? LIMIT 1`,
        )
        .get(current.id, input.targetVersion);
      if (!targetRow) return null;

      const targetRev = mapRawProjectDocumentRevisionRow(targetRow);
      const nextVersion = current.version + 1;
      const restoredEtag = input.etag ?? targetRev.blobKey.split("/").pop() ?? targetRev.blobKey;
      const revId = `pdrev-${randomUUID().slice(0, 8)}`;
      const summary = input.summary ?? `Rolled back to version ${input.targetVersion}`;

      this.sqlite
        .query(
          `UPDATE project_documents
           SET blob_key = ?, size_bytes = ?, version = ?, etag = ?,
               author_kind = ?, author_run_id = ?, updated_at = ?
           WHERE id = ? AND workspace_id = ?`,
        )
        .run(
          targetRev.blobKey,
          targetRev.sizeBytes,
          nextVersion,
          restoredEtag,
          input.authorKind,
          input.authorRunId ?? null,
          nowIso,
          current.id,
          input.workspaceId,
        );

      this.db
        .insert(schema.projectDocumentRevisions)
        .values({
          id: revId,
          documentId: current.id,
          version: nextVersion,
          blobKey: targetRev.blobKey,
          sizeBytes: targetRev.sizeBytes,
          authorKind: input.authorKind,
          authorRunId: input.authorRunId ?? null,
          summary,
          createdAt: nowIso,
        })
        .run();

      const savedDoc = this.db
        .select()
        .from(schema.projectDocuments)
        .where(eq(schema.projectDocuments.id, current.id))
        .get();
      const savedRev = this.db
        .select()
        .from(schema.projectDocumentRevisions)
        .where(eq(schema.projectDocumentRevisions.id, revId))
        .get();
      return {
        document: mapProjectDocumentRow(savedDoc!),
        revision: mapProjectDocumentRevisionRow(savedRev!),
      };
    });
    return tx.immediate();
  }
}
