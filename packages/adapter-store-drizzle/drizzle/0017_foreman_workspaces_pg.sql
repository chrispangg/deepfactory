-- Foreman Coordinator workspaces, durable conversation history, and wake event inbox.
-- Supports 0..N attached repositories via repos_json and multi-replica leasing.

DO $migration$
BEGIN
  IF to_regclass('factories') IS NULL THEN
    EXECUTE $ddl$
      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        goal TEXT,
        instructions TEXT,
        factory_choice TEXT NOT NULL DEFAULT 'auto',
        factory_name TEXT,
        factory_source_json TEXT,
        repos_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'active',
        version INTEGER NOT NULL DEFAULT 0,
        lease_owner TEXT,
        lease_expires_at TIMESTAMPTZ,
        last_wake_at TIMESTAMPTZ,
        wake_count_window INTEGER NOT NULL DEFAULT 0,
        wake_window_started_at TIMESTAMPTZ,
        session_summary TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_workspaces_status_updated ON workspaces (status, updated_at DESC);

      CREATE TABLE IF NOT EXISTS workspace_messages (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        tool_calls_json TEXT,
        trigger_event_ids_json TEXT,
        usage_json TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (workspace_id, seq)
      );
      CREATE INDEX IF NOT EXISTS idx_workspace_messages_ws_seq ON workspace_messages (workspace_id, seq);

      CREATE TABLE IF NOT EXISTS coordinator_events (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        dedupe_key TEXT,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        error_message TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        processed_at TIMESTAMPTZ
      );
      CREATE INDEX IF NOT EXISTS idx_coord_events_ws_status_avail ON coordinator_events (workspace_id, status, available_at);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_coord_events_dedupe ON coordinator_events (workspace_id, dedupe_key) WHERE dedupe_key IS NOT NULL;

      ALTER TABLE runs ADD COLUMN IF NOT EXISTS workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL;
      CREATE INDEX IF NOT EXISTS idx_runs_workspace ON runs (workspace_id, updated_at DESC);

      ALTER TABLE tasks ADD COLUMN IF NOT EXISTS workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL;
      CREATE INDEX IF NOT EXISTS idx_tasks_workspace ON tasks (workspace_id, updated_at DESC);
    $ddl$;
  END IF;
END $migration$;
