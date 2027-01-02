-- The server publishing a new board Task can differ from the server that takes
-- the execution lease after a crash. Existing Blueprint Runs are already public.
ALTER TABLE blueprint_runs
  ADD COLUMN IF NOT EXISTS task_creation_owner TEXT;
