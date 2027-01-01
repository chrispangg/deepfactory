-- Display-only declarative workflow plan graph metadata, and optional step node mapping.
-- Idempotent so it is safe on every server startup.

ALTER TABLE workflow_jobs ADD COLUMN IF NOT EXISTS graph_json TEXT;
ALTER TABLE workflow_steps ADD COLUMN IF NOT EXISTS node_id TEXT;
