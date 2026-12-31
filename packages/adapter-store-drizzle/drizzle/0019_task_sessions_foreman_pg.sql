-- Worker sessions + agent foreman: task sessions, run session ids, question gates.
-- Idempotent DDL safe to run on every Control Plane replica startup.

DO $migration$
BEGIN
  IF to_regclass('blueprint_run_sessions') IS NULL THEN
    EXECUTE $ddl$
      CREATE TABLE IF NOT EXISTS task_sessions (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id),
        worker_name TEXT NOT NULL,
        is_root BOOLEAN NOT NULL DEFAULT FALSE,
        parent_session_id TEXT,
        scope_path JSONB NOT NULL DEFAULT '[]'::jsonb,
        primary_run_id TEXT,
        harness_session_id TEXT,
        latest_snapshot_key TEXT,
        latest_run_id TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_task_sessions_task ON task_sessions (task_id);
      CREATE INDEX IF NOT EXISTS idx_task_sessions_worker ON task_sessions (task_id, worker_name);
    $ddl$;
  END IF;
END $migration$;

ALTER TABLE runs ADD COLUMN IF NOT EXISTS session_id TEXT;
CREATE INDEX IF NOT EXISTS idx_runs_session ON runs (session_id);

ALTER TABLE gates ADD COLUMN IF NOT EXISTS kind TEXT;
