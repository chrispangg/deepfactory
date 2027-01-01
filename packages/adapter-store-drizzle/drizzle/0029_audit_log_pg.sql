-- Durable append-only security audit log. Idempotent DDL safe on every server startup.

CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  actor_user_id TEXT,
  actor_name TEXT,
  actor_email TEXT,
  actor_role TEXT,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT,
  factory_id TEXT,
  organization_id TEXT,
  team_id TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  user_agent TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_events_created ON audit_events (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_audit_events_factory ON audit_events (factory_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_events_org ON audit_events (organization_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_events_team ON audit_events (team_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_events_action ON audit_events (action, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_events_actor ON audit_events (actor_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_events_target ON audit_events (target_type, target_id, created_at DESC);
