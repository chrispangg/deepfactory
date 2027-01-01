-- Factory Schedules (cron jobs that start Agent or Blueprint Runs). Idempotent DDL safe on every
-- server startup.

CREATE TABLE IF NOT EXISTS factory_schedules (
  id TEXT PRIMARY KEY,
  factory_id TEXT NOT NULL REFERENCES factories(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT,
  cron TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  kind TEXT NOT NULL,
  launch_json TEXT NOT NULL,
  last_run_at TIMESTAMPTZ,
  last_run_id TEXT,
  last_error TEXT,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_factory_schedules_factory
  ON factory_schedules (factory_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_factory_schedules_enabled ON factory_schedules (enabled);
