-- Scorers whose model gave no answer that can be used, and why

CREATE TABLE IF NOT EXISTS missing_scores (
  target_id TEXT NOT NULL,
  scorer_name TEXT NOT NULL,
  task_id TEXT REFERENCES tasks(id),
  run_id TEXT,
  stage_name TEXT,
  model TEXT,
  reason TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (target_id, scorer_name)
);
CREATE INDEX IF NOT EXISTS pg_idx_missing_scores_task ON missing_scores (task_id);

ALTER TABLE benchmark_trials ADD COLUMN IF NOT EXISTS is_scored BOOLEAN NOT NULL DEFAULT TRUE;
