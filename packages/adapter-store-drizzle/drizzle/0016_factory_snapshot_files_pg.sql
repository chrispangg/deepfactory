-- Source files captured alongside each pinned factory snapshot so runs can display
-- the exact factory files they started with, even if the factory changes later.

ALTER TABLE factory_snapshots ADD COLUMN IF NOT EXISTS files JSONB;
