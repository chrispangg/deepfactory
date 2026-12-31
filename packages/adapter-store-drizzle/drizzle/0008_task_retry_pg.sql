-- What a task may use, and when someone last retried it

DO $migration$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'tasks' AND column_name = 'snapshot_id'
  ) THEN
    EXECUTE $ddl$ALTER TABLE tasks ADD COLUMN IF NOT EXISTS budget JSONB$ddl$;
    EXECUTE $ddl$ALTER TABLE tasks ADD COLUMN IF NOT EXISTS retried_at TIMESTAMPTZ$ddl$;
  END IF;
END $migration$;
