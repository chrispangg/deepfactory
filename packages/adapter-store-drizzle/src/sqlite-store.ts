import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { and, asc, desc, eq, gt, inArray, isNull, lt, max, or } from "drizzle-orm";
import { drizzle, type BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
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
import * as schema from "./schema-sqlite.ts";

const SQLITE_DDL = `
PRAGMA busy_timeout = 5000;
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS factories (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  goal TEXT,
  instructions TEXT,
  definition_mode TEXT NOT NULL DEFAULT 'auto',
  definition_name TEXT,
  definition_source_json TEXT,
  organization_id TEXT,
  team_id TEXT,
  owner_user_id TEXT,
  kind TEXT NOT NULL DEFAULT 'shared',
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
CREATE INDEX IF NOT EXISTS idx_factories_status_updated ON factories (status, updated_at DESC);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  factory_id TEXT NOT NULL REFERENCES factories(id) ON DELETE CASCADE,
  task_key TEXT NOT NULL,
  parent_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'queued',
  priority TEXT NOT NULL DEFAULT 'medium',
  tags_json TEXT NOT NULL DEFAULT '[]',
  notes TEXT,
  attachments_json TEXT NOT NULL DEFAULT '[]',
  linked_run_ids_json TEXT NOT NULL DEFAULT '[]',
  pr_refs_json TEXT NOT NULL DEFAULT '[]',
  factory_resolution_json TEXT,
  version INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (factory_id, task_key)
);
CREATE INDEX IF NOT EXISTS idx_tasks_factory_status_updated ON tasks (factory_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_factory_parent ON tasks (factory_id, parent_task_id);

CREATE TABLE IF NOT EXISTS library_documents (
  id TEXT PRIMARY KEY,
  factory_id TEXT NOT NULL REFERENCES factories(id) ON DELETE CASCADE,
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
  UNIQUE (factory_id, path)
);
CREATE INDEX IF NOT EXISTS idx_library_documents_factory_path ON library_documents (factory_id, path);

CREATE TABLE IF NOT EXISTS library_document_revisions (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES library_documents(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  blob_key TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  author_kind TEXT NOT NULL,
  author_run_id TEXT,
  summary TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (document_id, version)
);
CREATE INDEX IF NOT EXISTS idx_library_doc_revisions_doc_ver ON library_document_revisions (document_id, version DESC);

CREATE TABLE IF NOT EXISTS factory_messages (
  id TEXT PRIMARY KEY,
  factory_id TEXT NOT NULL REFERENCES factories(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  attachments_json TEXT NOT NULL DEFAULT '[]',
  user_id TEXT,
  tool_calls_json TEXT,
  trigger_event_ids_json TEXT,
  usage_json TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (factory_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_factory_messages_factory_seq ON factory_messages (factory_id, seq);

CREATE TABLE IF NOT EXISTS coordinator_events (
  id TEXT PRIMARY KEY,
  factory_id TEXT NOT NULL REFERENCES factories(id) ON DELETE CASCADE,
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
CREATE INDEX IF NOT EXISTS idx_coord_events_factory_status_avail ON coordinator_events (factory_id, status, available_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_coord_events_dedupe ON coordinator_events (factory_id, dedupe_key) WHERE dedupe_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS factory_user_context (
  factory_id TEXT NOT NULL REFERENCES factories(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  preferences_json TEXT NOT NULL DEFAULT '{}',
  session_summary TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (factory_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_factory_user_context_factory_user ON factory_user_context (factory_id, user_id);

CREATE TABLE IF NOT EXISTS factory_snapshots (
  id TEXT PRIMARY KEY,
  factory_name TEXT NOT NULL,
  git_sha TEXT,
  compiled_ir_json TEXT NOT NULL,
  files_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS blueprint_runs (
  id TEXT PRIMARY KEY,
  snapshot_id TEXT NOT NULL REFERENCES factory_snapshots(id),
  factory_id TEXT REFERENCES factories(id) ON DELETE SET NULL,
  trigger_source TEXT NOT NULL,
  trigger_payload_json TEXT,
  prompt TEXT NOT NULL,
  attachments_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL,
  scope_stack_json TEXT NOT NULL,
  error_message TEXT,
  version INTEGER NOT NULL DEFAULT 0,
  budget_json TEXT,
  definition_source_json TEXT,
  factory_resolution_json TEXT,
  retried_at TEXT,
  task_creation_owner TEXT,
  lease_owner TEXT,
  lease_expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_blueprint_runs_status_updated ON blueprint_runs (status, updated_at);
CREATE INDEX IF NOT EXISTS idx_blueprint_runs_factory ON blueprint_runs (factory_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS blueprint_run_sessions (
  id TEXT PRIMARY KEY,
  blueprint_run_id TEXT NOT NULL REFERENCES blueprint_runs(id),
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
CREATE INDEX IF NOT EXISTS idx_blueprint_run_sessions_run ON blueprint_run_sessions (blueprint_run_id);
CREATE INDEX IF NOT EXISTS idx_blueprint_run_sessions_worker ON blueprint_run_sessions (blueprint_run_id, worker_name);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  blueprint_run_id TEXT REFERENCES blueprint_runs(id),
  factory_id TEXT REFERENCES factories(id) ON DELETE SET NULL,
  parent_run_id TEXT,
  session_id TEXT,
  scope_path_json TEXT NOT NULL,
  stage_name TEXT,
  title TEXT,
  trigger_source TEXT NOT NULL DEFAULT 'blueprint',
  external_ref TEXT,
  definition_name TEXT,
  factory_snapshot_id TEXT,
  definition_source_json TEXT,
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
CREATE INDEX IF NOT EXISTS idx_runs_blueprint_run ON runs (blueprint_run_id);
CREATE INDEX IF NOT EXISTS idx_runs_status_updated ON runs (status, updated_at);
CREATE INDEX IF NOT EXISTS idx_runs_parent ON runs (parent_run_id);
CREATE INDEX IF NOT EXISTS idx_runs_session ON runs (session_id);
CREATE INDEX IF NOT EXISTS idx_runs_factory ON runs (factory_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS run_messages (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  role TEXT NOT NULL,
  author TEXT,
  content TEXT NOT NULL,
  attachments_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL,
  snapshot_key TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_run_messages_run_seq ON run_messages (run_id, seq);

CREATE TABLE IF NOT EXISTS gates (
  id TEXT PRIMARY KEY,
  blueprint_run_id TEXT NOT NULL REFERENCES blueprint_runs(id),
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
CREATE INDEX IF NOT EXISTS idx_gates_blueprint_run ON gates (blueprint_run_id);

CREATE TABLE IF NOT EXISTS user_questions (
  id TEXT PRIMARY KEY,
  run_id TEXT,
  blueprint_run_id TEXT,
  factory_id TEXT,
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
CREATE INDEX IF NOT EXISTS idx_user_questions_blueprint_run ON user_questions (blueprint_run_id);
CREATE INDEX IF NOT EXISTS idx_user_questions_factory ON user_questions (factory_id);

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  blueprint_run_id TEXT REFERENCES blueprint_runs(id),
  run_id TEXT,
  stage_name TEXT,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  ts TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_blueprint_run_seq ON events (blueprint_run_id, seq);
CREATE INDEX IF NOT EXISTS idx_events_run_seq ON events (run_id, seq);

CREATE TABLE IF NOT EXISTS scores (
  id TEXT PRIMARY KEY,
  blueprint_run_id TEXT REFERENCES blueprint_runs(id),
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
CREATE INDEX IF NOT EXISTS idx_scores_blueprint_run ON scores (blueprint_run_id);
CREATE INDEX IF NOT EXISTS idx_scores_run ON scores (run_id);

CREATE TABLE IF NOT EXISTS missing_scores (
  target_id TEXT NOT NULL,
  scorer_name TEXT NOT NULL,
  blueprint_run_id TEXT REFERENCES blueprint_runs(id),
  run_id TEXT,
  stage_name TEXT,
  model TEXT,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (target_id, scorer_name)
);
CREATE INDEX IF NOT EXISTS idx_missing_scores_blueprint_run ON missing_scores (blueprint_run_id);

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

CREATE TABLE IF NOT EXISTS budget_settings (
  id TEXT PRIMARY KEY,
  payload_json TEXT NOT NULL,
  version INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  principal TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  response_status INTEGER NOT NULL,
  response_body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (principal, key_hash)
);
CREATE INDEX IF NOT EXISTS idx_idempotency_keys_expires ON idempotency_keys (expires_at);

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
  user_id TEXT NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE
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
  slug TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_organizations_slug_uniq ON organizations (slug) WHERE slug IS NOT NULL;

CREATE TABLE IF NOT EXISTS organization_members (
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  created_at TEXT NOT NULL,
  PRIMARY KEY (organization_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_organization_members_user ON organization_members (user_id);

CREATE TABLE IF NOT EXISTS teams (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_teams_organization ON teams (organization_id);

CREATE TABLE IF NOT EXISTS team_members (
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  created_at TEXT NOT NULL,
  PRIMARY KEY (team_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_team_members_user ON team_members (user_id);

CREATE TABLE IF NOT EXISTS organization_factory_settings (
  organization_id TEXT PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  allow_team_definition_override INTEGER NOT NULL DEFAULT 0,
  default_definition_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS team_factory_overrides (
  team_id TEXT PRIMARY KEY REFERENCES teams(id) ON DELETE CASCADE,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  definition_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_team_factory_overrides_org ON team_factory_overrides (organization_id);

CREATE TABLE IF NOT EXISTS factory_members (
  factory_id TEXT NOT NULL REFERENCES factories(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'viewer',
  created_at TEXT NOT NULL,
  PRIMARY KEY (factory_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_factory_members_user ON factory_members (user_id);

CREATE TABLE IF NOT EXISTS scoped_invitations (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  role TEXT NOT NULL,
  invited_by TEXT,
  expires_at TEXT,
  accepted_at TEXT,
  accepted_by TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_scoped_invitations_target ON scoped_invitations (target_type, target_id);
CREATE INDEX IF NOT EXISTS idx_scoped_invitations_email ON scoped_invitations (email);

CREATE TABLE IF NOT EXISTS factory_schedules (
  id TEXT PRIMARY KEY,
  factory_id TEXT NOT NULL REFERENCES factories(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT,
  cron TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  kind TEXT NOT NULL,
  launch_json TEXT NOT NULL,
  last_run_at TEXT,
  last_run_id TEXT,
  last_error TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_factory_schedules_factory ON factory_schedules (factory_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_factory_schedules_enabled ON factory_schedules (enabled);

CREATE TABLE IF NOT EXISTS workflow_jobs (
  id TEXT PRIMARY KEY,
  parent_run_id TEXT NOT NULL,
  factory_id TEXT,
  plan_revision INTEGER NOT NULL,
  status TEXT NOT NULL,
  script TEXT NOT NULL,
  args_json TEXT NOT NULL DEFAULT '{}',
  limits_json TEXT NOT NULL DEFAULT '{}',
  graph_json TEXT,
  result_json TEXT,
  error TEXT,
  lease_owner TEXT,
  lease_expires_at TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_workflow_jobs_parent ON workflow_jobs (parent_run_id, created_at);
CREATE INDEX IF NOT EXISTS idx_workflow_jobs_status_lease ON workflow_jobs (status, lease_expires_at);

CREATE TABLE IF NOT EXISTS workflow_workers (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  parent_run_id TEXT NOT NULL,
  name TEXT NOT NULL,
  spec_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (job_id, name)
);
CREATE INDEX IF NOT EXISTS idx_workflow_workers_job ON workflow_workers (job_id);

CREATE TABLE IF NOT EXISTS workflow_steps (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  parent_run_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  call_hash TEXT NOT NULL,
  worker_name TEXT NOT NULL,
  title TEXT,
  node_id TEXT,
  prompt TEXT NOT NULL,
  schema_json TEXT,
  changes TEXT NOT NULL,
  child_run_id TEXT,
  status TEXT NOT NULL,
  result_json TEXT,
  error TEXT,
  usage_json TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  UNIQUE (job_id, ordinal)
);
CREATE INDEX IF NOT EXISTS idx_workflow_steps_job_ordinal ON workflow_steps (job_id, ordinal);

CREATE TABLE IF NOT EXISTS notification_subscriptions (
  id TEXT PRIMARY KEY,
  factory_id TEXT NOT NULL REFERENCES factories(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  secret_ciphertext TEXT,
  secret_last4 TEXT,
  events_json TEXT NOT NULL,
  format TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notification_subscriptions_factory ON notification_subscriptions (factory_id, created_at DESC);

CREATE TABLE IF NOT EXISTS notification_deliveries (
  id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL REFERENCES notification_subscriptions(id) ON DELETE CASCADE,
  factory_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempt INTEGER NOT NULL DEFAULT 0,
  http_status INTEGER,
  error TEXT,
  response_ms INTEGER,
  next_attempt_at TEXT,
  created_at TEXT NOT NULL,
  delivered_at TEXT,
  UNIQUE (subscription_id, event_id)
);
CREATE INDEX IF NOT EXISTS idx_notification_deliveries_sub_created ON notification_deliveries (subscription_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notification_deliveries_status_next ON notification_deliveries (status, next_attempt_at);

CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  actor_user_id TEXT,
  actor_name TEXT,
  actor_email TEXT,
  actor_role TEXT,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT,
  factory_id TEXT,
  organization_id TEXT,
  team_id TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  user_agent TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_events_created ON audit_events (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_audit_events_factory ON audit_events (factory_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_events_org ON audit_events (organization_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_events_team ON audit_events (team_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_events_action ON audit_events (action, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_events_actor ON audit_events (actor_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_events_target ON audit_events (target_type, target_id, created_at DESC);
`;

const EXTRA_FACTORY_COLUMNS: Array<[string, string]> = [
  ["next_task_seq", "INTEGER NOT NULL DEFAULT 1"],
  ["definition_mode", "TEXT NOT NULL DEFAULT 'auto'"],
  ["definition_name", "TEXT"],
  ["definition_source_json", "TEXT"],
  ["organization_id", "TEXT"],
  ["team_id", "TEXT"],
  ["owner_user_id", "TEXT"],
  ["kind", "TEXT NOT NULL DEFAULT 'shared'"],
];

const EXTRA_BLUEPRINT_RUN_COLUMNS: Array<[string, string]> = [
  ["factory_id", "TEXT"],
  ["error_message", "TEXT"],
  ["version", "INTEGER NOT NULL DEFAULT 0"],
  ["budget_json", "TEXT"],
  ["definition_source_json", "TEXT"],
  ["factory_resolution_json", "TEXT"],
  ["retried_at", "TEXT"],
  ["attachments_json", "TEXT NOT NULL DEFAULT '[]'"],
  ["task_creation_owner", "TEXT"],
];

const EXTRA_BENCHMARK_TRIAL_COLUMNS: Array<[string, string]> = [["is_scored", "INTEGER NOT NULL DEFAULT 1"]];

const EXTRA_RUN_COLUMNS: Array<[string, string]> = [
  ["factory_id", "TEXT"],
  ["session_id", "TEXT"],
  ["title", "TEXT"],
  ["trigger_source", "TEXT NOT NULL DEFAULT 'blueprint'"],
  ["external_ref", "TEXT"],
  ["definition_name", "TEXT"],
  ["factory_snapshot_id", "TEXT"],
  ["definition_source_json", "TEXT"],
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
const RUN_IS_FREE = `(blueprint_run_id IS NULL OR EXISTS (
  SELECT 1 FROM blueprint_runs
  WHERE blueprint_runs.id = runs.blueprint_run_id AND blueprint_runs.status IN ('completed', 'failed', 'cancelled')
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
  SELECT id FROM runs WHERE blueprint_run_id = ?
  UNION
  SELECT runs.id FROM runs JOIN tree ON runs.parent_run_id = tree.id
)`;

/** Runs of a task that someone has answered an approval of, and that wait for no other. */
const ANSWERED_RUNS = `SELECT id FROM runs
  WHERE blueprint_run_id = ? AND status = 'paused_on_gate' AND NOT EXISTS (
    SELECT 1 FROM gates WHERE gates.run_id = runs.id AND gates.status = 'open'
  )`;

function toTaskValues(
  patch: Partial<Pick<BlueprintRunRecord, "status" | "scopeStack" | "errorMessage" | "attachments" | "updatedAt">>,
): Partial<typeof schema.blueprintRuns.$inferInsert> {
  return {
    updatedAt: patch.updatedAt ?? new Date().toISOString(),
    ...(patch.status !== undefined ? { status: patch.status } : {}),
    ...(patch.scopeStack !== undefined ? { scopeStackJson: JSON.stringify(patch.scopeStack) } : {}),
    ...(patch.errorMessage !== undefined ? { errorMessage: patch.errorMessage } : {}),
    ...(patch.attachments !== undefined ? { attachmentsJson: JSON.stringify(patch.attachments) } : {}),
    ...(patch.status && patch.status !== "running" ? { leaseOwner: null, leaseExpiresAt: null } : {}),
  };
}

function mapBlueprintRunRow(row: typeof schema.blueprintRuns.$inferSelect): BlueprintRunRecord {
  return {
    id: row.id,
    snapshotId: row.snapshotId,
    ...(row.factoryId ? { factoryId: row.factoryId } : {}),
    triggerSource: row.triggerSource,
    ...(row.triggerPayloadJson
      ? { triggerPayload: JSON.parse(row.triggerPayloadJson) as Record<string, unknown> }
      : {}),
    prompt: row.prompt,
    ...(row.attachmentsJson && row.attachmentsJson !== "[]"
      ? { attachments: JSON.parse(row.attachmentsJson) as AttachmentRef[] }
      : {}),
    status: row.status as BlueprintRunStatus,
    scopeStack: JSON.parse(row.scopeStackJson) as ScopeFrame[],
    ...(row.errorMessage ? { errorMessage: row.errorMessage } : {}),
    ...(row.budgetJson ? { budget: JSON.parse(row.budgetJson) as TaskBudget } : {}),
    ...(row.definitionSourceJson
      ? { definitionSource: JSON.parse(row.definitionSourceJson) as FactorySource }
      : {}),
    ...(row.factoryResolutionJson
      ? { factoryResolution: JSON.parse(row.factoryResolutionJson) as FactoryResolution }
      : {}),
    ...(row.retriedAt ? { retriedAt: row.retriedAt } : {}),
    ...(row.taskCreationOwner != null ? { awaitingTaskCreation: true } : {}),
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapRunRow(row: typeof schema.runs.$inferSelect): RunRecord {
  return {
    id: row.id,
    ...(row.blueprintRunId ? { blueprintRunId: row.blueprintRunId } : {}),
    ...(row.factoryId ? { factoryId: row.factoryId } : {}),
    ...(row.parentRunId ? { parentRunId: row.parentRunId } : {}),
    ...(row.sessionId ? { sessionId: row.sessionId } : {}),
    scopePath: JSON.parse(row.scopePathJson) as string[],
    ...(row.stageName ? { stageName: row.stageName } : {}),
    ...(row.title ? { title: row.title } : {}),
    ...(row.triggerSource ? { triggerSource: row.triggerSource } : {}),
    ...(row.externalRef ? { externalRef: row.externalRef } : {}),
    ...(row.definitionName ? { definitionName: row.definitionName } : {}),
    ...(row.factorySnapshotId ? { factorySnapshotId: row.factorySnapshotId } : {}),
    ...(row.definitionSourceJson
      ? { definitionSource: JSON.parse(row.definitionSourceJson) as FactorySource }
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

function mapTaskSessionRow(row: typeof schema.blueprintRunSessions.$inferSelect): BlueprintRunSessionRecord {
  return {
    id: row.id,
    blueprintRunId: row.blueprintRunId,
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
    ...(row.attachmentsJson && row.attachmentsJson !== "[]"
      ? { attachments: JSON.parse(row.attachmentsJson) as AttachmentRef[] }
      : {}),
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
    blueprintRunId: row.blueprintRunId,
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
    ...(row.blueprint_run_id != null ? { blueprintRunId: String(row.blueprint_run_id) } : {}),
    ...(row.factory_id != null ? { factoryId: String(row.factory_id) } : {}),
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

function mapFactoryRow(row: typeof schema.factories.$inferSelect): FactoryRecord {
  return {
    id: row.id,
    name: row.name,
    ...(row.goal != null ? { goal: row.goal } : {}),
    ...(row.instructions != null ? { instructions: row.instructions } : {}),
    definitionMode: row.definitionMode as FactoryDefinitionMode,
    ...(row.definitionName != null ? { definitionName: row.definitionName } : {}),
    ...(row.definitionSourceJson
      ? { definitionSource: JSON.parse(row.definitionSourceJson) as FactorySource }
      : {}),
    ...(row.organizationId != null ? { organizationId: row.organizationId } : {}),
    ...(row.teamId != null ? { teamId: row.teamId } : {}),
    ...(row.ownerUserId != null ? { ownerUserId: row.ownerUserId } : {}),
    kind: (row.kind === "private" ? "private" : "shared") as FactoryKind,
    repos: JSON.parse(row.reposJson || "[]") as RunRepoSpec[],
    status: row.status as FactoryStatus,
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

function mapFactoryMessageRow(
  row: typeof schema.factoryMessages.$inferSelect,
): FactoryMessageRecord {
  return {
    id: row.id,
    factoryId: row.factoryId,
    seq: row.seq,
    role: row.role as FactoryMessageRole,
    content: row.content,
    ...(row.attachmentsJson && row.attachmentsJson !== "[]"
      ? { attachments: JSON.parse(row.attachmentsJson) as AttachmentRef[] }
      : {}),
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
    factoryId: row.factoryId,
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

function parseBudgetSettingsPayload(raw: string): BudgetSettingsOverrides {
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  return parsed as BudgetSettingsOverrides;
}

function mapFactoryUserContextRow(row: Record<string, unknown>): FactoryUserContextRecord {
  return {
    factoryId: String(row.factory_id),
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

function mergeTaskLinkIds(...lists: Array<string[] | undefined>): string[] {
  const out: string[] = [];
  for (const list of lists) {
    for (const id of list ?? []) {
      if (!out.includes(id)) out.push(id);
    }
  }
  return out;
}

function mapTaskRow(row: typeof schema.tasks.$inferSelect): TaskRecord {
  return {
    id: row.id,
    factoryId: row.factoryId,
    taskKey: row.taskKey,
    ...(row.parentTaskId != null ? { parentTaskId: row.parentTaskId } : {}),
    title: row.title,
    ...(row.description != null ? { description: row.description } : {}),
    status: row.status as TaskStatus,
    priority: row.priority as TaskPriority,
    tags: JSON.parse(row.tagsJson || "[]") as string[],
    ...(row.notes != null ? { notes: row.notes } : {}),
    ...(row.attachmentsJson && row.attachmentsJson !== "[]"
      ? { attachments: JSON.parse(row.attachmentsJson) as AttachmentRef[] }
      : {}),
    linkedRunIds: JSON.parse(row.linkedRunIdsJson || "[]") as string[],
    prRefs: JSON.parse(row.prRefsJson || "[]") as TaskPrRef[],
    ...(row.factoryResolutionJson
      ? { factoryResolution: JSON.parse(row.factoryResolutionJson) as FactoryResolution }
      : {}),
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapRawTaskRow(row: Record<string, unknown>): TaskRecord {
  return {
    id: String(row.id),
    factoryId: String(row.factory_id),
    taskKey: String(row.task_key),
    ...(row.parent_task_id != null ? { parentTaskId: String(row.parent_task_id) } : {}),
    title: String(row.title),
    ...(row.description != null ? { description: String(row.description) } : {}),
    status: String(row.status) as TaskStatus,
    priority: String(row.priority) as TaskPriority,
    tags: JSON.parse(String(row.tags_json || "[]")) as string[],
    ...(row.notes != null ? { notes: String(row.notes) } : {}),
    ...(row.attachments_json != null && row.attachments_json !== "[]"
      ? { attachments: JSON.parse(String(row.attachments_json)) as AttachmentRef[] }
      : {}),
    linkedRunIds: JSON.parse(String(row.linked_run_ids_json || "[]")) as string[],
    prRefs: JSON.parse(String(row.pr_refs_json || "[]")) as TaskPrRef[],
    ...(row.factory_resolution_json != null
      ? { factoryResolution: JSON.parse(String(row.factory_resolution_json)) as FactoryResolution }
      : {}),
    version: Number(row.version ?? 0),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapLibraryDocumentRow(row: typeof schema.libraryDocuments.$inferSelect): LibraryDocumentRecord {
  return {
    id: row.id,
    factoryId: row.factoryId,
    path: row.path,
    contentType: row.contentType,
    blobKey: row.blobKey,
    sizeBytes: row.sizeBytes,
    version: row.version,
    etag: row.etag,
    authorKind: row.authorKind as LibraryDocumentAuthorKind,
    ...(row.authorRunId != null ? { authorRunId: row.authorRunId } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapRawLibraryDocumentRow(row: Record<string, unknown>): LibraryDocumentRecord {
  return {
    id: String(row.id),
    factoryId: String(row.factory_id),
    path: String(row.path),
    contentType: String(row.content_type),
    blobKey: String(row.blob_key),
    sizeBytes: Number(row.size_bytes),
    version: Number(row.version),
    etag: String(row.etag),
    authorKind: String(row.author_kind) as LibraryDocumentAuthorKind,
    ...(row.author_run_id != null ? { authorRunId: String(row.author_run_id) } : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapLibraryDocumentRevisionRow(
  row: typeof schema.libraryDocumentRevisions.$inferSelect,
): LibraryDocumentRevisionRecord {
  return {
    id: row.id,
    documentId: row.documentId,
    version: row.version,
    blobKey: row.blobKey,
    sizeBytes: row.sizeBytes,
    authorKind: row.authorKind as LibraryDocumentAuthorKind,
    ...(row.authorRunId != null ? { authorRunId: row.authorRunId } : {}),
    ...(row.summary != null ? { summary: row.summary } : {}),
    createdAt: row.createdAt,
  };
}

function mapRawLibraryDocumentRevisionRow(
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
      run(
        `INSERT INTO auth_invitations
         (id, email, role, token_hash, invited_by, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        id,
        input.email.toLowerCase(),
        input.role,
        input.tokenHash,
        input.invitedBy ?? null,
        input.expiresAt ?? null,
        createdAt,
      );
      return {
        id,
        email: input.email.toLowerCase(),
        role: input.role,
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


function mapRawOrganizationRow(row: Record<string, unknown>): OrganizationRecord {
  return {
    id: String(row.id),
    name: String(row.name),
    ...(row.slug != null ? { slug: String(row.slug) } : {}),
    ...(row.created_by != null ? { createdBy: String(row.created_by) } : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapRawOrganizationMemberRow(row: Record<string, unknown>): OrganizationMemberRecord {
  const role = row.role === "owner" || row.role === "admin" ? row.role : "member";
  return {
    organizationId: String(row.organization_id),
    userId: String(row.user_id),
    role,
    createdAt: String(row.created_at),
  };
}

function mapRawTeamRow(row: Record<string, unknown>): TeamRecord {
  return {
    id: String(row.id),
    organizationId: String(row.organization_id),
    name: String(row.name),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapRawTeamMemberRow(row: Record<string, unknown>): TeamMemberRecord {
  return {
    teamId: String(row.team_id),
    userId: String(row.user_id),
    role: row.role === "admin" ? "admin" : "member",
    createdAt: String(row.created_at),
  };
}

function mapRawFactoryMemberRow(row: Record<string, unknown>): FactoryMemberRecord {
  const role =
    row.role === "owner" || row.role === "manager" || row.role === "approver" || row.role === "viewer"
      ? row.role
      : "viewer";
  return {
    factoryId: String(row.factory_id),
    userId: String(row.user_id),
    role,
    createdAt: String(row.created_at),
  };
}

function mapRawScopedInvitationRow(row: Record<string, unknown>): ScopedInvitationRecord {
  const targetType =
    row.target_type === "organization" || row.target_type === "team" ? row.target_type : "factory";
  return {
    id: String(row.id),
    tokenHash: String(row.token_hash),
    email: String(row.email),
    targetType: targetType as ScopedInvitationTargetType,
    targetId: String(row.target_id),
    role: String(row.role),
    ...(row.invited_by != null ? { invitedBy: String(row.invited_by) } : {}),
    ...(row.expires_at != null ? { expiresAt: String(row.expires_at) } : {}),
    ...(row.accepted_at != null ? { acceptedAt: String(row.accepted_at) } : {}),
    ...(row.accepted_by != null ? { acceptedBy: String(row.accepted_by) } : {}),
    ...(row.revoked_at != null ? { revokedAt: String(row.revoked_at) } : {}),
    createdAt: String(row.created_at),
  };
}

function mapRawFactoryRecord(row: Record<string, unknown>): FactoryRecord {
  return {
    id: String(row.id),
    name: String(row.name),
    ...(row.goal != null ? { goal: String(row.goal) } : {}),
    ...(row.instructions != null ? { instructions: String(row.instructions) } : {}),
    definitionMode: String(row.definition_mode ?? "auto") as FactoryDefinitionMode,
    ...(row.definition_name != null ? { definitionName: String(row.definition_name) } : {}),
    ...(row.definition_source_json != null
      ? { definitionSource: JSON.parse(String(row.definition_source_json)) as FactorySource }
      : {}),
    ...(row.organization_id != null ? { organizationId: String(row.organization_id) } : {}),
    ...(row.team_id != null ? { teamId: String(row.team_id) } : {}),
    ...(row.owner_user_id != null ? { ownerUserId: String(row.owner_user_id) } : {}),
    kind: (row.kind === "private" ? "private" : "shared") as FactoryKind,
    repos: JSON.parse(String(row.repos_json || "[]")) as RunRepoSpec[],
    status: String(row.status ?? "active") as FactoryStatus,
    version: Number(row.version ?? 0),
    ...(row.lease_owner != null ? { leaseOwner: String(row.lease_owner) } : {}),
    ...(row.lease_expires_at != null ? { leaseExpiresAt: String(row.lease_expires_at) } : {}),
    ...(row.last_wake_at != null ? { lastWakeAt: String(row.last_wake_at) } : {}),
    wakeCountWindow: Number(row.wake_count_window ?? 0),
    ...(row.wake_window_started_at != null
      ? { wakeWindowStartedAt: String(row.wake_window_started_at) }
      : {}),
    ...(row.session_summary != null ? { sessionSummary: String(row.session_summary) } : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function createSqliteTenancyStore(sqlite: Database): TenancyStore {
  const all = <T = Record<string, unknown>>(text: string, ...params: unknown[]): T[] =>
    sqlite.query<T, any[]>(text).all(...(params as any[]));
  const get = <T = Record<string, unknown>>(text: string, ...params: unknown[]): T | null =>
    (sqlite.query<T, any[]>(text).get(...(params as any[])) as T | undefined) ?? null;
  const run = (text: string, ...params: unknown[]) =>
    sqlite.query(text).run(...(params as any[]));

  const insertFactoryMember = (
    factoryId: string,
    userId: string,
    role: string,
    createdAt = new Date().toISOString(),
    overwrite = false,
  ) => {
    if (overwrite) {
      run(
        `INSERT INTO factory_members (factory_id, user_id, role, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(factory_id, user_id) DO UPDATE SET role = excluded.role`,
        factoryId,
        userId,
        role,
        createdAt,
      );
    } else {
      run(
        `INSERT INTO factory_members (factory_id, user_id, role, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(factory_id, user_id) DO NOTHING`,
        factoryId,
        userId,
        role,
        createdAt,
      );
    }
    return get<Record<string, unknown>>(
      "SELECT * FROM factory_members WHERE factory_id = ? AND user_id = ?",
      factoryId,
      userId,
    )!;
  };

  const store: TenancyStore = {
    async ensureDefaultOrganization(input) {
      const membership = get<Record<string, unknown>>(
        `SELECT o.* FROM organizations o
         JOIN organization_members m ON m.organization_id = o.id
         WHERE m.user_id = ? AND m.role IN ('owner', 'admin')
         ORDER BY o.created_at ASC, o.id ASC LIMIT 1`,
        input.ownerUserId,
      );
      const now = new Date().toISOString();
      const unownedCount = Number(
        get<{ count: number }>(
          "SELECT COUNT(*) AS count FROM factories WHERE organization_id IS NULL AND COALESCE(kind, 'shared') = 'shared'",
        )?.count ?? 0,
      );
      const legacyMigration = unownedCount > 0;
      const legacyUsers = legacyMigration
        ? all<Record<string, unknown>>(
            "SELECT id, role FROM auth_users ORDER BY created_at ASC, id ASC",
          )
        : [];
      let org: OrganizationRecord;
      if (membership) {
        org = mapRawOrganizationRow(membership);
      } else {
        const orgId = legacyMigration ? "org-default" : `org-${randomUUID().slice(0, 8)}`;
        const orgName = legacyMigration
          ? "Default Organization"
          : input.ownerName?.trim()
            ? `${input.ownerName.trim()}'s Organization`
            : "Default Organization";
        run(
          `INSERT INTO organizations (id, name, slug, created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO NOTHING`,
          orgId,
          orgName,
          legacyMigration ? "default" : null,
          input.ownerUserId,
          now,
          now,
        );
        run(
          `INSERT INTO organization_members (organization_id, user_id, role, created_at)
           VALUES (?, ?, 'owner', ?)
           ON CONFLICT(organization_id, user_id) DO UPDATE SET role = 'owner'`,
          orgId,
          input.ownerUserId,
          now,
        );
        org = mapRawOrganizationRow(get("SELECT * FROM organizations WHERE id = ?", orgId)!);
      }
      let teamRow = get<Record<string, unknown>>(
        "SELECT * FROM teams WHERE organization_id = ? ORDER BY created_at ASC, id ASC LIMIT 1",
        org.id,
      );
      if (!teamRow) {
        const teamId = legacyMigration ? "team-default" : `team-${randomUUID().slice(0, 8)}`;
        run(
          `INSERT INTO teams (id, organization_id, name, created_at, updated_at)
           VALUES (?, ?, 'Default Team', ?, ?)
           ON CONFLICT(id) DO NOTHING`,
          teamId,
          org.id,
          now,
          now,
        );
        teamRow = get("SELECT * FROM teams WHERE id = ?", teamId)!;
      }
      const team = mapRawTeamRow(teamRow);
      run(
        `INSERT INTO team_members (team_id, user_id, role, created_at)
         VALUES (?, ?, 'admin', ?)
         ON CONFLICT(team_id, user_id) DO NOTHING`,
        team.id,
        input.ownerUserId,
        now,
      );
      if (legacyMigration) {
        // Materialize legacy access as explicit membership on the default org/team instead of
        // reintroducing a global read-all bypass. Existing roles map to the closest Factory role.
        for (const user of legacyUsers) {
          const userId = String(user.id);
          const orgRole = user.role === "admin" ? "admin" : "member";
          run(
            `INSERT INTO organization_members (organization_id, user_id, role, created_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(organization_id, user_id) DO NOTHING`,
            org.id,
            userId,
            orgRole,
            now,
          );
          run(
            `INSERT INTO team_members (team_id, user_id, role, created_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(team_id, user_id) DO NOTHING`,
            team.id,
            userId,
            orgRole === "admin" ? "admin" : "member",
            now,
          );
        }
      }
      // Assign any legacy shared factories without an organization to this default org/team.
      const unowned = all<Record<string, unknown>>(
        "SELECT * FROM factories WHERE organization_id IS NULL AND COALESCE(kind, 'shared') = 'shared'",
      );
      for (const factory of unowned) {
        const owner = factory.owner_user_id ? String(factory.owner_user_id) : input.ownerUserId;
        run(
          "UPDATE factories SET organization_id = ?, team_id = ?, owner_user_id = COALESCE(owner_user_id, ?), kind = COALESCE(kind, 'shared'), updated_at = ? WHERE id = ?",
          org.id,
          team.id,
          owner,
          now,
          String(factory.id),
        );
        insertFactoryMember(String(factory.id), owner, "owner", now);
        run("UPDATE factory_messages SET user_id = ? WHERE factory_id = ? AND user_id IS NULL", owner, String(factory.id));
        run("UPDATE coordinator_events SET user_id = ? WHERE factory_id = ? AND user_id IS NULL", owner, String(factory.id));
        run("UPDATE user_questions SET user_id = ? WHERE factory_id = ? AND user_id IS NULL", owner, String(factory.id));
        const legacySummary = factory.session_summary != null ? String(factory.session_summary) : null;
        if (legacySummary) {
          run(
            `INSERT INTO factory_user_context (factory_id, user_id, preferences_json, session_summary, created_at, updated_at)
             VALUES (?, ?, '{}', ?, ?, ?)
             ON CONFLICT(factory_id, user_id) DO UPDATE SET
               session_summary = COALESCE(factory_user_context.session_summary, excluded.session_summary),
               updated_at = excluded.updated_at`,
            String(factory.id),
            owner,
            legacySummary,
            now,
            now,
          );
          run("UPDATE factories SET session_summary = NULL WHERE id = ?", String(factory.id));
        }
        for (const user of legacyUsers) {
          const userId = String(user.id);
          if (userId === owner) continue;
          const memberRole =
            user.role === "viewer"
              ? "viewer"
              : user.role === "admin"
                ? "owner"
                : "manager";
          insertFactoryMember(String(factory.id), userId, memberRole, now);
        }
      }
      return { organization: org, team };
    },

    async listOrganizations() {
      return all("SELECT * FROM organizations ORDER BY created_at ASC, id ASC").map(mapRawOrganizationRow);
    },
    async getOrganization(id) {
      const row = get("SELECT * FROM organizations WHERE id = ?", id);
      return row ? mapRawOrganizationRow(row) : null;
    },
    async createOrganization(input) {
      const id = input.id ?? `org-${randomUUID().slice(0, 8)}`;
      const now = input.createdAt ?? new Date().toISOString();
      run(
        `INSERT INTO organizations (id, name, slug, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        id,
        input.name,
        input.slug ?? null,
        input.createdBy ?? null,
        now,
        now,
      );
      return mapRawOrganizationRow(get("SELECT * FROM organizations WHERE id = ?", id)!);
    },
    async updateOrganization(id, patch) {
      const existing = get("SELECT * FROM organizations WHERE id = ?", id);
      if (!existing) return null;
      const now = patch.updatedAt ?? new Date().toISOString();
      const sets: string[] = ["updated_at = ?"];
      const params: unknown[] = [now];
      if (patch.name !== undefined) {
        sets.push("name = ?");
        params.push(patch.name);
      }
      if (patch.slug !== undefined) {
        sets.push("slug = ?");
        params.push(patch.slug);
      }
      run(`UPDATE organizations SET ${sets.join(", ")} WHERE id = ?`, ...params, id);
      return mapRawOrganizationRow(get("SELECT * FROM organizations WHERE id = ?", id)!);
    },
    async deleteOrganization(id) {
      return run("DELETE FROM organizations WHERE id = ?", id).changes > 0;
    },

    async listOrganizationMembers(organizationId) {
      return all(
        "SELECT * FROM organization_members WHERE organization_id = ? ORDER BY created_at ASC, user_id ASC",
        organizationId,
      ).map(mapRawOrganizationMemberRow);
    },
    async getOrganizationMember(organizationId, userId) {
      const row = get(
        "SELECT * FROM organization_members WHERE organization_id = ? AND user_id = ?",
        organizationId,
        userId,
      );
      return row ? mapRawOrganizationMemberRow(row) : null;
    },
    async upsertOrganizationMember(organizationId, userId, role, createdAt) {
      const now = createdAt ?? new Date().toISOString();
      run(
        `INSERT INTO organization_members (organization_id, user_id, role, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(organization_id, user_id) DO UPDATE SET role = excluded.role`,
        organizationId,
        userId,
        role,
        now,
      );
      return mapRawOrganizationMemberRow(
        get(
          "SELECT * FROM organization_members WHERE organization_id = ? AND user_id = ?",
          organizationId,
          userId,
        )!,
      );
    },
    async removeOrganizationMember(organizationId, userId) {
      return (
        run(
          "DELETE FROM organization_members WHERE organization_id = ? AND user_id = ?",
          organizationId,
          userId,
        ).changes > 0
      );
    },
    async listOrganizationMembershipsForUser(userId) {
      return all("SELECT * FROM organization_members WHERE user_id = ? ORDER BY created_at ASC", userId).map(
        mapRawOrganizationMemberRow,
      );
    },

    async getOrganizationFactorySettings(organizationId) {
      const row = get("SELECT * FROM organization_factory_settings WHERE organization_id = ?", organizationId);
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
      const allow = Boolean(Number(row.allow_team_definition_override ?? 0));
      const definition =
        row.default_definition_json != null
          ? (JSON.parse(String(row.default_definition_json)) as FactoryDefinitionConfig)
          : null;
      return {
        organizationId,
        allowTeamDefinitionOverride: allow,
        defaultFactoryDefinition: definition,
        allowTeamFactoryOverride: allow,
        defaultFactory: definition,
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
      };
    },
    async saveOrganizationFactorySettings(organizationId, patch) {
      const current = await this.getOrganizationFactorySettings(organizationId);
      const now = patch.updatedAt ?? new Date().toISOString();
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
      run(
        `INSERT INTO organization_factory_settings
           (organization_id, allow_team_definition_override, default_definition_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(organization_id) DO UPDATE SET
           allow_team_definition_override = excluded.allow_team_definition_override,
           default_definition_json = excluded.default_definition_json,
           updated_at = excluded.updated_at`,
        organizationId,
        allow ? 1 : 0,
        definition ? JSON.stringify(definition) : null,
        current.createdAt,
        now,
      );
      return this.getOrganizationFactorySettings(organizationId);
    },
    async getTeamFactoryOverride(teamId) {
      const row = get("SELECT * FROM team_factory_overrides WHERE team_id = ?", teamId);
      if (!row) return null;
      const definition =
        row.definition_json != null
          ? (JSON.parse(String(row.definition_json)) as FactoryDefinitionConfig)
          : null;
      return {
        teamId,
        organizationId: String(row.organization_id),
        factoryDefinition: definition,
        factory: definition,
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
      };
    },
    async saveTeamFactoryOverride(teamId, organizationId, patch) {
      const existing = await this.getTeamFactoryOverride(teamId);
      const now = patch.updatedAt ?? new Date().toISOString();
      const definition =
        patch.factoryDefinition !== undefined
          ? patch.factoryDefinition
          : patch.factory !== undefined
            ? patch.factory
            : existing?.factoryDefinition ?? null;
      run(
        `INSERT INTO team_factory_overrides
           (team_id, organization_id, definition_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(team_id) DO UPDATE SET
           organization_id = excluded.organization_id,
           definition_json = excluded.definition_json,
           updated_at = excluded.updated_at`,
        teamId,
        organizationId,
        definition ? JSON.stringify(definition) : null,
        existing?.createdAt ?? now,
        now,
      );
      return (await this.getTeamFactoryOverride(teamId))!;
    },
    async listTeams(organizationId) {
      const rows = organizationId
        ? all("SELECT * FROM teams WHERE organization_id = ? ORDER BY created_at ASC, id ASC", organizationId)
        : all("SELECT * FROM teams ORDER BY created_at ASC, id ASC");
      return rows.map(mapRawTeamRow);
    },
    async getTeam(id) {
      const row = get("SELECT * FROM teams WHERE id = ?", id);
      return row ? mapRawTeamRow(row) : null;
    },
    async createTeam(input) {
      const id = input.id ?? `team-${randomUUID().slice(0, 8)}`;
      const now = input.createdAt ?? new Date().toISOString();
      run(
        `INSERT INTO teams (id, organization_id, name, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
        id,
        input.organizationId,
        input.name,
        now,
        now,
      );
      return mapRawTeamRow(get("SELECT * FROM teams WHERE id = ?", id)!);
    },
    async updateTeam(id, patch) {
      const existing = get("SELECT * FROM teams WHERE id = ?", id);
      if (!existing) return null;
      const now = patch.updatedAt ?? new Date().toISOString();
      const sets: string[] = ["updated_at = ?"];
      const params: unknown[] = [now];
      if (patch.name !== undefined) {
        sets.push("name = ?");
        params.push(patch.name);
      }
      run(`UPDATE teams SET ${sets.join(", ")} WHERE id = ?`, ...params, id);
      return mapRawTeamRow(get("SELECT * FROM teams WHERE id = ?", id)!);
    },
    async deleteTeam(id) {
      return run("DELETE FROM teams WHERE id = ?", id).changes > 0;
    },

    async listTeamMembers(teamId) {
      return all(
        "SELECT * FROM team_members WHERE team_id = ? ORDER BY created_at ASC, user_id ASC",
        teamId,
      ).map(mapRawTeamMemberRow);
    },
    async getTeamMember(teamId, userId) {
      const row = get("SELECT * FROM team_members WHERE team_id = ? AND user_id = ?", teamId, userId);
      return row ? mapRawTeamMemberRow(row) : null;
    },
    async upsertTeamMember(teamId, userId, role, createdAt) {
      const now = createdAt ?? new Date().toISOString();
      run(
        `INSERT INTO team_members (team_id, user_id, role, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(team_id, user_id) DO UPDATE SET role = excluded.role`,
        teamId,
        userId,
        role,
        now,
      );
      return mapRawTeamMemberRow(
        get("SELECT * FROM team_members WHERE team_id = ? AND user_id = ?", teamId, userId)!,
      );
    },
    async removeTeamMember(teamId, userId) {
      return run("DELETE FROM team_members WHERE team_id = ? AND user_id = ?", teamId, userId).changes > 0;
    },
    async listTeamMembershipsForUser(userId) {
      return all("SELECT * FROM team_members WHERE user_id = ? ORDER BY created_at ASC", userId).map(
        mapRawTeamMemberRow,
      );
    },

    async listFactoryMembers(factoryId) {
      return all(
        "SELECT * FROM factory_members WHERE factory_id = ? ORDER BY created_at ASC, user_id ASC",
        factoryId,
      ).map(mapRawFactoryMemberRow);
    },
    async getFactoryMember(factoryId, userId) {
      const row = get(
        "SELECT * FROM factory_members WHERE factory_id = ? AND user_id = ?",
        factoryId,
        userId,
      );
      return row ? mapRawFactoryMemberRow(row) : null;
    },
    async upsertFactoryMember(factoryId, userId, role, createdAt) {
      const now = createdAt ?? new Date().toISOString();
      return mapRawFactoryMemberRow(insertFactoryMember(factoryId, userId, role, now, true));
    },
    async removeFactoryMember(factoryId, userId) {
      return (
        run("DELETE FROM factory_members WHERE factory_id = ? AND user_id = ?", factoryId, userId).changes >
        0
      );
    },
    async listFactoryMembershipsForUser(userId) {
      const rows = all("SELECT * FROM factory_members WHERE user_id = ? ORDER BY created_at ASC", userId);
      const mapped = rows.map(mapRawFactoryMemberRow);
      const seen = new Set(mapped.map((row) => row.factoryId));
      const owned = all(
        "SELECT id, owner_user_id, created_at FROM factories WHERE owner_user_id = ?",
        userId,
      );
      for (const factory of owned) {
        const id = String(factory.id);
        if (seen.has(id)) continue;
        mapped.push({
          factoryId: id,
          userId,
          role: "owner",
          createdAt: String(factory.created_at),
        });
      }
      return mapped;
    },

    async createScopedInvitation(input) {
      const id = input.id ?? `sinv_${randomUUID().replaceAll("-", "")}`;
      const createdAt = input.createdAt ?? new Date().toISOString();
      run(
        `INSERT INTO scoped_invitations
         (id, token_hash, email, target_type, target_id, role, invited_by, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        input.tokenHash,
        input.email.toLowerCase(),
        input.targetType,
        input.targetId,
        input.role,
        input.invitedBy ?? null,
        input.expiresAt ?? null,
        createdAt,
      );
      return mapRawScopedInvitationRow(
        get("SELECT * FROM scoped_invitations WHERE id = ?", id)!,
      );
    },
    async listScopedInvitations(filter = {}) {
      const conds: string[] = [];
      const params: unknown[] = [];
      if (filter.targetType) {
        conds.push("target_type = ?");
        params.push(filter.targetType);
      }
      if (filter.targetId) {
        conds.push("target_id = ?");
        params.push(filter.targetId);
      }
      if (filter.email) {
        conds.push("lower(email) = lower(?)");
        params.push(filter.email);
      }
      const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
      return all(
        `SELECT * FROM scoped_invitations ${where} ORDER BY created_at DESC, id DESC`,
        ...params,
      ).map(mapRawScopedInvitationRow);
    },
    async getScopedInvitation(id) {
      const row = get("SELECT * FROM scoped_invitations WHERE id = ?", id);
      return row ? mapRawScopedInvitationRow(row) : null;
    },
    async getScopedInvitationByTokenHash(tokenHash) {
      const row = get("SELECT * FROM scoped_invitations WHERE token_hash = ?", tokenHash);
      return row ? mapRawScopedInvitationRow(row) : null;
    },
    async acceptScopedInvitation(id, userId, acceptedAt) {
      return (
        run(
          `UPDATE scoped_invitations SET accepted_at = ?, accepted_by = ?
           WHERE id = ? AND accepted_at IS NULL AND revoked_at IS NULL`,
          acceptedAt,
          userId,
          id,
        ).changes > 0
      );
    },
    async revokeScopedInvitation(id, revokedAt) {
      return (
        run(
          `UPDATE scoped_invitations SET revoked_at = ?
           WHERE id = ? AND accepted_at IS NULL AND revoked_at IS NULL`,
          revokedAt,
          id,
        ).changes > 0
      );
    },
  };
  return store;
}

function mapAuditEventRow(row: Record<string, unknown>): AuditEventRecord {
  let metadata: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(String(row.metadata_json ?? "{}"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      metadata = parsed as Record<string, unknown>;
    }
  } catch {
    metadata = {};
  }
  return {
    id: String(row.id),
    timestamp: String(row.created_at),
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

function mapFactoryScheduleRow(row: Record<string, unknown>): FactoryScheduleRecord {
  return {
    id: String(row.id),
    factoryId: String(row.factory_id),
    name: String(row.name),
    ...(row.description != null ? { description: String(row.description) } : {}),
    cron: String(row.cron),
    enabled: Number(row.enabled) !== 0,
    kind: (String(row.kind) === "blueprint" ? "blueprint" : "agent") as FactoryScheduleRecord["kind"],
    launch: JSON.parse(String(row.launch_json ?? "{}")),
    ...(row.last_run_at != null ? { lastRunAt: String(row.last_run_at) } : {}),
    ...(row.last_run_id != null ? { lastRunId: String(row.last_run_id) } : {}),
    ...(row.last_error != null ? { lastError: String(row.last_error) } : {}),
    ...(row.created_by != null ? { createdBy: String(row.created_by) } : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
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
    args: JSON.parse(String(row.args_json ?? "{}")),
    limits: JSON.parse(String(row.limits_json ?? "{}")) as WorkflowJobLimits,
    ...(row.graph_json != null ? { graph: JSON.parse(String(row.graph_json)) } : {}),
    ...(row.result_json != null ? { result: JSON.parse(String(row.result_json)) } : {}),
    ...(row.error != null ? { error: String(row.error) } : {}),
    ...(row.lease_owner != null ? { leaseOwner: String(row.lease_owner) } : {}),
    ...(row.lease_expires_at != null ? { leaseExpiresAt: String(row.lease_expires_at) } : {}),
    createdAt: String(row.created_at),
    ...(row.started_at != null ? { startedAt: String(row.started_at) } : {}),
    ...(row.finished_at != null ? { finishedAt: String(row.finished_at) } : {}),
    updatedAt: String(row.updated_at),
  };
}

function mapWorkflowWorkerRow(row: Record<string, unknown>): WorkflowWorkerRecord {
  return {
    id: String(row.id),
    jobId: String(row.job_id),
    parentRunId: String(row.parent_run_id),
    name: String(row.name),
    spec: JSON.parse(String(row.spec_json ?? "{}")) as Record<string, unknown>,
    createdAt: String(row.created_at),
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
      ? { schema: JSON.parse(String(row.schema_json)) as Record<string, unknown> }
      : {}),
    changes: String(row.changes) === "apply" ? "apply" : "none",
    ...(row.child_run_id != null ? { childRunId: String(row.child_run_id) } : {}),
    status: String(row.status) as WorkflowStepRecord["status"],
    ...(row.result_json != null ? { result: JSON.parse(String(row.result_json)) } : {}),
    ...(row.error != null ? { error: String(row.error) } : {}),
    ...(row.usage_json != null ? { usage: JSON.parse(String(row.usage_json)) } : {}),
    createdAt: String(row.created_at),
    ...(row.started_at != null ? { startedAt: String(row.started_at) } : {}),
    ...(row.finished_at != null ? { finishedAt: String(row.finished_at) } : {}),
  };
}

function mapNotificationSubscriptionRow(row: Record<string, unknown>): NotificationSubscriptionRecord {
  return {
    id: String(row.id),
    factoryId: String(row.factory_id),
    kind: String(row.kind) as NotificationSubscriptionRecord["kind"],
    name: String(row.name),
    url: String(row.url),
    secretCiphertext: row.secret_ciphertext == null ? null : String(row.secret_ciphertext),
    secretLast4: row.secret_last4 == null ? null : String(row.secret_last4),
    events: JSON.parse(String(row.events_json)) as string[],
    format: String(row.format) as NotificationSubscriptionRecord["format"],
    enabled: Number(row.enabled) !== 0,
    ...(row.created_by == null ? {} : { createdBy: String(row.created_by) }),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapNotificationDeliveryRow(row: Record<string, unknown>): NotificationDeliveryRecord {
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
    nextAttemptAt: row.next_attempt_at == null ? null : String(row.next_attempt_at),
    createdAt: String(row.created_at),
    deliveredAt: row.delivered_at == null ? null : String(row.delivered_at),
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
    this.upgradeLegacySchema();
    this.sqlite.exec(SQLITE_DDL);
    this.ensureLegacyColumns();
    this.migrateTaskLinkedRuns();
    this.db = drizzle(this.sqlite, { schema });
    this.auth = createSqliteAuthStore(this.sqlite, this.db);
    this.tenancy = createSqliteTenancyStore(this.sqlite);
    this.migratePersonalFactories();
    this.migrateTenancyDefaults();
  }

  private migratePersonalFactories(): void {
    const personal = this.sqlite
      .query<{ id: string; owner_user_id: string | null }, []>(
        "SELECT id, owner_user_id FROM factories WHERE kind = 'personal'",
      )
      .all();
    if (personal.length === 0) return;
    const tx = this.sqlite.transaction(() => {
      const now = new Date().toISOString();
      const tableHasRows = (table: string, id: string): boolean =>
        Number(
          this.sqlite
            .query<{ count: number }, [string]>(`SELECT COUNT(*) AS count FROM ${table} WHERE factory_id = ?`)
            .get(id)?.count ?? 0,
        ) > 0;
      for (const factory of personal) {
        const hasContent =
          tableHasRows("tasks", factory.id) ||
          tableHasRows("blueprint_runs", factory.id) ||
          tableHasRows("runs", factory.id) ||
          tableHasRows("factory_messages", factory.id) ||
          tableHasRows("library_documents", factory.id);
        const members = this.sqlite
          .query<{ user_id: string; role: string }, [string]>(
            "SELECT user_id, role FROM factory_members WHERE factory_id = ?",
          )
          .all(factory.id);
        const hasOtherMembers = members.some(
          (member) => member.user_id !== factory.owner_user_id || member.role !== "owner",
        );
        if (!hasContent && !hasOtherMembers) {
          this.sqlite.query("DELETE FROM factories WHERE id = ?").run(factory.id);
          continue;
        }
        const owner =
          factory.owner_user_id ??
          members.find((member) => member.role === "owner")?.user_id ??
          members[0]?.user_id ??
          null;
        this.sqlite
          .query(
            "UPDATE factories SET kind = 'private', organization_id = NULL, team_id = NULL, owner_user_id = COALESCE(owner_user_id, ?), updated_at = ? WHERE id = ?",
          )
          .run(owner, now, factory.id);
        if (owner) {
          this.sqlite
            .query(
              `INSERT INTO factory_members (factory_id, user_id, role, created_at)
               VALUES (?, ?, 'owner', ?)
               ON CONFLICT(factory_id, user_id) DO UPDATE SET role = 'owner'`,
            )
            .run(factory.id, owner, now);
        }
      }
    });
    tx();
  }

  private migrateTenancyDefaults(): void {
    const ownedFactories = this.sqlite
      .query<{ id: string; owner_user_id: string }, []>(
        "SELECT id, owner_user_id FROM factories WHERE owner_user_id IS NOT NULL",
      )
      .all();
    for (const factory of ownedFactories) {
      this.assignPrivateDataSync(factory.id, factory.owner_user_id);
    }
    const users = this.sqlite
      .query<{ id: string; name: string; email: string; role: string }, []>(
        "SELECT id, name, email, role FROM auth_users ORDER BY created_at ASC, id ASC",
      )
      .all();
    if (users.length === 0) return;
    const owner = users.find((u) => u.role === "admin") ?? users[0]!;
    const legacyCount = Number(
      this.sqlite
        .query<{ count: number }, []>(
          "SELECT COUNT(*) AS count FROM factories WHERE organization_id IS NULL AND COALESCE(kind, 'shared') = 'shared'",
        )
        .get()?.count ?? 0,
    );
    if (legacyCount > 0) {
      void this.tenancy
        .ensureDefaultOrganization({
          ownerUserId: owner.id,
          ownerName: owner.name,
        })
        .catch(() => {});
    }
  }

  private assignPrivateDataSync(factoryId: string, userId: string): void {
    this.sqlite
      .query("UPDATE factory_messages SET user_id = ? WHERE factory_id = ? AND user_id IS NULL")
      .run(userId, factoryId);
    this.sqlite
      .query("UPDATE coordinator_events SET user_id = ? WHERE factory_id = ? AND user_id IS NULL")
      .run(userId, factoryId);
    const factory = this.sqlite
      .query<{ session_summary: string | null }, [string]>(
        "SELECT session_summary FROM factories WHERE id = ?",
      )
      .get(factoryId);
    if (factory?.session_summary) {
      const now = new Date().toISOString();
      const existing = this.sqlite
        .query<{ session_summary: string | null; created_at: string }, [string, string]>(
          "SELECT session_summary, created_at FROM factory_user_context WHERE factory_id = ? AND user_id = ?",
        )
        .get(factoryId, userId);
      const summary = existing?.session_summary ?? factory.session_summary;
      this.sqlite
        .query(
          `INSERT INTO factory_user_context
           (factory_id, user_id, preferences_json, session_summary, created_at, updated_at)
           VALUES (?, ?, '{}', ?, ?, ?)
           ON CONFLICT(factory_id, user_id) DO UPDATE SET
             session_summary = excluded.session_summary,
             updated_at = excluded.updated_at`,
        )
        .run(factoryId, userId, summary, existing?.created_at ?? now, now);
      this.sqlite.query("UPDATE factories SET session_summary = NULL WHERE id = ?").run(factoryId);
    }
  }

  private upgradeLegacySchema(): void {
    const tableExists = (name: string): boolean =>
      Boolean(
        this.sqlite
          .query<{ name: string }, [string]>(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
          )
          .get(name),
      );
    const columnNames = (table: string): Set<string> =>
      new Set(
        this.sqlite
          .query<{ name: string }, []>(`PRAGMA table_info(${table})`)
          .all()
          .map((c) => c.name),
      );
    const hasLegacyTables =
      tableExists("workspaces") ||
      tableExists("project_tasks") ||
      (tableExists("tasks") &&
        !tableExists("blueprint_runs") &&
        columnNames("tasks").has("snapshot_id"));
    if (!hasLegacyTables) return;

    const indices = this.sqlite
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'",
      )
      .all()
      .map((row) => row.name);
    const renameTable = (from: string, to: string): void => {
      if (tableExists(from) && !tableExists(to)) {
        this.sqlite.exec(`ALTER TABLE ${from} RENAME TO ${to}`);
      }
    };
    const renameColumn = (table: string, from: string, to: string): void => {
      if (!tableExists(table)) return;
      const cols = columnNames(table);
      if (cols.has(from) && !cols.has(to)) {
        this.sqlite.exec(`ALTER TABLE ${table} RENAME COLUMN ${from} TO ${to}`);
      }
    };

    const tx = this.sqlite.transaction(() => {
      renameTable("workspaces", "factories");
      renameTable("workspace_messages", "factory_messages");
      renameTable("project_documents", "library_documents");
      renameTable("project_document_revisions", "library_document_revisions");
      // Old Blueprint-execution table must move aside before board tasks take the name.
      if (tableExists("tasks") && !tableExists("blueprint_runs") && columnNames("tasks").has("snapshot_id")) {
        renameTable("tasks", "blueprint_runs");
      }
      renameTable("project_tasks", "tasks");
      renameTable("task_sessions", "blueprint_run_sessions");

      for (const [table, pairs] of [
        ["factories", [["factory_choice", "definition_mode"], ["factory_name", "definition_name"], ["factory_source_json", "definition_source_json"]]],
        ["factory_messages", [["workspace_id", "factory_id"]]],
        ["coordinator_events", [["workspace_id", "factory_id"]]],
        ["blueprint_runs", [["workspace_id", "factory_id"], ["factory_name", "definition_name"], ["factory_source_json", "definition_source_json"]]],
        ["runs", [["workspace_id", "factory_id"], ["task_id", "blueprint_run_id"], ["factory_name", "definition_name"], ["factory_source_json", "definition_source_json"]]],
        ["tasks", [["workspace_id", "factory_id"], ["linked_task_ids_json", "linked_blueprint_run_ids_json"]]],
        ["library_documents", [["workspace_id", "factory_id"]]],
        ["blueprint_run_sessions", [["task_id", "blueprint_run_id"]]],
        ["gates", [["task_id", "blueprint_run_id"]]],
        ["user_questions", [["workspace_id", "factory_id"], ["task_id", "blueprint_run_id"]]],
        ["events", [["task_id", "blueprint_run_id"]]],
        ["scores", [["task_id", "blueprint_run_id"]]],
        ["missing_scores", [["task_id", "blueprint_run_id"]]],
      ] as Array<[string, Array<[string, string]>]>) {
        for (const [from, to] of pairs) renameColumn(table, from, to);
      }

      const legacyIndexes = [
        "idx_workspaces_status_updated",
        "idx_project_tasks_ws_status_updated",
        "idx_project_tasks_ws_parent",
        "idx_project_documents_ws_path",
        "idx_project_doc_revisions_doc_ver",
        "idx_workspace_messages_ws_seq",
        "idx_coord_events_ws_status_avail",
        "idx_tasks_status_updated",
        "idx_tasks_workspace",
        "idx_task_sessions_task",
        "idx_runs_task",
        "idx_runs_workspace",
        "idx_gates_task",
        "idx_user_questions_task",
        "idx_user_questions_workspace",
        "idx_events_task_seq",
        "idx_scores_task",
        "idx_missing_scores_task",
      ];
      for (const idx of legacyIndexes) {
        if (indices.includes(idx)) this.sqlite.exec(`DROP INDEX IF EXISTS ${idx}`);
      }
    });
    tx();
  }

  private ensureLegacyColumns(): void {
    const extraColumns: Array<[table: string, columns: Array<[string, string]>]> = [
      ["factories", EXTRA_FACTORY_COLUMNS],
      ["factory_snapshots", [["files_json", "TEXT"]]],
      ["runs", EXTRA_RUN_COLUMNS],
      ["blueprint_runs", EXTRA_BLUEPRINT_RUN_COLUMNS],
      ["tasks", [["factory_resolution_json", "TEXT"], ["attachments_json", "TEXT NOT NULL DEFAULT '[]'"]]],
      ["gates", [["kind", "TEXT"]]],
      ["benchmark_trials", EXTRA_BENCHMARK_TRIAL_COLUMNS],
      ["factory_messages", [["user_id", "TEXT"], ["attachments_json", "TEXT NOT NULL DEFAULT '[]'"]]],
      ["run_messages", [["attachments_json", "TEXT NOT NULL DEFAULT '[]'"]]],
      ["coordinator_events", [["user_id", "TEXT"]]],
      ["user_questions", [["user_id", "TEXT"]]],
      ["workflow_jobs", [["graph_json", "TEXT"]]],
      ["workflow_steps", [["node_id", "TEXT"]]],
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
      CREATE INDEX IF NOT EXISTS idx_runs_factory ON runs (factory_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_blueprint_runs_factory ON blueprint_runs (factory_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_factory_messages_factory_user_seq ON factory_messages (factory_id, user_id, seq);
    `);
  }

  /**
   * Ticket 2: merge `linked_blueprint_run_ids_json` into `linked_run_ids_json` (dedup, preserving
   * order) and drop the legacy column. Idempotent; fresh databases never have the old column.
   */
  private migrateTaskLinkedRuns(): void {
    const columns = new Set(
      this.sqlite
        .query<{ name: string }, []>("PRAGMA table_info(tasks)")
        .all()
        .map((c) => c.name),
    );
    if (!columns.has("linked_blueprint_run_ids_json")) return;
    const tx = this.sqlite.transaction(() => {
      const rows = this.sqlite
        .query<Record<string, unknown>, []>(
          "SELECT id, linked_run_ids_json, linked_blueprint_run_ids_json FROM tasks",
        )
        .all();
      for (const row of rows) {
        const parse = (raw: unknown): string[] => {
          if (typeof raw !== "string" || !raw.trim()) return [];
          try {
            const value = JSON.parse(raw) as unknown;
            return Array.isArray(value)
              ? value.filter((v): v is string => typeof v === "string")
              : [];
          } catch {
            return [];
          }
        };
        const merged = mergeTaskLinkIds(
          parse(row.linked_run_ids_json),
          parse(row.linked_blueprint_run_ids_json),
        );
        this.sqlite
          .query("UPDATE tasks SET linked_run_ids_json = ? WHERE id = ?")
          .run(JSON.stringify(merged), String(row.id));
      }
      this.sqlite.exec("ALTER TABLE tasks DROP COLUMN linked_blueprint_run_ids_json");
    });
    tx();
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

  async createBlueprintRun(
    task: Omit<BlueprintRunRecord, "version" | "awaitingTaskCreation">,
    hold?: BlueprintRunStartHold,
  ): Promise<void> {
    this.db
      .insert(schema.blueprintRuns)
      .values({
        id: task.id,
        snapshotId: task.snapshotId,
        factoryId: task.factoryId ?? null,
        triggerSource: task.triggerSource,
        triggerPayloadJson: task.triggerPayload ? JSON.stringify(task.triggerPayload) : null,
        prompt: task.prompt,
        attachmentsJson: task.attachments ? JSON.stringify(task.attachments) : "[]",
        status: task.status,
        scopeStackJson: JSON.stringify(task.scopeStack),
        errorMessage: task.errorMessage ?? null,
        budgetJson: task.budget ? JSON.stringify(task.budget) : null,
        definitionSourceJson: task.definitionSource ? JSON.stringify(task.definitionSource) : null,
        factoryResolutionJson: task.factoryResolution ? JSON.stringify(task.factoryResolution) : null,
        taskCreationOwner: hold?.owner ?? null,
        leaseOwner: hold?.owner ?? null,
        leaseExpiresAt: hold?.expiresAt ?? null,
        createdAt: task.createdAt,
        updatedAt: task.updatedAt,
      })
      .run();
  }

  async releaseBlueprintRunStart(id: string, owner: string): Promise<boolean> {
    // A late publication must preserve a concurrent stop or recovery lease.
    const row = this.sqlite
      .query<{ status: string }, string[]>(
        `UPDATE blueprint_runs
         SET task_creation_owner = NULL, updated_at = ?,
             lease_owner = CASE WHEN status <> 'queued' THEN lease_owner END,
             lease_expires_at = CASE WHEN status <> 'queued' THEN lease_expires_at END
         WHERE id = ? AND task_creation_owner = ?
           AND (status <> 'queued' OR lease_owner = ?)
         RETURNING status`,
      )
      .get(new Date().toISOString(), id, owner, owner);
    return row?.status === "queued";
  }

  async getBlueprintRun(id: string): Promise<BlueprintRunRecord | null> {
    const row = this.db.select().from(schema.blueprintRuns).where(eq(schema.blueprintRuns.id, id)).get();
    return row ? mapBlueprintRunRow(row) : null;
  }

  async listBlueprintRuns(limit = 50, cursor?: PageCursor): Promise<BlueprintRunRecord[]> {
    const conditions = [];
    if (cursor) {
      const updatedAt = cursor.updatedAt ?? "";
      conditions.push(
        or(
          lt(schema.blueprintRuns.updatedAt, updatedAt),
          and(
            eq(schema.blueprintRuns.updatedAt, updatedAt),
            lt(schema.blueprintRuns.id, cursor.id),
          ),
        ),
      );
    }
    const query = this.db.select().from(schema.blueprintRuns);
    const filtered = conditions.length > 0 ? query.where(and(...conditions)) : query;
    const rows = filtered
      .orderBy(desc(schema.blueprintRuns.updatedAt), desc(schema.blueprintRuns.id))
      .limit(Math.max(1, Math.floor(limit)))
      .all();
    return rows.map(mapBlueprintRunRow);
  }

  async updateBlueprintRun(
    id: string,
    patch: Partial<Pick<BlueprintRunRecord, "status" | "scopeStack" | "errorMessage" | "attachments" | "updatedAt">>,
  ): Promise<void> {
    this.db.update(schema.blueprintRuns).set(toTaskValues(patch)).where(eq(schema.blueprintRuns.id, id)).run();
  }

  async claimNextRunnableBlueprintRun(leaseOwner: string, leaseTtlMs: number): Promise<BlueprintRunRecord | null> {
    const nowIso = new Date().toISOString();
    const expiresIso = new Date(Date.now() + leaseTtlMs).toISOString();
    const idleSinceIso = new Date(Date.now() - leaseTtlMs).toISOString();

    const claimTx = this.sqlite.transaction((): BlueprintRunRecord | null => {
      const candidate = this.sqlite
        .query<{ id: string }, [string, string, string, string]>(
          `SELECT id FROM blueprint_runs
           WHERE (
               status IN ('queued', 'running')
               OR (status = 'waiting_on_gate' AND NOT EXISTS (
                 SELECT 1 FROM gates
                 WHERE gates.blueprint_run_id = blueprint_runs.id AND (gates.status = 'open' OR gates.answered_at > ?)
               ))
             )
             AND (
               lease_expires_at <= ?
               OR (lease_expires_at IS NULL AND updated_at <= ? AND NOT EXISTS (
                 SELECT 1 FROM runs WHERE runs.blueprint_run_id = blueprint_runs.id AND runs.lease_expires_at > ?
               ))
             )
           ORDER BY updated_at ASC
           LIMIT 1`,
        )
        .get(idleSinceIso, nowIso, idleSinceIso, nowIso);

      if (!candidate) return null;

      this.sqlite
        .query(
          `UPDATE blueprint_runs
           SET status = 'running', lease_owner = ?, lease_expires_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(leaseOwner, expiresIso, nowIso, candidate.id);

      const row = this.db.select().from(schema.blueprintRuns).where(eq(schema.blueprintRuns.id, candidate.id)).get();
      return row ? mapBlueprintRunRow(row) : null;
    });

    return claimTx.immediate();
  }

  async leaseBlueprintRun(id: string, leaseOwner: string, leaseTtlMs: number): Promise<boolean> {
    const now = Date.now();
    const res = this.sqlite
      .query(
        `UPDATE blueprint_runs
         SET lease_owner = ?, lease_expires_at = ?, status = 'running', updated_at = ?
         WHERE id = ? AND status IN ('queued', 'running') AND task_creation_owner IS NULL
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

  async renewBlueprintRunLease(id: string, leaseOwner: string, leaseTtlMs: number): Promise<boolean> {
    const res = this.sqlite
      .query(
        `UPDATE blueprint_runs
         SET lease_expires_at = ?
         WHERE id = ? AND lease_owner = ?
           AND (status = 'running' OR (status = 'queued' AND task_creation_owner = lease_owner))`,
      )
      .run(new Date(Date.now() + leaseTtlMs).toISOString(), id, leaseOwner);
    return res.changes > 0;
  }

  async commitBlueprintRunStep({ blueprintRunId, leaseOwner, version, task, run, gate }: BlueprintRunStep): Promise<boolean> {
    return this.sqlite.transaction((): boolean => {
      const moved = this.db
        .update(schema.blueprintRuns)
        .set({ version: version + 1 })
        .where(
          and(
            eq(schema.blueprintRuns.id, blueprintRunId),
            eq(schema.blueprintRuns.version, version),
            eq(schema.blueprintRuns.leaseOwner, leaseOwner),
          ),
        )
        .returning({ id: schema.blueprintRuns.id })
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
      const isAnswered = task.status === "waiting_on_gate" && this.sqlite.query(ANSWERED_RUNS).get(blueprintRunId);
      this.db
        .update(schema.blueprintRuns)
        .set(toTaskValues(isAnswered ? { ...task, status: undefined } : task))
        .where(eq(schema.blueprintRuns.id, blueprintRunId))
        .run();
      return true;
    }).immediate();
  }

  async stopBlueprintRun(id: string, stoppedAt: string, expectedLeaseOwner?: string): Promise<RunRecord[] | null> {
    const ids = this.sqlite.transaction((): string[] | null => {
      const task = this.sqlite
        .query(
          `SELECT id FROM blueprint_runs
           WHERE id = ? AND status IN ('queued', 'running', 'waiting_on_gate')
             AND (? IS NULL OR lease_owner = ?)`,
        )
        .get(id, expectedLeaseOwner ?? null, expectedLeaseOwner ?? null);
      if (!task) return null;
      const latestRun = this.db
        .select()
        .from(schema.runs)
        .where(eq(schema.runs.blueprintRunId, id))
        .orderBy(desc(schema.runs.startedAt))
        .limit(1)
        .get();
      const outcome = latestRun && mapRunRow(latestRun).gitOutcome;
      if (outcome?.pushStarted && !outcome.pushed) return null;

      this.sqlite
        .query(
          `UPDATE blueprint_runs
           SET status = 'cancelled', version = version + 1, lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
           WHERE id = ?`,
        )
        .run(stoppedAt, id);
      this.sqlite.query("UPDATE gates SET status = 'expired' WHERE blueprint_run_id = ? AND status = 'open'").run(id);
      // Its agent had finished, and only the approval was missing.
      this.sqlite
        .query(
          `UPDATE runs SET status = 'succeeded', finished_at = ?, updated_at = ?
           WHERE blueprint_run_id = ? AND status = 'paused_on_gate'`,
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

  async retryBlueprintRun({ blueprintRunId, version, scopeStack, budget, retriedAt, reopen = [], waits, push }: BlueprintRunRetry): Promise<boolean> {
    return this.sqlite.transaction((): boolean => {
      const moved = this.sqlite
        .query(
          `UPDATE blueprint_runs
           SET status = ?, scope_stack_json = ?, budget_json = ?, retried_at = ?, error_message = NULL,
               version = version + 1, lease_owner = NULL, lease_expires_at = ?, updated_at = ?
           WHERE id = ? AND version = ? AND task_creation_owner IS NULL
             AND status IN ('failed', 'cancelled', 'waiting_on_gate') AND NOT EXISTS (
             SELECT 1 FROM runs
             WHERE runs.blueprint_run_id = blueprint_runs.id AND runs.status IN ('queued', 'running', 'cancelling')
           )`,
        )
        .run(
          waits ? "waiting_on_gate" : "running",
          JSON.stringify(scopeStack),
          budget ? JSON.stringify(budget) : null,
          retriedAt,
          waits ? null : retriedAt,
          retriedAt,
          blueprintRunId,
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

  async createSession(session: BlueprintRunSessionRecord): Promise<void> {
    this.db
      .insert(schema.blueprintRunSessions)
      .values({
        id: session.id,
        blueprintRunId: session.blueprintRunId,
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

  async getSession(id: string): Promise<BlueprintRunSessionRecord | null> {
    const row = this.db.select().from(schema.blueprintRunSessions).where(eq(schema.blueprintRunSessions.id, id)).get();
    return row ? mapTaskSessionRow(row) : null;
  }

  async updateSession(
    id: string,
    patch: Partial<
      Pick<BlueprintRunSessionRecord, "harnessSessionId" | "latestSnapshotKey" | "latestRunId" | "primaryRunId" | "updatedAt">
    >,
  ): Promise<BlueprintRunSessionRecord | null> {
    const values: Partial<typeof schema.blueprintRunSessions.$inferInsert> = {
      updatedAt: patch.updatedAt ?? new Date().toISOString(),
    };
    if (patch.harnessSessionId !== undefined) values.harnessSessionId = patch.harnessSessionId;
    if (patch.latestSnapshotKey !== undefined) values.latestSnapshotKey = patch.latestSnapshotKey;
    if (patch.latestRunId !== undefined) values.latestRunId = patch.latestRunId;
    if (patch.primaryRunId !== undefined) values.primaryRunId = patch.primaryRunId;
    this.db.update(schema.blueprintRunSessions).set(values).where(eq(schema.blueprintRunSessions.id, id)).run();
    return this.getSession(id);
  }

  async listSessionsForBlueprintRun(blueprintRunId: string): Promise<BlueprintRunSessionRecord[]> {
    const rows = this.db
      .select()
      .from(schema.blueprintRunSessions)
      .where(eq(schema.blueprintRunSessions.blueprintRunId, blueprintRunId))
      .orderBy(asc(schema.blueprintRunSessions.createdAt), asc(schema.blueprintRunSessions.id))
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
        blueprintRunId: run.blueprintRunId ?? null,
        factoryId: run.factoryId ?? null,
        parentRunId: run.parentRunId ?? null,
        sessionId: run.sessionId ?? null,
        scopePathJson: JSON.stringify(run.scopePath ?? []),
        stageName: run.stageName ?? null,
        title: run.title ?? null,
        triggerSource: run.triggerSource ?? (run.blueprintRunId ? "blueprint" : "api"),
        externalRef: run.externalRef ?? null,
        definitionName: run.definitionName ?? null,
        factorySnapshotId: run.factorySnapshotId ?? null,
        definitionSourceJson: run.definitionSource ? JSON.stringify(run.definitionSource) : null,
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
    if (filter.standaloneOnly) conditions.push(isNull(schema.runs.blueprintRunId));
    if (filter.factoryId) conditions.push(eq(schema.runs.factoryId, filter.factoryId));
    if (filter.parentRunId) conditions.push(eq(schema.runs.parentRunId, filter.parentRunId));
    if (filter.externalRef) conditions.push(eq(schema.runs.externalRef, filter.externalRef));
    if (filter.cursor) {
      const updatedAt = filter.cursor.updatedAt ?? "";
      conditions.push(
        or(
          lt(schema.runs.updatedAt, updatedAt),
          and(eq(schema.runs.updatedAt, updatedAt), lt(schema.runs.id, filter.cursor.id)),
        ),
      );
    }

    const query = this.db.select().from(schema.runs);
    const filtered = conditions.length > 0 ? query.where(and(...conditions)) : query;
    const rows = filtered
      .orderBy(desc(schema.runs.updatedAt), desc(schema.runs.id))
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
    if (patch.factoryId !== undefined) values.factoryId = patch.factoryId;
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

  async listRunTree(blueprintRunId: string): Promise<RunRecord[]> {
    const ids = this.sqlite
      .query<{ id: string }, [string]>(`${RUN_TREE} SELECT id FROM tree`)
      .all(blueprintRunId)
      .map((row) => row.id);
    return this.db.select().from(schema.runs).where(inArray(schema.runs.id, ids)).all().map(mapRunRow);
  }

  async listRunsForBlueprintRun(blueprintRunId: string): Promise<RunRecord[]> {
    const rows = this.db
      .select()
      .from(schema.runs)
      .where(eq(schema.runs.blueprintRunId, blueprintRunId))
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
          `SELECT id, definition_source_json AS source FROM runs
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
        attachmentsJson: msg.attachments ? JSON.stringify(msg.attachments) : "[]",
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
    if (patch.attachments !== undefined) values.attachmentsJson = JSON.stringify(patch.attachments);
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
        blueprintRunId: gate.blueprintRunId,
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

  async listGatesForBlueprintRun(blueprintRunId: string): Promise<GateRecord[]> {
    const rows = this.db
      .select()
      .from(schema.gates)
      .where(eq(schema.gates.blueprintRunId, blueprintRunId))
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
        .returning({ blueprintRunId: schema.gates.blueprintRunId })
        .get();
      if (!gate) return false;
      this.db
        .update(schema.blueprintRuns)
        .set({ status: "running", updatedAt: answer.answeredAt })
        .where(and(eq(schema.blueprintRuns.id, gate.blueprintRunId), eq(schema.blueprintRuns.status, "waiting_on_gate")))
        .run();
      return true;
    }).immediate();
  }

  async createUserQuestion(question: UserQuestionRecord): Promise<void> {
    this.sqlite
      .query(
        `INSERT INTO user_questions
         (id, run_id, blueprint_run_id, factory_id, user_id, questions_json, status, answers_json, answered_by, created_at, answered_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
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
    blueprintRunId?: string;
    factoryId?: string;
    userId?: string;
    status?: UserQuestionRecord["status"];
  } = {}): Promise<UserQuestionRecord[]> {
    const conds: string[] = [];
    const params: string[] = [];
    if (filter.runId !== undefined) {
      conds.push("run_id = ?");
      params.push(filter.runId);
    }
    if (filter.blueprintRunId !== undefined) {
      conds.push("blueprint_run_id = ?");
      params.push(filter.blueprintRunId);
    }
    if (filter.factoryId !== undefined) {
      conds.push("factory_id = ?");
      params.push(filter.factoryId);
    }
    if (filter.userId !== undefined) {
      conds.push("user_id = ?");
      params.push(filter.userId);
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
    return this.sqlite.transaction(() => this.insertEvent(input)).immediate();
  }

  private insertEvent(input: Omit<EventRecord, "id" | "seq">): EventRecord {
    const scopeCond = input.blueprintRunId
      ? eq(schema.events.blueprintRunId, input.blueprintRunId)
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
        blueprintRunId: input.blueprintRunId ?? null,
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
    blueprintRunId?: string;
    runId?: string;
    stageName?: string;
    afterSeq?: number;
  }): Promise<EventRecord[]> {
    const conditions = [];
    if (filter.blueprintRunId) conditions.push(eq(schema.events.blueprintRunId, filter.blueprintRunId));
    if (filter.runId) conditions.push(eq(schema.events.runId, filter.runId));
    if (filter.stageName) conditions.push(eq(schema.events.stageName, filter.stageName));
    if (filter.afterSeq !== undefined) conditions.push(gt(schema.events.seq, filter.afterSeq));

    const query = this.db.select().from(schema.events);
    const filtered = conditions.length > 0 ? query.where(and(...conditions)) : query;
    const rows = filtered.orderBy(asc(schema.events.seq)).all();

    return rows.map((row) => ({
      id: row.id,
      ...(row.blueprintRunId ? { blueprintRunId: row.blueprintRunId } : {}),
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
          blueprintRunId: score.blueprintRunId ?? null,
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
        .where(and(eq(targetId, score.runId ?? score.blueprintRunId ?? ""), eq(scorerName, score.scorerName)))
        .run();
    });
  }

  async saveMissingScore(missing: MissingScoreRecord): Promise<void> {
    const row = {
      targetId: missing.runId ?? missing.blueprintRunId ?? "",
      scorerName: missing.scorerName,
      blueprintRunId: missing.blueprintRunId ?? null,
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

  async listMissingScores(filter: { blueprintRunId: string } | { runId: string }): Promise<MissingScoreRecord[]> {
    const { blueprintRunId, runId, createdAt } = schema.missingScores;
    const rows = await this.db
      .select()
      .from(schema.missingScores)
      .where("blueprintRunId" in filter ? eq(blueprintRunId, filter.blueprintRunId) : eq(runId, filter.runId))
      .orderBy(asc(createdAt));
    return rows.map((row) => ({
      ...(row.blueprintRunId ? { blueprintRunId: row.blueprintRunId } : {}),
      ...(row.runId ? { runId: row.runId } : {}),
      ...(row.stageName ? { stageName: row.stageName } : {}),
      scorerName: row.scorerName,
      ...(row.model ? { model: row.model } : {}),
      reason: row.reason,
      createdAt: row.createdAt,
    }));
  }

  async listScoresForBlueprintRun(blueprintRunId: string): Promise<ScoreRecord[]> {
    const rows = this.db
      .select()
      .from(schema.scores)
      .where(eq(schema.scores.blueprintRunId, blueprintRunId))
      .orderBy(asc(schema.scores.createdAt))
      .all();

    return rows.map((row) => ({
      id: row.id,
      ...(row.blueprintRunId ? { blueprintRunId: row.blueprintRunId } : {}),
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
      ...(row.blueprintRunId ? { blueprintRunId: row.blueprintRunId } : {}),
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

  async getIdempotencyKey(
    principal: string,
    keyHash: string,
  ): Promise<IdempotencyKeyRecord | null> {
    const row = this.sqlite
      .query<Record<string, unknown>, [string, string]>(
        `SELECT * FROM idempotency_keys WHERE principal = ? AND key_hash = ? LIMIT 1`,
      )
      .get(principal, keyHash);
    if (!row) return null;
    return {
      principal: String(row.principal),
      keyHash: String(row.key_hash),
      method: String(row.method),
      path: String(row.path),
      requestHash: String(row.request_hash),
      responseStatus: Number(row.response_status),
      responseBody: String(row.response_body),
      createdAt: String(row.created_at),
      expiresAt: String(row.expires_at),
    };
  }

  async saveIdempotencyKey(record: IdempotencyKeyRecord): Promise<void> {
    this.sqlite
      .query(
        `INSERT INTO idempotency_keys
         (principal, key_hash, method, path, request_hash, response_status, response_body, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (principal, key_hash) DO NOTHING`,
      )
      .run(
        record.principal,
        record.keyHash,
        record.method,
        record.path,
        record.requestHash,
        record.responseStatus,
        record.responseBody,
        record.createdAt,
        record.expiresAt,
      );
  }

  async purgeExpiredIdempotencyKeys(nowIso: string): Promise<number> {
    const res = this.sqlite
      .query(`DELETE FROM idempotency_keys WHERE expires_at <= ?`)
      .run(nowIso);
    return res.changes;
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

  async getBudgetSettings(): Promise<SavedBudgetSettingsRecord | null> {
    const row = this.sqlite
      .query<{
        payload_json: string;
        version: number;
        updated_at: string;
        updated_by: string | null;
      }, []>(
        `SELECT payload_json, version, updated_at, updated_by FROM budget_settings WHERE id = 'default'`,
      )
      .get();
    if (!row) return null;
    return {
      ...parseBudgetSettingsPayload(row.payload_json),
      version: row.version,
      updatedAt: row.updated_at,
      ...(row.updated_by != null ? { updatedBy: row.updated_by } : {}),
    };
  }

  async saveBudgetSettings(
    input: BudgetSettingsSaveInput,
  ): Promise<SavedBudgetSettingsRecord | null> {
    const payload = JSON.stringify(input.overrides);
    const tx = this.sqlite.transaction((): SavedBudgetSettingsRecord | null => {
      const current = this.sqlite
        .query<{ version: number }, []>(
          `SELECT version FROM budget_settings WHERE id = 'default'`,
        )
        .get();
      if (input.expectedVersion === null) {
        if (current) return null;
        this.sqlite
          .query(
            `INSERT INTO budget_settings (id, payload_json, version, updated_at, updated_by)
             VALUES ('default', ?, 1, ?, ?)`,
          )
          .run(payload, input.updatedAt, input.updatedBy ?? null);
      } else {
        if (!current || current.version !== input.expectedVersion) return null;
        const res = this.sqlite
          .query(
            `UPDATE budget_settings
             SET payload_json = ?, version = version + 1, updated_at = ?, updated_by = ?
             WHERE id = 'default' AND version = ?`,
          )
          .run(payload, input.updatedAt, input.updatedBy ?? null, input.expectedVersion);
        if (res.changes === 0) return null;
      }
      return {
        ...parseBudgetSettingsPayload(payload),
        version: input.expectedVersion === null ? 1 : input.expectedVersion + 1,
        updatedAt: input.updatedAt,
        ...(input.updatedBy != null ? { updatedBy: input.updatedBy } : {}),
      };
    });
    return tx.immediate();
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

  async createFactory(
    workspace: Omit<FactoryRecord, "version" | "wakeCountWindow"> & { wakeCountWindow?: number },
  ): Promise<FactoryRecord> {
    const createdAt = normalizeIso(workspace.createdAt);
    const updatedAt = normalizeIso(workspace.updatedAt);
    this.db
      .insert(schema.factories)
      .values({
        id: workspace.id,
        name: workspace.name,
        goal: workspace.goal ?? null,
        instructions: workspace.instructions ?? null,
        definitionMode: workspace.definitionMode ?? "auto",
        definitionName: workspace.definitionName ?? null,
        definitionSourceJson: workspace.definitionSource ? JSON.stringify(workspace.definitionSource) : null,
        organizationId: workspace.organizationId ?? null,
        teamId: workspace.teamId ?? null,
        ownerUserId: workspace.ownerUserId ?? null,
        kind: workspace.kind ?? (workspace.organizationId || workspace.teamId ? "shared" : "private"),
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
    if (workspace.ownerUserId) {
      try {
        await this.tenancy.upsertFactoryMember(workspace.id, workspace.ownerUserId, "owner", createdAt);
      } catch {
        // Factory membership is best-effort for callers that create rows before tenancy tables exist.
      }
    }
    const saved = this.db
      .select()
      .from(schema.factories)
      .where(eq(schema.factories.id, workspace.id))
      .get();
    return mapFactoryRow(saved!);
  }

  async getFactory(id: string): Promise<FactoryRecord | null> {
    const row = this.db
      .select()
      .from(schema.factories)
      .where(eq(schema.factories.id, id))
      .get();
    return row ? mapFactoryRow(row) : null;
  }

  async deleteFactory(id: string): Promise<boolean> {
    return this.sqlite.query("DELETE FROM factories WHERE id = ?").run(id).changes > 0;
  }

  async listFactories(filter: FactoryListFilter = {}): Promise<FactoryRecord[]> {
    const conditions = [];
    if (filter.status) {
      if (Array.isArray(filter.status)) {
        if (filter.status.length > 0) conditions.push(inArray(schema.factories.status, filter.status));
      } else {
        conditions.push(eq(schema.factories.status, filter.status));
      }
    }
    if (filter.name !== undefined) conditions.push(eq(schema.factories.name, filter.name));
    if (filter.organizationId !== undefined) {
      conditions.push(eq(schema.factories.organizationId, filter.organizationId));
    }
    if (filter.teamId !== undefined) conditions.push(eq(schema.factories.teamId, filter.teamId));
    if (filter.ownerUserId !== undefined) {
      conditions.push(eq(schema.factories.ownerUserId, filter.ownerUserId));
    }
    if (filter.kind !== undefined) {
      if (Array.isArray(filter.kind)) {
        if (filter.kind.length > 0) conditions.push(inArray(schema.factories.kind, filter.kind));
      } else {
        conditions.push(eq(schema.factories.kind, filter.kind));
      }
    }
    if (filter.cursor) {
      const updatedAt = filter.cursor.updatedAt ?? "";
      conditions.push(
        or(
          lt(schema.factories.updatedAt, updatedAt),
          and(eq(schema.factories.updatedAt, updatedAt), lt(schema.factories.id, filter.cursor.id)),
        ),
      );
    }
    const query = this.db.select().from(schema.factories);
    const filtered = conditions.length > 0 ? query.where(and(...conditions)) : query;
    const rows = filtered
      .orderBy(desc(schema.factories.updatedAt), desc(schema.factories.id))
      .limit(clampLimit(filter.limit, 50, 201))
      .all();
    return rows.map(mapFactoryRow);
  }

  async updateFactory(
    id: string,
    patch: FactoryUpdatePatch,
    expectedVersion?: number,
  ): Promise<FactoryRecord | null> {
    const nowIso = normalizeIso(patch.updatedAt ?? new Date().toISOString());
    const tx = this.sqlite.transaction((): FactoryRecord | null => {
      const sets: string[] = ["version = version + 1", "updated_at = ?"];
      const params: Array<string | number | null> = [nowIso];

      if (patch.name !== undefined) {
        sets.push("name = ?");
        params.push(patch.name);
      }
      if (patch.goal !== undefined) {
        sets.push("goal = ?");
        params.push(patch.goal);
      }
      if (patch.instructions !== undefined) {
        sets.push("instructions = ?");
        params.push(patch.instructions);
      }
      if (patch.definitionMode !== undefined) {
        sets.push("definition_mode = ?");
        params.push(patch.definitionMode);
      }
      if (patch.definitionName !== undefined) {
        sets.push("definition_name = ?");
        params.push(patch.definitionName);
      }
      if (patch.definitionSource !== undefined) {
        sets.push("definition_source_json = ?");
        params.push(patch.definitionSource ? JSON.stringify(patch.definitionSource) : null);
      }
      if (patch.repos !== undefined) {
        sets.push("repos_json = ?");
        params.push(JSON.stringify(patch.repos));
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

      const res = this.sqlite.query(`UPDATE factories SET ${sets.join(", ")} ${where}`).run(...params);
      if (res.changes === 0) return null;

      const row = this.db.select().from(schema.factories).where(eq(schema.factories.id, id)).get();
      return row ? mapFactoryRow(row) : null;
    });
    return tx.immediate();
  }

  async appendFactoryMessage(
    msg: Omit<FactoryMessageRecord, "id" | "seq"> & { id?: string },
  ): Promise<FactoryMessageRecord> {
    const id = msg.id ?? `wmsg-${randomUUID().slice(0, 8)}`;
    const createdAt = normalizeIso(msg.createdAt);
    const tx = this.sqlite.transaction((): FactoryMessageRecord => {
      const latest = this.sqlite
        .query<{ max_seq: number | null }, [string]>(
          `SELECT MAX(seq) AS max_seq FROM factory_messages WHERE factory_id = ?`,
        )
        .get(msg.factoryId);
      const seq = (latest?.max_seq ?? 0) + 1;

      this.db
        .insert(schema.factoryMessages)
        .values({
          id,
          factoryId: msg.factoryId,
          seq,
          role: msg.role,
          content: msg.content,
          attachmentsJson: msg.attachments ? JSON.stringify(msg.attachments) : "[]",
          userId: msg.userId ?? null,
          toolCallsJson: msg.toolCalls ? JSON.stringify(msg.toolCalls) : null,
          triggerEventIdsJson: msg.triggerEventIds ? JSON.stringify(msg.triggerEventIds) : null,
          usageJson: msg.usage ? JSON.stringify(msg.usage) : null,
          createdAt,
        })
        .run();

      return {
        id,
        factoryId: msg.factoryId,
        seq,
        role: msg.role,
        content: msg.content,
        ...(msg.attachments ? { attachments: msg.attachments } : {}),
        ...(msg.userId ? { userId: msg.userId } : {}),
        ...(msg.toolCalls ? { toolCalls: msg.toolCalls } : {}),
        ...(msg.triggerEventIds ? { triggerEventIds: msg.triggerEventIds } : {}),
        ...(msg.usage ? { usage: msg.usage } : {}),
        createdAt,
      };
    });
    return tx.immediate();
  }

  async listFactoryMessages(
    factoryId: string,
    options: { limit?: number; afterSeq?: number; userId?: string } = {},
  ): Promise<FactoryMessageRecord[]> {
    const limit = clampLimit(options.limit, 100, 200);
    const filters = [eq(schema.factoryMessages.factoryId, factoryId)];
    if (options.userId !== undefined) {
      filters.push(eq(schema.factoryMessages.userId, options.userId));
    }
    if (options.afterSeq !== undefined) {
      const rows = this.db
        .select()
        .from(schema.factoryMessages)
        .where(and(...filters, gt(schema.factoryMessages.seq, options.afterSeq)))
        .orderBy(asc(schema.factoryMessages.seq))
        .limit(limit)
        .all();
      return rows.map(mapFactoryMessageRow);
    }

    const rows = this.db
      .select()
      .from(schema.factoryMessages)
      .where(and(...filters))
      .orderBy(desc(schema.factoryMessages.seq))
      .limit(limit)
      .all();
    rows.reverse();
    return rows.map(mapFactoryMessageRow);
  }

  async getFactoryUserContext(
    factoryId: string,
    userId: string,
  ): Promise<FactoryUserContextRecord | null> {
    const row = this.sqlite
      .query<Record<string, unknown>, [string, string]>(
        "SELECT * FROM factory_user_context WHERE factory_id = ? AND user_id = ?",
      )
      .get(factoryId, userId);
    return row ? mapFactoryUserContextRow(row) : null;
  }

  async saveFactoryUserContext(
    factoryId: string,
    userId: string,
    patch: FactoryUserContextPatch,
  ): Promise<FactoryUserContextRecord> {
    const existing = await this.getFactoryUserContext(factoryId, userId);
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
        `INSERT INTO factory_user_context
         (factory_id, user_id, preferences_json, session_summary, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(factory_id, user_id) DO UPDATE SET
           preferences_json = excluded.preferences_json,
           session_summary = excluded.session_summary,
           updated_at = excluded.updated_at`,
      )
      .run(
        factoryId,
        userId,
        JSON.stringify(preferences),
        sessionSummary,
        existing?.createdAt ?? now,
        now,
      );
    return {
      factoryId,
      userId,
      preferences,
      ...(sessionSummary ? { sessionSummary } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
  }

  async assignFactoryPrivateDataToUser(factoryId: string, userId: string): Promise<void> {
    this.assignPrivateDataSync(factoryId, userId);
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
           (id, factory_id, kind, dedupe_key, user_id, payload_json, status, attempts, available_at, error_message, created_at, processed_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, NULL)
         ON CONFLICT (factory_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING`,
      )
      .run(
        id,
        event.factoryId,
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
      factoryId: event.factoryId,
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
    factoryId: string,
    options: { status?: CoordinatorEventStatus | CoordinatorEventStatus[]; limit?: number } = {},
  ): Promise<CoordinatorEventRecord[]> {
    const conditions = [eq(schema.coordinatorEvents.factoryId, factoryId)];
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
          `SELECT w.id FROM factories w
           WHERE w.status = 'active'
             AND (w.lease_expires_at IS NULL OR w.lease_expires_at <= ?)
             AND EXISTS (
               SELECT 1 FROM coordinator_events e
               WHERE e.factory_id = w.id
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
           WHERE factory_id = ?
             AND ((status = 'pending' AND available_at <= ?) OR status = 'processing')
           ORDER BY available_at ASC, created_at ASC, id ASC
           LIMIT ?`,
        )
        .all(candidate.id, nowIso, maxEvents)
        .map((r) => r.id);

      if (eventIds.length === 0) return null;

      this.sqlite
        .query(
          `UPDATE factories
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
        .from(schema.factories)
        .where(eq(schema.factories.id, candidate.id))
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
        factory: mapFactoryRow(wsRow),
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

  async renewFactoryLease(
    factoryId: string,
    leaseOwner: string,
    leaseTtlMs: number,
  ): Promise<boolean> {
    const now = Date.now();
    const res = this.sqlite
      .query(
        `UPDATE factories
         SET lease_expires_at = ?, updated_at = ?
         WHERE id = ? AND status = 'active' AND lease_owner = ?`,
      )
      .run(new Date(now + leaseTtlMs).toISOString(), new Date(now).toISOString(), factoryId, leaseOwner);
    return res.changes > 0;
  }

  async releaseFactoryLease(factoryId: string, leaseOwner: string): Promise<boolean> {
    const res = this.sqlite
      .query(
        `UPDATE factories
         SET lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
         WHERE id = ? AND lease_owner = ?`,
      )
      .run(new Date().toISOString(), factoryId, leaseOwner);
    return res.changes > 0;
  }

  async attachRunToFactory(runId: string, factoryId: string | null): Promise<RunRecord | null> {
    const res = this.sqlite
      .query(`UPDATE runs SET factory_id = ?, updated_at = ? WHERE id = ?`)
      .run(factoryId, new Date().toISOString(), runId);
    if (res.changes === 0) return null;
    const row = this.db.select().from(schema.runs).where(eq(schema.runs.id, runId)).get();
    return row ? mapRunRow(row) : null;
  }

  async attachBlueprintRunToFactory(blueprintRunId: string, factoryId: string | null): Promise<BlueprintRunRecord | null> {
    const res = this.sqlite
      .query(`UPDATE blueprint_runs SET factory_id = ?, updated_at = ? WHERE id = ?`)
      .run(factoryId, new Date().toISOString(), blueprintRunId);
    if (res.changes === 0) return null;
    const row = this.db.select().from(schema.blueprintRuns).where(eq(schema.blueprintRuns.id, blueprintRunId)).get();
    return row ? mapBlueprintRunRow(row) : null;
  }

  async listBlueprintRunsForFactory(
    factoryId: string,
    limit = 50,
    cursor?: PageCursor,
  ): Promise<BlueprintRunRecord[]> {
    const conditions = [eq(schema.blueprintRuns.factoryId, factoryId)];
    if (cursor) {
      const updatedAt = cursor.updatedAt ?? "";
      conditions.push(
        or(
          lt(schema.blueprintRuns.updatedAt, updatedAt),
          and(
            eq(schema.blueprintRuns.updatedAt, updatedAt),
            lt(schema.blueprintRuns.id, cursor.id),
          ),
        )!,
      );
    }
    const rows = this.db
      .select()
      .from(schema.blueprintRuns)
      .where(and(...conditions))
      .orderBy(desc(schema.blueprintRuns.updatedAt), desc(schema.blueprintRuns.id))
      .limit(Math.max(1, Math.floor(limit)))
      .all();
    return rows.map(mapBlueprintRunRow);
  }

  async createTask(input: TaskCreateInput): Promise<TaskRecord> {
    const id = input.id ?? `ptask-${randomUUID().slice(0, 8)}`;
    const createdAt = normalizeIso(input.createdAt);
    const updatedAt = normalizeIso(input.updatedAt ?? createdAt);
    const status: TaskStatus = input.status ?? "queued";
    const priority: TaskPriority = input.priority ?? "medium";
    const tags = input.tags ?? [];
    const linkedRunIds = mergeTaskLinkIds(
      input.linkedRunIds,
      input.linkedBlueprintRunIds,
      input.linkedTaskIds,
    );
    const prRefs = input.prRefs ?? [];

    const tx = this.sqlite.transaction((): TaskRecord => {
      const seqRow = this.sqlite
        .query<{ next_task_seq: number }, [string]>(
          `UPDATE factories SET next_task_seq = next_task_seq + 1 WHERE id = ? RETURNING next_task_seq`,
        )
        .get(input.factoryId);
      if (!seqRow) {
        throw new Error(`Workspace '${input.factoryId}' not found.`);
      }
      const taskKey = `DF-${seqRow.next_task_seq - 1}`;

      this.db
        .insert(schema.tasks)
        .values({
          id,
          factoryId: input.factoryId,
          taskKey,
          parentTaskId: input.parentTaskId ?? null,
          title: input.title,
          description: input.description ?? null,
          status,
          priority,
          tagsJson: JSON.stringify(tags),
          notes: input.notes ?? null,
          attachmentsJson: JSON.stringify(input.attachments ?? []),
          linkedRunIdsJson: JSON.stringify(linkedRunIds),
          prRefsJson: JSON.stringify(prRefs),
          factoryResolutionJson: input.factoryResolution ? JSON.stringify(input.factoryResolution) : null,
          version: 0,
          createdAt,
          updatedAt,
        })
        .run();

      const saved = this.db
        .select()
        .from(schema.tasks)
        .where(eq(schema.tasks.id, id))
        .get();
      return mapTaskRow(saved!);
    });
    return tx.immediate();
  }

  async getTask(
    factoryId: string,
    taskIdOrKey: string,
  ): Promise<TaskRecord | null> {
    const row = this.sqlite
      .query<Record<string, unknown>, [string, string, string]>(
        `SELECT * FROM tasks WHERE factory_id = ? AND (id = ? OR task_key = ?) LIMIT 1`,
      )
      .get(factoryId, taskIdOrKey, taskIdOrKey);
    return row ? mapRawTaskRow(row) : null;
  }

  async listTasksForRun(
    factoryId: string,
    runId: string,
    explicitTaskIdOrKey?: string,
  ): Promise<TaskRecord[]> {
    const rows = this.sqlite
      .query<Record<string, unknown>, [string, string | null, string | null, string]>(
        `SELECT * FROM tasks
         WHERE factory_id = ? AND (
           id = ? OR task_key = ? OR
           EXISTS (SELECT 1 FROM json_each(linked_run_ids_json) WHERE value = ?)
         )
         ORDER BY updated_at DESC, id DESC`,
      )
      .all(factoryId, explicitTaskIdOrKey ?? null, explicitTaskIdOrKey ?? null, runId);
    return rows.map(mapRawTaskRow);
  }

  async listTasks(
    factoryId: string,
    filter: TaskListFilter = {},
  ): Promise<TaskRecord[]> {
    const conds: string[] = ["factory_id = ?"];
    const params: Array<string | number> = [factoryId];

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

    if (filter.priority !== undefined) {
      if (Array.isArray(filter.priority)) {
        if (filter.priority.length > 0) {
          const placeholders = filter.priority.map(() => "?").join(", ");
          conds.push(`priority IN (${placeholders})`);
          params.push(...filter.priority);
        }
      } else {
        conds.push("priority = ?");
        params.push(filter.priority);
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

    if (filter.cursor) {
      const updatedAt = filter.cursor.updatedAt ?? "";
      conds.push("(updated_at < ? OR (updated_at = ? AND id < ?))");
      params.push(updatedAt, updatedAt, filter.cursor.id);
    }

    const limit = clampLimit(filter.limit, 50, 201);
    params.push(limit);

    const rows = this.sqlite
      .query<Record<string, unknown>, Array<string | number>>(
        `SELECT * FROM tasks
         WHERE ${conds.join(" AND ")}
         ORDER BY updated_at DESC, id DESC
         LIMIT ?`,
      )
      .all(...params);
    return rows.map(mapRawTaskRow);
  }

  async updateTask(
    factoryId: string,
    taskIdOrKey: string,
    patch: TaskUpdatePatch,
    expectedVersion?: number,
  ): Promise<TaskRecord | null> {
    const nowIso = normalizeIso(patch.updatedAt ?? new Date().toISOString());
    const tx = this.sqlite.transaction((): TaskRecord | null => {
      const currentRow = this.sqlite
        .query<Record<string, unknown>, [string, string, string]>(
          `SELECT * FROM tasks WHERE factory_id = ? AND (id = ? OR task_key = ?) LIMIT 1`,
        )
        .get(factoryId, taskIdOrKey, taskIdOrKey);
      if (!currentRow) return null;

      const current = mapRawTaskRow(currentRow);
      if (expectedVersion !== undefined && current.version !== expectedVersion) {
        throw new VersionConflictError({
          code: "TASK_VERSION_CONFLICT",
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
      if (patch.attachments !== undefined) {
        sets.push("attachments_json = ?");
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
        sets.push("linked_run_ids_json = ?");
        params.push(JSON.stringify(next));
      }
      if (patch.prRefs !== undefined) {
        sets.push("pr_refs_json = ?");
        params.push(JSON.stringify(patch.prRefs));
      }
      if (patch.factoryResolution !== undefined) {
        sets.push("factory_resolution_json = ?");
        params.push(patch.factoryResolution ? JSON.stringify(patch.factoryResolution) : null);
      }

      params.push(current.id, factoryId);
      this.sqlite
        .query(`UPDATE tasks SET ${sets.join(", ")} WHERE id = ? AND factory_id = ?`)
        .run(...params);

      const updated = this.db
        .select()
        .from(schema.tasks)
        .where(eq(schema.tasks.id, current.id))
        .get();
      return updated ? mapTaskRow(updated) : null;
    });
    return tx.immediate();
  }

  async deleteTask(
    factoryId: string,
    taskIdOrKey: string,
    expectedVersion?: number,
  ): Promise<boolean> {
    const tx = this.sqlite.transaction((): boolean => {
      const currentRow = this.sqlite
        .query<Record<string, unknown>, [string, string, string]>(
          `SELECT * FROM tasks WHERE factory_id = ? AND (id = ? OR task_key = ?) LIMIT 1`,
        )
        .get(factoryId, taskIdOrKey, taskIdOrKey);
      if (!currentRow) return false;

      const current = mapRawTaskRow(currentRow);
      if (expectedVersion !== undefined && current.version !== expectedVersion) {
        throw new VersionConflictError({
          code: "TASK_VERSION_CONFLICT",
          entityId: current.id,
          expectedVersion,
          currentVersion: current.version,
          message: `Project task '${current.taskKey}' version conflict: expected ${expectedVersion}, current is ${current.version}.`,
        });
      }

      const res = this.sqlite
        .query(`DELETE FROM tasks WHERE id = ? AND factory_id = ?`)
        .run(current.id, factoryId);
      return res.changes > 0;
    });
    return tx.immediate();
  }

  async upsertLibraryDocument(
    input: LibraryDocumentUpsertInput,
  ): Promise<{
    document: LibraryDocumentRecord;
    revision: LibraryDocumentRevisionRecord;
    created: boolean;
  }> {
    const nowIso = normalizeIso(input.nowIso ?? new Date().toISOString());
    const tx = this.sqlite.transaction(() => {
      const ws = this.sqlite
        .query<{ id: string }, [string]>(`SELECT id FROM factories WHERE id = ? LIMIT 1`)
        .get(input.factoryId);
      if (!ws) {
        throw new Error(`Workspace '${input.factoryId}' not found.`);
      }

      const existingRow = this.sqlite
        .query<Record<string, unknown>, [string, string]>(
          `SELECT * FROM library_documents WHERE factory_id = ? AND path = ? LIMIT 1`,
        )
        .get(input.factoryId, input.path);

      if (!existingRow) {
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
        this.db
          .insert(schema.libraryDocuments)
          .values({
            id: docId,
            factoryId: input.factoryId,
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
          .insert(schema.libraryDocumentRevisions)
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
          .from(schema.libraryDocuments)
          .where(eq(schema.libraryDocuments.id, docId))
          .get();
        const savedRev = this.db
          .select()
          .from(schema.libraryDocumentRevisions)
          .where(eq(schema.libraryDocumentRevisions.id, revId))
          .get();
        return {
          document: mapLibraryDocumentRow(savedDoc!),
          revision: mapLibraryDocumentRevisionRow(savedRev!),
          created: true,
        };
      }

      const existing = mapRawLibraryDocumentRow(existingRow);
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

      this.sqlite
        .query(
          `UPDATE library_documents
           SET content_type = ?, blob_key = ?, size_bytes = ?, version = ?, etag = ?,
               author_kind = ?, author_run_id = ?, updated_at = ?
           WHERE id = ? AND factory_id = ?`,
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
          input.factoryId,
        );

      this.db
        .insert(schema.libraryDocumentRevisions)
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
        .from(schema.libraryDocuments)
        .where(eq(schema.libraryDocuments.id, existing.id))
        .get();
      const savedRev = this.db
        .select()
        .from(schema.libraryDocumentRevisions)
        .where(eq(schema.libraryDocumentRevisions.id, revId))
        .get();
      return {
        document: mapLibraryDocumentRow(savedDoc!),
        revision: mapLibraryDocumentRevisionRow(savedRev!),
        created: false,
      };
    });
    return tx.immediate();
  }

  async getLibraryDocument(
    factoryId: string,
    documentId: string,
  ): Promise<LibraryDocumentRecord | null> {
    const row = this.sqlite
      .query<Record<string, unknown>, [string, string]>(
        `SELECT * FROM library_documents WHERE factory_id = ? AND id = ? LIMIT 1`,
      )
      .get(factoryId, documentId);
    return row ? mapRawLibraryDocumentRow(row) : null;
  }

  async getLibraryDocumentByPath(
    factoryId: string,
    path: string,
  ): Promise<LibraryDocumentRecord | null> {
    const row = this.sqlite
      .query<Record<string, unknown>, [string, string]>(
        `SELECT * FROM library_documents WHERE factory_id = ? AND path = ? LIMIT 1`,
      )
      .get(factoryId, path);
    return row ? mapRawLibraryDocumentRow(row) : null;
  }

  async listLibraryDocuments(
    factoryId: string,
    filter: LibraryDocumentListFilter = {},
  ): Promise<LibraryDocumentRecord[]> {
    const limit = clampLimit(filter.limit, 100, 201);
    if (filter.prefix && filter.prefix.length > 0) {
      const pattern = `${escapeLikePattern(filter.prefix)}%`;
      const params: Array<string | number> = [factoryId, pattern];
      let cursorCond = "";
      if (filter.cursor) {
        const path = filter.cursor.path ?? "";
        cursorCond = " AND (path > ? OR (path = ? AND id > ?))";
        params.push(path, path, filter.cursor.id);
      }
      params.push(limit);
      const rows = this.sqlite
        .query<Record<string, unknown>, Array<string | number>>(
          `SELECT * FROM library_documents
           WHERE factory_id = ? AND path LIKE ? ESCAPE '\\'${cursorCond}
           ORDER BY path ASC, id ASC
           LIMIT ?`,
        )
        .all(...params);
      return rows.map(mapRawLibraryDocumentRow);
    }

    const params: Array<string | number> = [factoryId];
    let cursorCond = "";
    if (filter.cursor) {
      const path = filter.cursor.path ?? "";
      cursorCond = " AND (path > ? OR (path = ? AND id > ?))";
      params.push(path, path, filter.cursor.id);
    }
    params.push(limit);
    const rows = this.sqlite
      .query<Record<string, unknown>, Array<string | number>>(
        `SELECT * FROM library_documents
         WHERE factory_id = ?${cursorCond}
         ORDER BY path ASC, id ASC
         LIMIT ?`,
      )
      .all(...params);
    return rows.map(mapRawLibraryDocumentRow);
  }

  async getLibraryDocumentUsage(
    factoryId: string,
  ): Promise<{ fileCount: number; totalBytes: number }> {
    const row = this.sqlite
      .query<{ file_count: number; total_bytes: number }, [string]>(
        `SELECT COUNT(*) AS file_count, COALESCE(SUM(size_bytes), 0) AS total_bytes
         FROM library_documents
         WHERE factory_id = ?`,
      )
      .get(factoryId);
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
    const tx = this.sqlite.transaction((): LibraryDocumentRecord | null => {
      const row = target.id
        ? this.sqlite
            .query<Record<string, unknown>, [string, string]>(
              `SELECT * FROM library_documents WHERE factory_id = ? AND id = ? LIMIT 1`,
            )
            .get(factoryId, target.id)
        : this.sqlite
            .query<Record<string, unknown>, [string, string]>(
              `SELECT * FROM library_documents WHERE factory_id = ? AND path = ? LIMIT 1`,
            )
            .get(factoryId, target.path!);
      if (!row) return null;

      const doc = mapRawLibraryDocumentRow(row);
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

      this.sqlite
        .query(`DELETE FROM library_documents WHERE id = ? AND factory_id = ?`)
        .run(doc.id, factoryId);
      return doc;
    });
    return tx.immediate();
  }

  async listLibraryDocumentRevisions(
    factoryId: string,
    documentId: string,
    options: { limit?: number } = {},
  ): Promise<LibraryDocumentRevisionRecord[]> {
    const limit = clampLimit(options.limit, 50, 200);
    const rows = this.sqlite
      .query<Record<string, unknown>, [string, string, number]>(
        `SELECT r.*
         FROM library_document_revisions r
         JOIN library_documents d ON d.id = r.document_id
         WHERE d.factory_id = ? AND r.document_id = ?
         ORDER BY r.version DESC
         LIMIT ?`,
      )
      .all(factoryId, documentId, limit);
    return rows.map(mapRawLibraryDocumentRevisionRow);
  }

  async getLibraryDocumentRevision(
    factoryId: string,
    documentId: string,
    version: number,
  ): Promise<LibraryDocumentRevisionRecord | null> {
    const row = this.sqlite
      .query<Record<string, unknown>, [string, string, number]>(
        `SELECT r.*
         FROM library_document_revisions r
         JOIN library_documents d ON d.id = r.document_id
         WHERE d.factory_id = ? AND r.document_id = ? AND r.version = ?
         LIMIT 1`,
      )
      .get(factoryId, documentId, version);
    return row ? mapRawLibraryDocumentRevisionRow(row) : null;
  }

  async rollbackLibraryDocument(
    input: LibraryDocumentRollbackInput,
  ): Promise<{
    document: LibraryDocumentRecord;
    revision: LibraryDocumentRevisionRecord;
  } | null> {
    const nowIso = normalizeIso(input.nowIso ?? new Date().toISOString());
    const tx = this.sqlite.transaction(() => {
      const currentRow = this.sqlite
        .query<Record<string, unknown>, [string, string]>(
          `SELECT * FROM library_documents WHERE factory_id = ? AND id = ? LIMIT 1`,
        )
        .get(input.factoryId, input.documentId);
      if (!currentRow) return null;

      const current = mapRawLibraryDocumentRow(currentRow);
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

      const targetRow = this.sqlite
        .query<Record<string, unknown>, [string, number]>(
          `SELECT * FROM library_document_revisions WHERE document_id = ? AND version = ? LIMIT 1`,
        )
        .get(current.id, input.targetVersion);
      if (!targetRow) return null;

      const targetRev = mapRawLibraryDocumentRevisionRow(targetRow);
      const nextVersion = current.version + 1;
      const restoredEtag = input.etag ?? targetRev.blobKey.split("/").pop() ?? targetRev.blobKey;
      const revId = `pdrev-${randomUUID().slice(0, 8)}`;
      const summary = input.summary ?? `Rolled back to version ${input.targetVersion}`;

      this.sqlite
        .query(
          `UPDATE library_documents
           SET blob_key = ?, size_bytes = ?, version = ?, etag = ?,
               author_kind = ?, author_run_id = ?, updated_at = ?
           WHERE id = ? AND factory_id = ?`,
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
          input.factoryId,
        );

      this.db
        .insert(schema.libraryDocumentRevisions)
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
        .from(schema.libraryDocuments)
        .where(eq(schema.libraryDocuments.id, current.id))
        .get();
      const savedRev = this.db
        .select()
        .from(schema.libraryDocumentRevisions)
        .where(eq(schema.libraryDocumentRevisions.id, revId))
        .get();
      return {
        document: mapLibraryDocumentRow(savedDoc!),
        revision: mapLibraryDocumentRevisionRow(savedRev!),
      };
    });
    return tx.immediate();
  }

  async appendAuditEvent(input: AuditEventInput): Promise<AuditEventRecord> {
    const id = input.id ?? `aud_${randomUUID().replaceAll("-", "")}`;
    const timestamp = normalizeIso(input.timestamp ?? new Date().toISOString());
    this.sqlite
      .query(
        `INSERT INTO audit_events
         (id, created_at, actor_user_id, actor_name, actor_email, actor_role, action, target_type, target_id, factory_id, organization_id, team_id, metadata_json, user_agent)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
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
      );
    return (await this.getAuditEvent(id))!;
  }

  async getAuditEvent(id: string): Promise<AuditEventRecord | null> {
    const row = this.sqlite
      .query<Record<string, unknown>, [string]>(
        `SELECT * FROM audit_events WHERE id = ? LIMIT 1`,
      )
      .get(id);
    return row ? mapAuditEventRow(row) : null;
  }

  async listAuditEvents(filter: AuditEventListFilter = {}): Promise<AuditEventRecord[]> {
    const conds: string[] = [];
    const params: unknown[] = [];
    if (filter.action) {
      if (filter.action.endsWith(".")) {
        conds.push("action LIKE ? ESCAPE '\\'");
        params.push(`${filter.action.replace(/[\\%_]/g, "\\$&")}%`);
      } else {
        conds.push("action = ?");
        params.push(filter.action);
      }
    }
    if (filter.actorUserId) {
      conds.push("actor_user_id = ?");
      params.push(filter.actorUserId);
    }
    if (filter.actor) {
      conds.push(
        "(lower(COALESCE(actor_user_id, '')) LIKE ? OR lower(COALESCE(actor_name, '')) LIKE ? OR lower(COALESCE(actor_email, '')) LIKE ? OR lower(COALESCE(actor_role, '')) LIKE ?)",
      );
      const needle = `%${filter.actor.toLowerCase()}%`;
      params.push(needle, needle, needle, needle);
    }
    if (filter.targetType) {
      conds.push("target_type = ?");
      params.push(filter.targetType);
    }
    if (filter.targetId) {
      conds.push("target_id = ?");
      params.push(filter.targetId);
    }
    if (filter.factoryId) {
      conds.push("factory_id = ?");
      params.push(filter.factoryId);
    }
    if (filter.organizationId) {
      conds.push("organization_id = ?");
      params.push(filter.organizationId);
    }
    if (filter.teamId) {
      conds.push("team_id = ?");
      params.push(filter.teamId);
    }
    if (filter.excludeFactoryScoped) {
      conds.push("factory_id IS NULL");
    }
    if (filter.since) {
      conds.push("created_at >= ?");
      params.push(normalizeIso(filter.since));
    }
    if (filter.until) {
      conds.push("created_at <= ?");
      params.push(normalizeIso(filter.until));
    }
    if (filter.cursor) {
      conds.push("(created_at < ? OR (created_at = ? AND id < ?))");
      params.push(
        normalizeIso(filter.cursor.timestamp),
        normalizeIso(filter.cursor.timestamp),
        filter.cursor.id,
      );
    }
    const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(Math.floor(filter.limit ?? 50), 200));
    const rows = this.sqlite
      .query<Record<string, unknown>, any[]>(
        `SELECT * FROM audit_events ${where} ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .all(...(params as any[]), limit);
    return rows.map(mapAuditEventRow);
  }

  async createFactorySchedule(input: FactoryScheduleInput): Promise<FactoryScheduleRecord> {
    const createdAt = normalizeIso(input.createdAt);
    const updatedAt = normalizeIso(input.updatedAt ?? input.createdAt);
    this.sqlite
      .query(
        `INSERT INTO factory_schedules
         (id, factory_id, name, description, cron, enabled, kind, launch_json, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.factoryId,
        input.name,
        input.description ?? null,
        input.cron,
        input.enabled === false ? 0 : 1,
        input.kind,
        JSON.stringify(input.launch),
        input.createdBy ?? null,
        createdAt,
        updatedAt,
      );
    return (await this.getFactorySchedule(input.id))!;
  }

  async listFactorySchedules(factoryId: string): Promise<FactoryScheduleRecord[]> {
    const rows = this.sqlite
      .query<Record<string, unknown>, [string]>(
        `SELECT * FROM factory_schedules WHERE factory_id = ? ORDER BY created_at DESC, id DESC`,
      )
      .all(factoryId);
    return rows.map(mapFactoryScheduleRow);
  }

  async listEnabledFactorySchedules(): Promise<FactoryScheduleRecord[]> {
    const rows = this.sqlite
      .query<Record<string, unknown>, []>(
        `SELECT * FROM factory_schedules WHERE enabled = 1 ORDER BY created_at ASC, id ASC`,
      )
      .all();
    return rows.map(mapFactoryScheduleRow);
  }

  async getFactorySchedule(id: string): Promise<FactoryScheduleRecord | null> {
    const row = this.sqlite
      .query<Record<string, unknown>, [string]>(
        `SELECT * FROM factory_schedules WHERE id = ? LIMIT 1`,
      )
      .get(id);
    return row ? mapFactoryScheduleRow(row) : null;
  }

  async updateFactorySchedule(
    id: string,
    patch: FactorySchedulePatch,
  ): Promise<FactoryScheduleRecord | null> {
    const sets: string[] = [];
    const params: unknown[] = [];
    const add = (column: string, value: unknown) => {
      sets.push(`${column} = ?`);
      params.push(value);
    };
    if (patch.name !== undefined) add("name", patch.name);
    if (patch.description !== undefined) add("description", patch.description);
    if (patch.cron !== undefined) add("cron", patch.cron);
    if (patch.enabled !== undefined) add("enabled", patch.enabled ? 1 : 0);
    if (patch.kind !== undefined) add("kind", patch.kind);
    if (patch.launch !== undefined) add("launch_json", JSON.stringify(patch.launch));
    if (patch.lastRunAt !== undefined) {
      add("last_run_at", patch.lastRunAt === null ? null : normalizeIso(patch.lastRunAt));
    }
    if (patch.lastRunId !== undefined) add("last_run_id", patch.lastRunId);
    if (patch.lastError !== undefined) add("last_error", patch.lastError);
    if (patch.updatedAt !== undefined) add("updated_at", normalizeIso(patch.updatedAt));
    if (sets.length === 0) return this.getFactorySchedule(id);
    params.push(id);
    const res = this.sqlite
      .query(`UPDATE factory_schedules SET ${sets.join(", ")} WHERE id = ?`)
      .run(...(params as never[]));
    if (res.changes === 0) return null;
    return this.getFactorySchedule(id);
  }

  async deleteFactorySchedule(id: string): Promise<boolean> {
    const res = this.sqlite
      .query(`DELETE FROM factory_schedules WHERE id = ?`)
      .run(id);
    return res.changes > 0;
  }

  // -------------------------------------------------------------------------
  // Dynamic Workflows
  // -------------------------------------------------------------------------

  async createWorkflowJob(input: WorkflowJobInput): Promise<WorkflowJobRecord> {
    const createdAt = normalizeIso(input.createdAt);
    const updatedAt = normalizeIso(input.updatedAt ?? input.createdAt);
    this.sqlite
      .query(
        `INSERT INTO workflow_jobs
         (id, parent_run_id, factory_id, plan_revision, status, script, args_json, limits_json,
          graph_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.parentRunId,
        input.factoryId ?? null,
        input.planRevision,
        input.status ?? "queued",
        input.script,
        JSON.stringify(input.args ?? {}),
        JSON.stringify(input.limits ?? {}),
        input.graph !== undefined ? JSON.stringify(input.graph) : null,
        createdAt,
        updatedAt,
      );
    return (await this.getWorkflowJob(input.id))!;
  }

  async getWorkflowJob(id: string): Promise<WorkflowJobRecord | null> {
    const row = this.sqlite
      .query<Record<string, unknown>, [string]>(
        `SELECT * FROM workflow_jobs WHERE id = ? LIMIT 1`,
      )
      .get(id);
    return row ? mapWorkflowJobRow(row) : null;
  }

  async listWorkflowJobsForRun(parentRunId: string): Promise<WorkflowJobRecord[]> {
    const rows = this.sqlite
      .query<Record<string, unknown>, [string]>(
        `SELECT * FROM workflow_jobs WHERE parent_run_id = ? ORDER BY created_at ASC, id ASC`,
      )
      .all(parentRunId);
    return rows.map(mapWorkflowJobRow);
  }

  async claimNextWorkflowJob(
    leaseOwner: string,
    leaseTtlMs: number,
  ): Promise<WorkflowJobRecord | null> {
    const now = Date.now();
    const nowIso = normalizeIso(new Date(now).toISOString());
    const expiresIso = normalizeIso(new Date(now + leaseTtlMs).toISOString());
    const claim = this.sqlite.transaction((): string | null => {
      const row = this.sqlite
        .query<{ id: string }, [string, string]>(
          `SELECT id FROM workflow_jobs
           WHERE ((status = 'queued' AND (lease_expires_at IS NULL OR lease_expires_at <= ?))
             OR (status = 'running' AND (lease_expires_at IS NULL OR lease_expires_at <= ?)))
           ORDER BY created_at ASC, id ASC
           LIMIT 1`,
        )
        .get(nowIso, nowIso);
      if (!row) return null;
      this.sqlite
        .query(
          `UPDATE workflow_jobs
           SET status = 'running', lease_owner = ?, lease_expires_at = ?,
               started_at = COALESCE(started_at, ?), updated_at = ?
           WHERE id = ?`,
        )
        .run(leaseOwner, expiresIso, nowIso, nowIso, row.id);
      return row.id;
    });
    const id = claim();
    return id ? this.getWorkflowJob(id) : null;
  }

  async renewWorkflowJobLease(
    id: string,
    leaseOwner: string,
    leaseTtlMs: number,
  ): Promise<boolean> {
    const now = Date.now();
    const expiresIso = normalizeIso(new Date(now + leaseTtlMs).toISOString());
    const nowIso = normalizeIso(new Date(now).toISOString());
    const res = this.sqlite
      .query(
        `UPDATE workflow_jobs SET lease_expires_at = ?, updated_at = ?
         WHERE id = ? AND lease_owner = ? AND status = 'running'`,
      )
      .run(expiresIso, nowIso, id, leaseOwner);
    return res.changes > 0;
  }

  async updateWorkflowJob(
    id: string,
    patch: WorkflowJobPatch,
  ): Promise<WorkflowJobRecord | null> {
    const sets: string[] = [];
    const params: unknown[] = [];
    const add = (column: string, value: unknown) => {
      sets.push(`${column} = ?`);
      params.push(value);
    };
    if (patch.status !== undefined) add("status", patch.status);
    if (patch.result !== undefined) add("result_json", JSON.stringify(patch.result));
    if (patch.error !== undefined) add("error", patch.error);
    if (patch.leaseOwner !== undefined) add("lease_owner", patch.leaseOwner);
    if (patch.leaseExpiresAt !== undefined) {
      add("lease_expires_at", patch.leaseExpiresAt === null ? null : normalizeIso(patch.leaseExpiresAt));
    }
    if (patch.startedAt !== undefined) {
      add("started_at", patch.startedAt === null ? null : normalizeIso(patch.startedAt));
    }
    if (patch.finishedAt !== undefined) {
      add("finished_at", patch.finishedAt === null ? null : normalizeIso(patch.finishedAt));
    }
    if (patch.updatedAt !== undefined) add("updated_at", normalizeIso(patch.updatedAt));
    if (sets.length === 0) return this.getWorkflowJob(id);
    params.push(id);
    const res = this.sqlite
      .query(`UPDATE workflow_jobs SET ${sets.join(", ")} WHERE id = ?`)
      .run(...(params as never[]));
    if (res.changes === 0) return null;
    return this.getWorkflowJob(id);
  }

  async commitWorkflowJob(input: WorkflowJobCompletion) {
    return this.sqlite.transaction(() => {
      const row = this.sqlite.query("SELECT * FROM workflow_jobs WHERE id = ?").get(input.jobId);
      if (!row) return null;
      let job = mapWorkflowJobRow(row as Record<string, unknown>);
      const action = jobCompletionAction(job, input);
      if (action === "ignore") return { job, events: [] };
      const at = normalizeIso(input.finishedAt);
      if (action === "resume") {
        const recorded = this.sqlite.query(
          `SELECT 1 FROM events WHERE run_id = ? AND kind = 'workflow_job_completed'
           AND json_extract(payload_json, '$.jobId') = ? LIMIT 1`,
        ).get(job.parentRunId, job.id);
        if (recorded) return { job, events: [] };
      } else {
        const updated = this.sqlite.query(
          `UPDATE workflow_jobs SET status = ?, result_json = ?, error = ?, finished_at = ?,
           updated_at = ?, lease_owner = NULL, lease_expires_at = NULL WHERE id = ? RETURNING *`,
        ).get(input.status, input.status === "completed" ? JSON.stringify(input.result ?? null) : null,
          input.status === "completed" ? null : input.error ?? null, at, at, job.id);
        job = mapWorkflowJobRow(updated as Record<string, unknown>);
      }
      const cancelled = input.status === "completed" ? [] : this.sqlite.query(
        `UPDATE workflow_steps SET status = 'cancelled', result_json = NULL, error = ?, finished_at = ?
         WHERE job_id = ? AND status IN ('pending', 'running') RETURNING *`,
      ).all(input.error ?? null, at, job.id) as Record<string, unknown>[];
      const events = jobCompletionEvents(job, cancelled.map(mapWorkflowStepRow), input)
        .map((event) => this.insertEvent(event));
      return { job, events };
    }).immediate();
  }

  async cancelWorkflowJobsForRun(
    parentRunId: string,
    finishedAt: string,
  ): Promise<WorkflowJobRecord[]> {
    const at = normalizeIso(finishedAt);
    const tx = this.sqlite.transaction((): string[] => {
      const rows = this.sqlite
        .query<{ id: string }, [string]>(
          `SELECT id FROM workflow_jobs
           WHERE parent_run_id = ? AND status IN ('queued', 'running')
           ORDER BY created_at ASC, id ASC`,
        )
        .all(parentRunId);
      if (rows.length === 0) return [];
      this.sqlite
        .query(
          `UPDATE workflow_jobs
           SET status = 'cancelled', finished_at = ?, updated_at = ?,
               lease_owner = NULL, lease_expires_at = NULL
           WHERE parent_run_id = ? AND status IN ('queued', 'running')`,
        )
        .run(at, at, parentRunId);
      return rows.map((row) => row.id);
    });
    const ids = tx();
    const jobs: WorkflowJobRecord[] = [];
    for (const id of ids) {
      const job = await this.getWorkflowJob(id);
      if (job) jobs.push(job);
    }
    return jobs;
  }

  async addWorkflowWorkers(workers: WorkflowWorkerRecord[]): Promise<void> {
    const stmt = this.sqlite.query(
      `INSERT OR IGNORE INTO workflow_workers
       (id, job_id, parent_run_id, name, spec_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (const worker of workers) {
      stmt.run(
        worker.id,
        worker.jobId,
        worker.parentRunId,
        worker.name,
        JSON.stringify(worker.spec),
        normalizeIso(worker.createdAt),
      );
    }
  }

  async listWorkflowWorkers(jobId: string): Promise<WorkflowWorkerRecord[]> {
    const rows = this.sqlite
      .query<Record<string, unknown>, [string]>(
        `SELECT * FROM workflow_workers WHERE job_id = ? ORDER BY created_at ASC, id ASC`,
      )
      .all(jobId);
    return rows.map(mapWorkflowWorkerRow);
  }

  private getWorkflowStepById(id: string): WorkflowStepRecord | null {
    const row = this.sqlite
      .query<Record<string, unknown>, [string]>(
        `SELECT * FROM workflow_steps WHERE id = ? LIMIT 1`,
      )
      .get(id);
    return row ? mapWorkflowStepRow(row) : null;
  }

  async upsertWorkflowStep(step: WorkflowStepRecord): Promise<WorkflowStepRecord>;
  async upsertWorkflowStep(step: WorkflowStepRecord, leaseOwner: string): Promise<WorkflowStepRecord | null>;
  async upsertWorkflowStep(step: WorkflowStepRecord, leaseOwner?: string): Promise<WorkflowStepRecord | null> {
    const row = this.sqlite
      .query(
        `INSERT INTO workflow_steps
         (id, job_id, parent_run_id, ordinal, call_hash, worker_name, title, node_id, prompt, schema_json,
          changes, child_run_id, status, result_json, error, usage_json, created_at, started_at, finished_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
         WHERE ? IS NULL OR EXISTS (SELECT 1 FROM workflow_jobs
           WHERE id = ? AND status = 'running' AND lease_owner = ?)
         ON CONFLICT(job_id, ordinal) DO UPDATE SET
           call_hash = excluded.call_hash,
           worker_name = excluded.worker_name,
           title = excluded.title,
           node_id = excluded.node_id,
           prompt = excluded.prompt,
           schema_json = excluded.schema_json,
           changes = excluded.changes,
           child_run_id = excluded.child_run_id,
           status = excluded.status,
           result_json = excluded.result_json,
           error = excluded.error,
           usage_json = excluded.usage_json,
           started_at = excluded.started_at,
           finished_at = excluded.finished_at
         WHERE ? IS NULL OR workflow_steps.call_hash <> excluded.call_hash
           OR (workflow_steps.status IN ('pending', 'running') AND workflow_steps.child_run_id IS NULL)
         RETURNING *`,
      )
      .get(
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
        normalizeIso(step.createdAt),
        step.startedAt ? normalizeIso(step.startedAt) : null,
        step.finishedAt ? normalizeIso(step.finishedAt) : null,
        leaseOwner ?? null,
        step.jobId,
        leaseOwner ?? null,
        leaseOwner ?? null,
      );
    return row ? mapWorkflowStepRow(row as Record<string, unknown>) : null;
  }

  async getWorkflowStepByOrdinal(
    jobId: string,
    ordinal: number,
  ): Promise<WorkflowStepRecord | null> {
    const row = this.sqlite
      .query<Record<string, unknown>, [string, number]>(
        `SELECT * FROM workflow_steps WHERE job_id = ? AND ordinal = ? LIMIT 1`,
      )
      .get(jobId, ordinal);
    return row ? mapWorkflowStepRow(row) : null;
  }

  async listWorkflowSteps(jobId: string): Promise<WorkflowStepRecord[]> {
    const rows = this.sqlite
      .query<Record<string, unknown>, [string]>(
        `SELECT * FROM workflow_steps WHERE job_id = ? ORDER BY ordinal ASC`,
      )
      .all(jobId);
    return rows.map(mapWorkflowStepRow);
  }

  async updateWorkflowStep(
    id: string,
    patch: WorkflowStepPatch,
    guard?: { callHash: string; leaseOwner: string },
  ): Promise<WorkflowStepRecord | null> {
    const sets: string[] = [];
    const params: unknown[] = [];
    const add = (column: string, value: unknown) => {
      sets.push(`${column} = ?`);
      params.push(value);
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
    if (patch.startedAt !== undefined) {
      add("started_at", patch.startedAt === null ? null : normalizeIso(patch.startedAt));
    }
    if (patch.finishedAt !== undefined) {
      add("finished_at", patch.finishedAt === null ? null : normalizeIso(patch.finishedAt));
    }
    if (sets.length === 0) return this.getWorkflowStepById(id);
    params.push(id);
    let where = "id = ?";
    if (guard) {
      params.push(guard.callHash, guard.leaseOwner);
      where += ` AND call_hash = ? AND status IN ('pending', 'running')
        AND EXISTS (SELECT 1 FROM workflow_jobs WHERE id = workflow_steps.job_id
          AND status = 'running' AND lease_owner = ?)`;
      if (patch.childRunId !== undefined) {
        params.push(patch.childRunId);
        where += " AND (child_run_id IS NULL OR child_run_id = ?)";
      }
    }
    const row = this.sqlite
      .query(`UPDATE workflow_steps SET ${sets.join(", ")} WHERE ${where} RETURNING *`)
      .get(...(params as never[]));
    return row ? mapWorkflowStepRow(row as Record<string, unknown>) : null;
  }

  async commitWorkflowStep(input: WorkflowStepCompletion) {
    const { step, status, usage } = input;
    return this.sqlite.transaction(() => {
      const row = this.sqlite.query(
        `UPDATE workflow_steps SET status = ?, result_json = ?, error = ?,
         usage_json = COALESCE(?, usage_json), finished_at = ?
         WHERE id = ? AND job_id = ? AND ordinal = ? AND call_hash = ? AND status IN ('pending', 'running')
         AND (? IS NULL OR EXISTS (SELECT 1 FROM workflow_jobs
           WHERE id = workflow_steps.job_id AND status = 'running' AND lease_owner = ?))
         RETURNING *`,
      ).get(status, status === "succeeded" && input.result !== undefined ? JSON.stringify(input.result) : null,
        status === "succeeded" ? null : input.error ?? null, usage ? JSON.stringify(usage) : null,
        normalizeIso(input.finishedAt), step.id, step.jobId, step.ordinal, step.callHash,
        input.leaseOwner ?? null, input.leaseOwner ?? null);
      if (!row) return stepWinner(this.getWorkflowStepById(step.id), input);
      const updated = mapWorkflowStepRow(row as Record<string, unknown>);
      return { step: updated, event: this.insertEvent(stepCompletionEvent(updated, input)) };
    }).immediate();
  }

  async deleteWorkflowStepsAfterOrdinal(jobId: string, ordinal: number): Promise<number> {
    const res = this.sqlite
      .query(`DELETE FROM workflow_steps WHERE job_id = ? AND ordinal > ?`)
      .run(jobId, ordinal);
    return res.changes;
  }

  async createNotificationSubscription(
    input: NotificationSubscriptionInput,
  ): Promise<NotificationSubscriptionRecord> {
    const createdAt = normalizeIso(input.createdAt);
    const updatedAt = normalizeIso(input.updatedAt ?? input.createdAt);
    this.sqlite
      .query(
        `INSERT INTO notification_subscriptions
         (id, factory_id, kind, name, url, secret_ciphertext, secret_last4, events_json, format, enabled, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.factoryId,
        input.kind,
        input.name,
        input.url,
        input.secretCiphertext ?? null,
        input.secretLast4 ?? null,
        JSON.stringify(input.events),
        input.format,
        input.enabled === false ? 0 : 1,
        input.createdBy ?? null,
        createdAt,
        updatedAt,
      );
    return (await this.getNotificationSubscription(input.id))!;
  }

  async listNotificationSubscriptions(factoryId: string): Promise<NotificationSubscriptionRecord[]> {
    const rows = this.sqlite
      .query<Record<string, unknown>, [string]>(
        `SELECT * FROM notification_subscriptions WHERE factory_id = ? ORDER BY created_at DESC, id DESC`,
      )
      .all(factoryId);
    return rows.map(mapNotificationSubscriptionRow);
  }

  async getNotificationSubscription(id: string): Promise<NotificationSubscriptionRecord | null> {
    const row = this.sqlite
      .query<Record<string, unknown>, [string]>(
        `SELECT * FROM notification_subscriptions WHERE id = ? LIMIT 1`,
      )
      .get(id);
    return row ? mapNotificationSubscriptionRow(row) : null;
  }

  async updateNotificationSubscription(
    id: string,
    patch: NotificationSubscriptionPatch,
  ): Promise<NotificationSubscriptionRecord | null> {
    const sets: string[] = [];
    const params: unknown[] = [];
    if (patch.name !== undefined) {
      sets.push("name = ?");
      params.push(patch.name);
    }
    if (patch.url !== undefined) {
      sets.push("url = ?");
      params.push(patch.url);
    }
    if (patch.secretCiphertext !== undefined) {
      sets.push("secret_ciphertext = ?");
      params.push(patch.secretCiphertext);
    }
    if (patch.secretLast4 !== undefined) {
      sets.push("secret_last4 = ?");
      params.push(patch.secretLast4);
    }
    if (patch.events !== undefined) {
      sets.push("events_json = ?");
      params.push(JSON.stringify(patch.events));
    }
    if (patch.enabled !== undefined) {
      sets.push("enabled = ?");
      params.push(patch.enabled ? 1 : 0);
    }
    sets.push("updated_at = ?");
    params.push(normalizeIso(patch.updatedAt ?? new Date().toISOString()));
    params.push(id);
    const res = this.sqlite
      .query(`UPDATE notification_subscriptions SET ${sets.join(", ")} WHERE id = ?`)
      .run(...(params as never[]));
    if (res.changes === 0) return null;
    return this.getNotificationSubscription(id);
  }

  async deleteNotificationSubscription(id: string): Promise<boolean> {
    const res = this.sqlite
      .query(`DELETE FROM notification_subscriptions WHERE id = ?`)
      .run(id);
    return res.changes > 0;
  }

  async enqueueNotificationDelivery(
    input: NotificationDeliveryInput,
  ): Promise<NotificationDeliveryRecord> {
    const createdAt = normalizeIso(input.createdAt);
    this.sqlite
      .query(
        `INSERT OR IGNORE INTO notification_deliveries
         (id, subscription_id, factory_id, event_id, event_type, payload_json, status, attempt, http_status, error, response_ms, next_attempt_at, created_at, delivered_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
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
        createdAt,
        input.deliveredAt ?? null,
      );
    const existing = this.sqlite
      .query<Record<string, unknown>, [string, string]>(
        `SELECT * FROM notification_deliveries WHERE subscription_id = ? AND event_id = ? LIMIT 1`,
      )
      .get(input.subscriptionId, input.eventId);
    return mapNotificationDeliveryRow(existing!);
  }

  async claimDueNotificationDeliveries(
    now: string,
    limit = 20,
  ): Promise<NotificationDeliveryRecord[]> {
    const nowIso = normalizeIso(now);
    const tx = this.sqlite.transaction(() => {
      const rows = this.sqlite
        .query<Record<string, unknown>, [string, string, number]>(
          `SELECT * FROM notification_deliveries
           WHERE (status = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at <= ?))
              OR (status = 'failed' AND next_attempt_at IS NOT NULL AND next_attempt_at <= ?)
           ORDER BY created_at ASC, id ASC
           LIMIT ?`,
        )
        .all(nowIso, nowIso, limit);
      if (rows.length === 0) return [] as NotificationDeliveryRecord[];
      const update = this.sqlite.query(
        `UPDATE notification_deliveries SET status = 'delivering' WHERE id = ?`,
      );
      for (const row of rows) update.run(String(row.id));
      return rows.map((row) => ({ ...mapNotificationDeliveryRow(row), status: "delivering" as const }));
    });
    return tx.immediate();
  }

  async completeNotificationDelivery(
    id: string,
    completion: NotificationDeliveryCompletion,
  ): Promise<NotificationDeliveryRecord | null> {
    const res = this.sqlite
      .query(
        `UPDATE notification_deliveries
         SET status = 'delivered', http_status = ?, response_ms = ?, error = NULL,
             next_attempt_at = NULL, delivered_at = ?
         WHERE id = ?`,
      )
      .run(
        completion.httpStatus ?? null,
        completion.responseMs ?? null,
        normalizeIso(completion.deliveredAt),
        id,
      );
    if (res.changes === 0) return null;
    return this.getNotificationDelivery(id);
  }

  async failNotificationDelivery(
    id: string,
    failure: NotificationDeliveryFailure,
  ): Promise<NotificationDeliveryRecord | null> {
    const res = this.sqlite
      .query(
        `UPDATE notification_deliveries
         SET status = ?, attempt = ?, http_status = ?, error = ?, response_ms = ?, next_attempt_at = ?
         WHERE id = ?`,
      )
      .run(
        failure.status,
        failure.attempt,
        failure.httpStatus ?? null,
        failure.error ?? null,
        failure.responseMs ?? null,
        failure.nextAttemptAt ?? null,
        id,
      );
    if (res.changes === 0) return null;
    return this.getNotificationDelivery(id);
  }

  async listNotificationDeliveries(
    subscriptionId: string,
    limit = 20,
  ): Promise<NotificationDeliveryRecord[]> {
    const rows = this.sqlite
      .query<Record<string, unknown>, [string, number]>(
        `SELECT * FROM notification_deliveries WHERE subscription_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .all(subscriptionId, limit);
    return rows.map(mapNotificationDeliveryRow);
  }

  async getNotificationDelivery(id: string): Promise<NotificationDeliveryRecord | null> {
    const row = this.sqlite
      .query<Record<string, unknown>, [string]>(
        `SELECT * FROM notification_deliveries WHERE id = ? LIMIT 1`,
      )
      .get(id);
    return row ? mapNotificationDeliveryRow(row) : null;
  }

  async replayNotificationDelivery(
    id: string,
    now: string,
  ): Promise<NotificationDeliveryRecord | null> {
    const res = this.sqlite
      .query(
        `UPDATE notification_deliveries
         SET status = 'pending', attempt = 0, http_status = NULL, error = NULL,
             response_ms = NULL, next_attempt_at = ?, delivered_at = NULL
         WHERE id = ? AND status IN ('failed', 'dead')`,
      )
      .run(normalizeIso(now), id);
    if (res.changes === 0) return null;
    return this.getNotificationDelivery(id);
  }

  async nextNotificationSequence(factoryId: string): Promise<number> {
    const key = `notification_sequence:${factoryId}`;
    const row = this.sqlite
      .query<{ value: string }, [string]>(
        `INSERT INTO settings (name, value) VALUES (?, '1')
         ON CONFLICT(name) DO UPDATE SET value = CAST(CAST(settings.value AS INTEGER) + 1 AS TEXT)
         RETURNING value`,
      )
      .get(key);
    return Number(row!.value);
  }
}
