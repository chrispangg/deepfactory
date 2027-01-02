-- Saved admin budget overrides for Settings → Budgets & Limits (singleton row).
CREATE TABLE IF NOT EXISTS budget_settings (
  id TEXT PRIMARY KEY,
  payload_json JSONB NOT NULL,
  version INTEGER NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by TEXT
);
