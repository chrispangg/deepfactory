-- Phase 2 ticket 3: organization default factories, team overrides and pinned factory resolution.
-- Idempotent DDL safe to run on every Control Plane replica startup.

CREATE TABLE IF NOT EXISTS organization_factory_settings (
  organization_id TEXT PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  allow_team_factory_override BOOLEAN NOT NULL DEFAULT FALSE,
  default_factory_json JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS team_factory_overrides (
  team_id TEXT PRIMARY KEY REFERENCES teams(id) ON DELETE CASCADE,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  factory_json JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_team_factory_overrides_org
  ON team_factory_overrides (organization_id);

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS factory_resolution JSONB;
ALTER TABLE runs ADD COLUMN IF NOT EXISTS factory_resolution JSONB;
