-- Which saved factory a run uses, also for its replies and child runs

ALTER TABLE runs ADD COLUMN IF NOT EXISTS factory_snapshot_id TEXT;
