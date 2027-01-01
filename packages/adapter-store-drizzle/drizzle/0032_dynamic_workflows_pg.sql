-- Dynamic Workflows: durable jobs, job-scoped dynamic workers, and steps. Idempotent DDL safe on
-- every server startup.

CREATE TABLE IF NOT EXISTS workflow_jobs (
  id TEXT PRIMARY KEY,
  parent_run_id TEXT NOT NULL,
  factory_id TEXT,
  plan_revision INTEGER NOT NULL,
  status TEXT NOT NULL,
  script TEXT NOT NULL,
  args_json TEXT NOT NULL DEFAULT '{}',
  limits_json TEXT NOT NULL DEFAULT '{}',
  result_json TEXT,
  error TEXT,
  lease_owner TEXT,
  lease_expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_workflow_jobs_parent
  ON workflow_jobs (parent_run_id, created_at);
CREATE INDEX IF NOT EXISTS idx_workflow_jobs_status_lease
  ON workflow_jobs (status, lease_expires_at);

CREATE TABLE IF NOT EXISTS workflow_workers (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  parent_run_id TEXT NOT NULL,
  name TEXT NOT NULL,
  spec_json TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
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
  prompt TEXT NOT NULL,
  schema_json TEXT,
  changes TEXT NOT NULL,
  child_run_id TEXT,
  status TEXT NOT NULL,
  result_json TEXT,
  error TEXT,
  usage_json TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  UNIQUE (job_id, ordinal)
);
CREATE INDEX IF NOT EXISTS idx_workflow_steps_job_ordinal ON workflow_steps (job_id, ordinal);
