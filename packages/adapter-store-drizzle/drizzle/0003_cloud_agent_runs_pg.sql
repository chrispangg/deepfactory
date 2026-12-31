-- Slice 7/8: First-class Cloud Agent Runs, standalone events, leases, cancellation, and run_messages

DO $migration$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'runs' AND column_name = 'task_id'
  ) THEN
    EXECUTE $ddl$ALTER TABLE runs ALTER COLUMN task_id DROP NOT NULL$ddl$;
  END IF;
END $migration$;
DO $migration$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'events' AND column_name = 'task_id'
  ) THEN
    EXECUTE $ddl$ALTER TABLE events ALTER COLUMN task_id DROP NOT NULL$ddl$;
  END IF;
END $migration$;

ALTER TABLE runs
  ADD COLUMN IF NOT EXISTS title TEXT,
  ADD COLUMN IF NOT EXISTS trigger_source TEXT NOT NULL DEFAULT 'blueprint',
  ADD COLUMN IF NOT EXISTS external_ref TEXT,
  ADD COLUMN IF NOT EXISTS model TEXT,
  ADD COLUMN IF NOT EXISTS reasoning_level TEXT,
  ADD COLUMN IF NOT EXISTS runner_name TEXT,
  ADD COLUMN IF NOT EXISTS repo_spec JSONB,
  ADD COLUMN IF NOT EXISTS workspace_snapshot_key TEXT,
  ADD COLUMN IF NOT EXISTS git_outcome JSONB,
  ADD COLUMN IF NOT EXISTS lease_owner TEXT,
  ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cancel_requested_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS error_code TEXT,
  ADD COLUMN IF NOT EXISTS error_message TEXT,
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

DO $migration$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'runs' AND column_name = 'definition_name'
  ) THEN
    EXECUTE $ddl$ALTER TABLE runs ADD COLUMN IF NOT EXISTS factory_name TEXT$ddl$;
  END IF;
END $migration$;

CREATE INDEX IF NOT EXISTS pg_idx_runs_status_updated ON runs (status, updated_at);
CREATE INDEX IF NOT EXISTS pg_idx_runs_external_ref ON runs (external_ref) WHERE external_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS pg_idx_runs_parent ON runs (parent_run_id) WHERE parent_run_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS pg_idx_events_run_seq ON events (run_id, seq);

CREATE TABLE IF NOT EXISTS run_messages (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  role TEXT NOT NULL,
  author TEXT,
  content TEXT NOT NULL,
  status TEXT NOT NULL,
  snapshot_key TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS pg_idx_run_messages_run_seq ON run_messages (run_id, seq);
