-- Attached image references (Factory Library paths + metadata) on messages, tasks, and runs.
-- Idempotent so it is safe on every server startup.

ALTER TABLE factory_messages ADD COLUMN IF NOT EXISTS attachments_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS attachments_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE run_messages ADD COLUMN IF NOT EXISTS attachments_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE blueprint_runs ADD COLUMN IF NOT EXISTS attachments_json TEXT NOT NULL DEFAULT '[]';
