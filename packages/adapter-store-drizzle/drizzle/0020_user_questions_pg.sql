-- Agent AskUserQuestion records: structured multiple-choice questions and their answers.
-- Idempotent DDL safe to run on every Control Plane replica startup.

CREATE TABLE IF NOT EXISTS user_questions (
  id TEXT PRIMARY KEY,
  run_id TEXT,
  task_id TEXT,
  workspace_id TEXT,
  questions_json JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  answers_json JSONB,
  answered_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  answered_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS pg_idx_user_questions_status ON user_questions (status);
CREATE INDEX IF NOT EXISTS pg_idx_user_questions_run ON user_questions (run_id);
CREATE INDEX IF NOT EXISTS pg_idx_user_questions_task ON user_questions (task_id);
CREATE INDEX IF NOT EXISTS pg_idx_user_questions_workspace ON user_questions (workspace_id);
