-- Slice 9 & 10: Standalone Run Scoring, Multi-Agent Mailbox, and Benchmark Suite Persistence

DO $migration$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'scores' AND column_name = 'task_id'
  ) THEN
    EXECUTE $ddl$ALTER TABLE scores ALTER COLUMN task_id DROP NOT NULL$ddl$;
  END IF;
END $migration$;
CREATE INDEX IF NOT EXISTS pg_idx_scores_run ON scores (run_id);

CREATE TABLE IF NOT EXISTS run_mailbox (
  id TEXT PRIMARY KEY,
  from_run_id TEXT NOT NULL,
  to_run_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'message',
  body TEXT NOT NULL,
  read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS pg_idx_run_mailbox_to ON run_mailbox (to_run_id, created_at);
CREATE INDEX IF NOT EXISTS pg_idx_run_mailbox_from ON run_mailbox (from_run_id, created_at);

CREATE TABLE IF NOT EXISTS benchmark_runs (
  id TEXT PRIMARY KEY,
  suite_slug TEXT NOT NULL,
  suite_name TEXT NOT NULL,
  factory_name TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS pg_idx_benchmark_runs_suite ON benchmark_runs (suite_slug, created_at);

CREATE TABLE IF NOT EXISTS benchmark_trials (
  id TEXT PRIMARY KEY,
  benchmark_run_id TEXT NOT NULL REFERENCES benchmark_runs(id) ON DELETE CASCADE,
  suite_slug TEXT NOT NULL,
  config_name TEXT NOT NULL,
  task_slug TEXT NOT NULL,
  run_id TEXT,
  status TEXT NOT NULL,
  score DOUBLE PRECISION NOT NULL,
  passed BOOLEAN NOT NULL,
  rationale TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  usage JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS pg_idx_benchmark_trials_run ON benchmark_trials (benchmark_run_id, config_name, task_slug);
