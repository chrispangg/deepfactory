-- Initial PostgreSQL migration for DeepFactory StateStore (6-table explicit Blueprint FSM)

CREATE TABLE IF NOT EXISTS factory_snapshots (
  id TEXT PRIMARY KEY,
  factory_name TEXT NOT NULL,
  git_sha TEXT,
  compiled_ir JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  snapshot_id TEXT NOT NULL REFERENCES factory_snapshots(id),
  trigger_source TEXT NOT NULL,
  trigger_payload JSONB,
  prompt TEXT NOT NULL,
  status TEXT NOT NULL,
  scope_stack JSONB NOT NULL,
  lease_owner TEXT,
  lease_expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
DO $migration$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'tasks' AND column_name = 'snapshot_id'
  ) THEN
    EXECUTE $ddl$CREATE INDEX IF NOT EXISTS pg_idx_tasks_status_updated ON tasks (status, updated_at)$ddl$;
  END IF;
END $migration$;

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  parent_run_id TEXT,
  scope_path JSONB NOT NULL,
  stage_name TEXT,
  worker_name TEXT NOT NULL,
  harness_type TEXT NOT NULL,
  harness_session_id TEXT,
  sandbox_target TEXT,
  status TEXT NOT NULL,
  inputs JSONB,
  outputs JSONB,
  usage JSONB,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ
);
DO $migration$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'runs' AND column_name = 'task_id'
  ) THEN
    EXECUTE $ddl$CREATE INDEX IF NOT EXISTS pg_idx_runs_task ON runs (task_id)$ddl$;
  END IF;
END $migration$;

CREATE TABLE IF NOT EXISTS gates (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  run_id TEXT NOT NULL REFERENCES runs(id),
  stage_name TEXT NOT NULL,
  gate_name TEXT NOT NULL,
  prompt TEXT NOT NULL,
  expected_outputs TEXT NOT NULL,
  status TEXT NOT NULL,
  response_answer TEXT,
  response_note TEXT,
  answered_by TEXT,
  checkpoint_key TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  answered_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS pg_idx_gates_status ON gates (status);
DO $migration$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'gates' AND column_name = 'task_id'
  ) THEN
    EXECUTE $ddl$CREATE INDEX IF NOT EXISTS pg_idx_gates_task ON gates (task_id)$ddl$;
  END IF;
END $migration$;

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  run_id TEXT,
  stage_name TEXT,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload JSONB NOT NULL,
  ts TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
DO $migration$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'events' AND column_name = 'task_id'
  ) THEN
    EXECUTE $ddl$CREATE INDEX IF NOT EXISTS pg_idx_events_task_seq ON events (task_id, seq)$ddl$;
  END IF;
END $migration$;

CREATE TABLE IF NOT EXISTS scores (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  run_id TEXT,
  stage_name TEXT,
  scorer_name TEXT NOT NULL,
  label TEXT NOT NULL,
  score DOUBLE PRECISION NOT NULL,
  passed BOOLEAN NOT NULL,
  rationale TEXT NOT NULL,
  model_used TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
DO $migration$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'scores' AND column_name = 'task_id'
  ) THEN
    EXECUTE $ddl$CREATE INDEX IF NOT EXISTS pg_idx_scores_task ON scores (task_id)$ddl$;
  END IF;
END $migration$;
