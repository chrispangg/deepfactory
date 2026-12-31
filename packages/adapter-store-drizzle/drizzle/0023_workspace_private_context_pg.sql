-- Phase 2 ticket 2: per-(user, workspace) private Factory Manager context.
-- Scope legacy unscoped workspace messages/events/summary to the workspace owner on migration.

ALTER TABLE workspace_messages ADD COLUMN IF NOT EXISTS user_id TEXT;
ALTER TABLE coordinator_events ADD COLUMN IF NOT EXISTS user_id TEXT;
ALTER TABLE user_questions ADD COLUMN IF NOT EXISTS user_id TEXT;

CREATE INDEX IF NOT EXISTS idx_workspace_messages_ws_user_seq
  ON workspace_messages (workspace_id, user_id, seq);

CREATE TABLE IF NOT EXISTS workspace_user_context (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  preferences_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  session_summary TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_workspace_user_context_ws_user
  ON workspace_user_context (workspace_id, user_id);
